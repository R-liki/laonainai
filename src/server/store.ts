// 引擎 <-> PostgreSQL。所有改动都在持有 engine_state 行锁的事务里完成, 避免并发覆盖。
import { appendFile, mkdir } from "node:fs/promises";
import { and, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import * as T from "@/db/schema";
import { initialState } from "./core/commands";
import { IDENTITY_SEED } from "./core/config";
import { emergencyCallProvider } from "./core/emergency";
import { Engine, STEP_MS } from "./core/engine";
import { LAYOUT } from "./core/layout";
import { STATE_VERSION, type Effect, type EngineState } from "./core/types";
import { ensureSchema } from "./ensure-schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const MAX_CATCH_UP_MS = 120_000;
const RETENTION_MS = 24 * 3600_000;
const date = (v: number | null | undefined) => (v == null ? null : new Date(v));

// DB 里 engine_state.state 是 jsonb: 运行时用 zod 校验结构, 避免把不兼容/损坏的 JSON 当成 EngineState 使用。
const EngineStateCheck = z.looseObject({
  schema: z.number().int(),
  run: z.number().int(),
  clock: z.looseObject({ mode: z.enum(["realtime", "manual"]), now: z.number(), wall: z.number() }),
  rng: z.number(),
  seq: z.looseObject({ task: z.number(), alert: z.number(), notif: z.number(), action: z.number(), call: z.number() }),
  rules: z.looseObject({
    ackTimeoutS: z.number(),
    helpCountdownS: z.number(),
    mild: z.looseObject({ hrHigh: z.number(), hrLow: z.number(), spo2Low: z.number() }),
    urgent: z.looseObject({ hrHigh: z.number(), hrLow: z.number(), spo2Low: z.number() }),
  }),
  robot: z.looseObject({
    x: z.number(), y: z.number(), yaw: z.number(), arm: z.string(), battery: z.number(), estop: z.boolean(),
    navMode: z.enum(["sim", "external"]), screen: z.looseObject({ title: z.string(), lines: z.array(z.string()) }),
  }),
  bracelets: z.record(z.string(), z.unknown()),
  monitors: z.record(z.string(), z.unknown()),
  alerts: z.record(z.string(), z.unknown()),
  emergencyCalls: z.record(z.string(), z.unknown()),
  tasks: z.record(z.string(), z.unknown()),
  activeTaskId: z.string().nullable(),
  faults: z.looseObject({ navFail: z.number(), detectFail: z.number(), graspFail: z.number() }),
  schedules: z.array(z.looseObject({ id: z.string(), elderId: z.string(), time: z.string(), medName: z.string(), enabled: z.boolean() })),
  firedSchedules: z.array(z.string()),
  escalatedMeds: z.array(z.unknown()),
  person: z.unknown(),
  recentNotify: z.record(z.string(), z.number()),
  recentSays: z.array(z.looseObject({ text: z.string(), at: z.number() })),
  vitalSavedAt: z.record(z.string(), z.number()),
  waveGreetedAt: z.number(),
});
const runCheck = z.looseObject({ run: z.number().int() });

/** 校验 DB 返回的 engine_state JSON。结构不兼容或版本不同返回 null(调用方决定重置或忽略)。 */
export function parseState(raw: unknown): EngineState | null {
  const parsed = EngineStateCheck.safeParse(raw);
  return parsed.success && parsed.data.schema === STATE_VERSION ? (raw as EngineState) : null;
}

async function seed(tx: Tx, state: EngineState) {
  await tx.insert(T.elderIdentity).values(IDENTITY_SEED).onConflictDoNothing();
  await tx.insert(T.elders).values(LAYOUT.elders.map((e) => ({ elderId: e.id, deviceId: e.device_id, room: e.room }))).onConflictDoNothing();
  for (const s of state.schedules) await tx.insert(T.medSchedules).values(s).onConflictDoUpdate({ target: T.medSchedules.id, set: s });
}

async function lockState(tx: Tx): Promise<EngineState> {
  const read = () => tx.select().from(T.engineState).where(eq(T.engineState.id, 1)).for("update");
  let rows = await read();
  if (!rows.length) {
    const fresh = initialState(1, "realtime", Date.now());
    const inserted = await tx.insert(T.engineState).values({ id: 1, state: fresh }).onConflictDoNothing().returning();
    if (inserted.length) await seed(tx, fresh);
    rows = await read();
  }
  const state = parseState(rows[0].state);
  if (state) return state;
  // 代码升级后状态结构不兼容(或 JSON 损坏): 开启新一轮(历史记录保留), 而不是让所有接口报错
  const prevRun = runCheck.safeParse(rows[0].state);
  const fresh = initialState((prevRun.success ? prevRun.data.run : 0) + 1, "realtime", Date.now());
  await seed(tx, fresh);
  await tx.update(T.engineState).set({ state: fresh }).where(eq(T.engineState.id, 1));
  return fresh;
}

/** 同一 id 的多次更新只保留最后一次。 */
function latest<X>(items: X[], key: (x: X) => string): X[] {
  return [...new Map(items.map((x) => [key(x), x])).values()];
}

async function persist(tx: Tx, run: number, fx: Effect[]) {
  const of = <K extends Effect["t"]>(k: K) => fx.filter((f): f is Extract<Effect, { t: K }> => f.t === k);

  const ev = of("event");
  if (ev.length) for (let i = 0; i < ev.length; i += 500) await tx.insert(T.events).values(ev.slice(i, i + 500).map((f) => ({ run, ts: new Date(f.ts), type: f.type, payload: f.payload })));

  for (const { task: t } of latest(of("task"), (f) => f.task.id)) {
    const row = { taskId: t.id, run, kind: t.kind, priority: t.priority, state: t.status, phase: t.phase, createdAt: new Date(t.createdAt), startedAt: date(t.startedAt), finishedAt: date(t.finishedAt), result: t.result, retryCount: t.retryCount };
    await tx.insert(T.tasks).values(row).onConflictDoUpdate({ target: T.tasks.taskId, set: row });
  }
  const te = of("taskEvent");
  if (te.length) await tx.insert(T.taskEvents).values(te.map((f) => ({ taskId: f.taskId, run, ts: new Date(f.ts), event: f.event, detail: f.detail })));

  for (const { alert: a } of latest(of("alert"), (f) => f.alert.id)) {
    const row = { alertId: a.id, run, elderId: a.elderId, deviceId: a.deviceId, type: a.type, level: a.severity, state: a.state, startedAt: new Date(a.startedAt), ackedAt: date(a.ackedAt), ackSource: a.ackSource, escalatedAt: date(a.escalatedAt), resolvedAt: date(a.resolvedAt), values: { ...a.values, location: a.location, signalLost: a.signalLost, elderResponded: a.elderResponded, helpPhase: a.helpPhase, countdownEndsAt: a.countdownEndsAt, declines: a.declines, reasks: a.reasks, emergencyCallId: a.emergencyCallId } };
    await tx.insert(T.alerts).values(row).onConflictDoUpdate({ target: T.alerts.alertId, set: row });
  }
  const ae = of("alertEvent");
  if (ae.length) await tx.insert(T.alertEvents).values(ae.map((f) => ({ alertId: f.alertId, run, ts: new Date(f.ts), event: f.event, detail: f.detail })));

  for (const { call } of latest(of("emergencyCall"), (f) => f.call.id)) {
    const row = { callId: call.id, run, alertId: call.alertId, elderId: call.elderId, deviceId: call.deviceId, trigger: call.trigger, channels: call.channels, status: call.status, createdAt: new Date(call.createdAt), resolvedAt: date(call.resolvedAt), resolvedBy: call.resolvedBy, note: call.note };
    await tx.insert(T.emergencyCalls).values(row).onConflictDoUpdate({ target: T.emergencyCalls.callId, set: row });
  }

  const vit = of("vital");
  if (vit.length) await tx.insert(T.vitals).values(vit.map(({ sample: s, level }) => ({ run, ts: new Date(s.ts), deviceId: s.deviceId, hr: s.hr, spo2: s.spo2, battery: s.battery, linkState: s.link, wearing: s.wearing, level })));

  const notes = of("notification");
  if (notes.length) await tx.insert(T.notifications).values(notes.map(({ n }) => ({ ...n, run, ts: new Date(n.ts), status: "sent" }))).onConflictDoNothing();
  // 通知状态只改本轮: 有 notificationId 按 id 精确更新; 否则限定 run + relatedId(或 alertId) + 仍为 sent, 不改写历史轮次
  const statusFx = of("notificationStatus");
  for (const f of statusFx) {
    const notificationId = typeof f.notificationId === "string" && f.notificationId ? f.notificationId : null;
    if (notificationId) {
      await tx.update(T.notifications).set({ status: f.status }).where(and(eq(T.notifications.run, run), eq(T.notifications.id, notificationId)));
      continue;
    }
    const relatedId = f.relatedId ?? f.alertId ?? null;
    if (!relatedId) continue;
    await tx.update(T.notifications).set({ status: f.status }).where(and(
      eq(T.notifications.run, run),
      eq(T.notifications.relatedId, relatedId),
      f.kind ? eq(T.notifications.kind, f.kind) : undefined,
      eq(T.notifications.status, "sent"),
    ));
  }

  for (const { log: m } of of("medLog")) {
    const patch = {
      state: m.state,
      ...(m.remindedAt != null && { remindedAt: new Date(m.remindedAt) }),
      ...(m.reRemindedAt != null && { reRemindedAt: new Date(m.reRemindedAt) }),
      ...(m.ackedAt != null && { ackedAt: new Date(m.ackedAt), ackSource: m.ackSource }),
      ...(m.escalatedAt != null && { escalatedAt: new Date(m.escalatedAt) }),
    };
    await tx.insert(T.medLogs).values({ taskId: m.taskId, run, elderId: m.elderId, scheduleId: m.scheduleId, ...patch }).onConflictDoUpdate({ target: T.medLogs.taskId, set: patch });
  }

  const pl = of("patrolLog");
  if (pl.length) await tx.insert(T.patrolLogs).values(pl.map(({ taskId, row }) => ({ ...row, run, taskId, ts: new Date(row.ts) })));
  for (const { schedule } of of("schedule")) await tx.insert(T.medSchedules).values(schedule).onConflictDoUpdate({ target: T.medSchedules.id, set: schedule });
  for (const { report } of of("patrolReport")) {
    await tx.insert(T.patrolReports).values({ id: report.id, run, taskId: report.taskId, createdAt: new Date(report.endedAt), report }).onConflictDoNothing();
  }
}

/** 文档要求的本地 JSONL 日志(提交后写; 写失败不影响业务)。 */
async function writeJsonl(run: number, fx: Effect[]) {
  const lines: Record<string, string[]> = {};
  for (const f of fx) {
    if (f.t === "notification") (lines["notifications.jsonl"] ??= []).push(JSON.stringify({ run, ...f.n }));
    if (f.t === "patrolLog") (lines["patrol.jsonl"] ??= []).push(JSON.stringify(patrolJson({ ...f.row, run })));
  }
  if (!Object.keys(lines).length) return;
  try {
    await mkdir("logs", { recursive: true });
    for (const [file, l] of Object.entries(lines)) await appendFile(`logs/${file}`, l.join("\n") + "\n");
  } catch (err) {
    console.warn("jsonl write failed", err);
  }
}

/** 文档 §4.1 的字段名(snake_case)。 */
export function patrolJson(r: Record<string, unknown> & { ts: number | Date }) {
  return {
    ts: new Date(r.ts).toISOString(), waypoint_id: r.waypointId, reach_success: r.reachSuccess, arrival_error_m: r.arrivalErrorM,
    nav_duration_s: r.navDurationS, bracelet_online: r.braceletOnline, bracelet_battery_pct: r.braceletBatteryPct,
    hr_bpm: r.hrBpm, spo2_pct: r.spo2Pct, event_code: r.eventCode, note: r.note, lap: r.lap, run: r.run,
  };
}

/** 只读当前引擎状态: 不加行锁、不推进时钟、不写库。无记录或结构不兼容时返回 null(由调用方回退重置)。 */
export async function readState(): Promise<EngineState | null> {
  await ensureSchema();
  const [row] = await db.select({ state: T.engineState.state }).from(T.engineState).where(eq(T.engineState.id, 1)).limit(1);
  return parseState(row?.state);
}

/** 提交后调用真实/仿真拨号提供方: 失败只记日志, 不影响已经提交的状态转换。 */
async function placeEmergencyCalls(state: EngineState, fx: Effect[]) {
  const places = fx.filter((f): f is Extract<Effect, { t: "emergencyCallPlace" }> => f.t === "emergencyCallPlace");
  if (!places.length) return;
  for (const p of places) {
    try {
      const call = state.emergencyCalls?.[p.callId]
        ?? fx.find((f): f is Extract<Effect, { t: "emergencyCall" }> => f.t === "emergencyCall" && f.call.id === p.callId)?.call;
      if (!call) {
        console.warn("[home-care emergency-call] 缺少呼叫记录, 跳过拨号", p.callId);
        continue;
      }
      let elderLabel = call.elderId ?? "";
      if (call.elderId) {
        const [row] = await db.select({ name: T.elderIdentity.displayName }).from(T.elderIdentity).where(eq(T.elderIdentity.elderId, call.elderId)).limit(1);
        if (row?.name) elderLabel = row.name;
      }
      const res = await emergencyCallProvider.place(call, elderLabel);
      if (res && res.ok === false) console.warn("[home-care emergency-call] 拨号提供方返回失败", p.callId, res.message);
    } catch (err) {
      console.error("[home-care emergency-call] 拨号失败", p.callId, err);
    }
  }
}

let lastPrune = 0;

export async function withEngine<R>(fn: (e: Engine) => R | Promise<R>): Promise<{ result: Awaited<R>; state: EngineState }> {
  let fxOut: Effect[] = [];
  let run = 0;
  await ensureSchema();
  const out = await db.transaction(async (tx) => {
    const state = await lockState(tx);
    const e = new Engine(state);
    if (state.clock.mode === "realtime") {
      const wall = Date.now();
      // 服务停机很久时不逐帧补算, 最多回放 2 分钟
      if (wall - state.clock.now > MAX_CATCH_UP_MS) {
        e.event("clock_jump", { skippedS: Math.round((wall - MAX_CATCH_UP_MS - state.clock.now) / 1000) });
        state.clock.now = wall - MAX_CATCH_UP_MS;
      }
      // 传入精确步长(不超过 0.5 s), 让不足 500 ms 的余量也被推进, 同时不跳过采样
      e.advance(wall, Math.max(1, Math.min(wall - state.clock.now, STEP_MS)));
      state.clock.wall = wall;
    }
    const result = (await fn(e)) as Awaited<R>;
    e.schedule(); // 命令产生的任务立即参与调度(抢占 ≤1 s)
    run = state.run;
    fxOut = e.fx;
    await persist(tx, state.run, e.fx);
    await tx.update(T.engineState).set({ state, updatedAt: new Date() }).where(eq(T.engineState.id, 1));
    if (Date.now() - lastPrune > 600_000) {
      lastPrune = Date.now();
      // 最小必要保存: 原始生命体征只留 24 h
      await tx.delete(T.vitals).where(lt(T.vitals.ts, new Date(state.clock.now - RETENTION_MS)));
      await tx.delete(T.events).where(lt(T.events.ts, new Date(state.clock.now - RETENTION_MS)));
    }
    return { result, state };
  });
  await writeJsonl(run, fxOut);
  try { await placeEmergencyCalls(out.state, fxOut); } catch (err) { console.error("[home-care emergency-call] 处理失败", err); }
  return out;
}

export async function resetAll(opts: { keepHistory: boolean; clock: "realtime" | "manual" }): Promise<EngineState> {
  await ensureSchema();
  return db.transaction(async (tx) => {
    const prev = await lockState(tx);
    if (!opts.keepHistory) {
      // 不 restart identity: events.id 必须单调递增, 否则 ?after= 增量订阅方会漏事件
      await tx.execute(sql`truncate table ${T.events}, ${T.vitals}, ${T.alerts}, ${T.alertEvents}, ${T.medLogs}, ${T.tasks}, ${T.taskEvents}, ${T.notifications}, ${T.patrolLogs}, ${T.patrolReports}, ${T.emergencyCalls}`);
    }
    await tx.delete(T.medSchedules);
    const state = initialState(prev.run + 1, opts.clock, Date.now());
    const e = new Engine(state);
    e.event("reset", { keepHistory: opts.keepHistory, clock: opts.clock });
    e.step(); // 产生第一帧手环数据
    await seed(tx, state);
    await persist(tx, state.run, e.fx);
    await tx.update(T.engineState).set({ state, updatedAt: new Date() }).where(eq(T.engineState.id, 1));
    return state;
  });
}
