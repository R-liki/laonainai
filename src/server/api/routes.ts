// HTTP 路由表(文档 §5.4 的契约 + 扩展)。所有响应都带 ok; 失败带 message 与 code。
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import * as T from "@/db/schema";
import presets from "../config/arm_presets.json";
import * as C from "../core/commands";
import { BAND_MODES } from "../core/bracelet";
import { ELDER_IDS, PRIVACY_NOTICE } from "../core/config";
import { ackAlert } from "../core/health";
import { resolveEmergencyCall } from "../core/emergency";
import { STEP_MS } from "../core/engine";
import { graspable, itemMotion, solvePlace } from "../core/kinematics";
import { detectedItem, LAYOUT } from "../core/layout";
import { findPath } from "../core/nav";
import { ackMed } from "../core/tasks/medication";
import { confirmFetch, itemTaken } from "../core/tasks/fetch";
import type { BandMode, CommandResult, EngineState } from "../core/types";
import { parseState, patrolJson, readState, resetAll, withEngine } from "../store";
import * as Q from "./queries";

export interface Ctx { params: string[]; query: URLSearchParams; body: unknown; req: Request }
export interface Route { method: "GET" | "POST" | "PATCH" | "PUT"; path: string; help: string; run: (c: Ctx) => Promise<Response> }

const STATUS: Record<string, number> = { echo: 409, invalid: 400, privacy: 400, not_found: 404, conflict: 409, stale: 409, ambiguous: 409, unsupported: 422, unknown_intent: 422 };
export const send = (r: CommandResult) => Response.json(r, { status: r.ok ? 200 : (STATUS[r.code ?? ""] ?? 400) });
export const fail = (status: number, code: string, message: string) => Response.json({ ok: false, code, message }, { status });
const ndjson = (rows: unknown[]) => new Response(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), { headers: { "content-type": "application/x-ndjson; charset=utf-8" } });

/** 严格解析 ?after=: 缺省返回 null; 合法非负安全整数返回数值; 负数/小数/科学计数/Infinity/超安全整数等返回 undefined。 */
function parseAfter(raw: string | null): number | null | undefined {
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

const command = async (fn: Parameters<typeof withEngine<CommandResult>>[0]) => send((await withEngine(fn)).result);
// 只读走 readState(不进引擎事务/不推进时钟); 仅当首次启动或状态结构不兼容时才回退 withEngine 做迁移初始化
const current = async (): Promise<EngineState> => (await readState()) ?? (await withEngine(() => null)).state;
const runOf = async (q: URLSearchParams) => (q.get("run") === "all" ? null : (await current()).run);

/** zod 校验后再执行; 字段错误返回 ok:false + 原因。 */
function body<S extends z.ZodType>(schema: S, fn: (v: z.output<S>) => Promise<Response>) {
  return (c: Ctx) => {
    const parsed = schema.safeParse(c.body);
    if (!parsed.success) return Promise.resolve(fail(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")));
    return fn(parsed.data);
  };
}

// 单进程共享 SSE 轮询器: 定时器每 800 ms 共享读一次 engine_state.run, 但每个连接持有独立游标并各自分批补发;
// 慢客户端(如 after=0 或长期落后)只影响自己, 不会把其他连接钉在旧游标上, 也不阻塞彼此的补发循环。
const SSE_TYPES = new Set(["alert", "emergency_call", "notification", "say", "task"]);
const SSE_POLL_MS = 800;
const SSE_BATCH = 300;
interface SseClient { after: number; busy: boolean; push: (frame: string) => void; close: () => void }
const sseClients = new Set<SseClient>();
let sseTimer: ReturnType<typeof setInterval> | null = null;
let ssePollBusy = false;

function sseAdd(client: SseClient) {
  sseClients.add(client);
  if (!sseTimer) sseTimer = setInterval(() => void ssePoll(), SSE_POLL_MS);
}

function sseCleanup(client: SseClient) {
  client.close(); // 幂等: cancel() 与 req.signal abort 都会显式 close
  if (!sseClients.delete(client)) return;
  if (!sseClients.size && sseTimer) { clearInterval(sseTimer); sseTimer = null; }
}

const sseFrame = (ev: { id: number; ts: unknown; type: string; payload: unknown }) =>
  SSE_TYPES.has(ev.type)
    ? `id: ${ev.id}\nevent: ${ev.type}\ndata: ${JSON.stringify({ id: ev.id, ts: ev.ts, type: ev.type, payload: ev.payload })}\n\n`
    : null;

/** 单客户端从自身游标开始分批(每批 SSE_BATCH)补齐, 直到追平; busy 防止同一连接重入。 */
async function sseDrain(client: SseClient, run: number) {
  if (client.busy) return;
  client.busy = true;
  try {
    for (;;) {
      if (!sseClients.has(client)) return;
      const items = await Q.listEvents(run, client.after, SSE_BATCH);
      if (!sseClients.has(client)) return;
      for (const ev of items) {
        if (ev.id <= client.after) continue;
        client.after = ev.id;
        const frame = sseFrame(ev);
        if (frame) client.push(frame);
        if (!sseClients.has(client)) return;
      }
      if (items.length < SSE_BATCH) return;
    }
  } catch (err) {
    console.error("[home-care sse]", err);
  } finally {
    client.busy = false;
  }
}

async function ssePoll() {
  if (ssePollBusy) return;
  ssePollBusy = true;
  try {
    // 只读当前 run(不进引擎事务); reset 后 run 变化会在下一轮自动生效
    const [row] = await db.select({ state: T.engineState.state }).from(T.engineState).where(eq(T.engineState.id, 1)).limit(1);
    const run = parseState(row?.state)?.run;
    if (typeof run !== "number") return;
    for (const client of sseClients) void sseDrain(client, run);
  } catch (err) {
    console.error("[home-care sse]", err);
  } finally {
    ssePollBusy = false;
  }
}

// ELDER_IDS 由 LAYOUT.elders 派生(运行期 string[]), 转成非空元组以满足 z.enum 的类型要求
const elderId = z.enum(ELDER_IDS as [string, ...string[]]);
const source = z.enum(["voice", "screen", "page", "family", "caregiver"]);
const MODES: (BandMode | "recover")[] = [...BAND_MODES, "recover"];
const band = z.strictObject({ mode: z.enum(MODES as [BandMode | "recover"]), device_id: elderId.optional(), elder_id: elderId.optional() });
const thresholds = z.strictObject({ hrHigh: z.number().min(60).max(220), hrLow: z.number().min(25).max(100), spo2Low: z.number().min(70).max(100) });
const rulesPatch = z.strictObject({
  consecutiveSamples: z.number().int().min(1).max(20), minDurationS: z.number().min(0).max(60), ackTimeoutS: z.number().min(5).max(120),
  renotifyAfterConfirmS: z.number().min(10).max(600), recoverySamples: z.number().int().min(1).max(10), medRemindAgainS: z.number().min(5).max(300),
  medAckTimeoutS: z.number().min(10).max(900), fetchConfirmTimeoutS: z.number().min(10).max(120), handoverTimeoutS: z.number().min(5).max(120),
  arrivalGateM: z.number().min(0.01).max(0.1), arrivalGateDeg: z.number().min(1).max(10), mild: thresholds, urgent: thresholds,
  // 紧急联系"先问老人"的时长(秒)
  helpCountdownS: z.number().min(0).max(120), helpReaskAfterDeclineS: z.number().min(10).max(1800), helpMaxReasks: z.number().int().min(0).max(10), call120OnSilence: z.boolean(),
}).partial();

export const routes: Route[] = [
  { method: "GET", path: "privacy", help: "首次使用隐私说明", run: async () => Response.json({ ok: true, notice: PRIVACY_NOTICE }) },
  { method: "GET", path: "state", help: "机器人/老人/任务/告警总览 (?show_names=1)", run: async (c) => Response.json(Q.stateView(await current(), c.query.get("show_names") === "1" ? await Q.identityMap() : null)) },
  { method: "GET", path: "layout", help: "户型、航点、物品、巡检路径预览", run: async () => Response.json({ ok: true, ...LAYOUT, routePreview: ["P0", ...LAYOUT.patrolRoute].slice(0, -1).map((from, i) => { const p = (id: string) => LAYOUT.waypoints.find((w) => w.id === id)!.pose as unknown as [number, number]; return { from, to: LAYOUT.patrolRoute[i], path: findPath([p(from)[0], p(from)[1]], [p(LAYOUT.patrolRoute[i])[0], p(LAYOUT.patrolRoute[i])[1]]) }; }) }) },
  { method: "GET", path: "config", help: "演示参数与服药计划", run: async () => { const s = await current(); return Response.json({ ok: true, rules: s.rules, schedules: s.schedules }); } },
  { method: "PATCH", path: "config", help: "修改演示参数(部分字段)", run: body(rulesPatch, (v) => command((e) => C.setRules(e, v))) },
  { method: "POST", path: "config/reset", help: "恢复默认参数", run: () => command((e) => C.resetRules(e)) },

  { method: "POST", path: "voice", help: "{text} 模拟 ASR 文本注入", run: body(z.strictObject({ text: z.string().trim().min(1).max(100) }), (v) => command((e) => C.handleVoice(e, v.text))) },
  { method: "POST", path: "task", help: "{action: start_patrol|start_fetch|return_home|cancel|reset}", run: body(z.strictObject({ action: z.enum(["start_patrol", "start_fetch", "return_home", "cancel", "reset"]), item: z.string().max(30).optional(), laps: z.number().int().min(1).max(10).optional(), task_id: z.string().max(40).optional() }), async (v) => {
    if (v.action === "reset") { const s = await resetAll({ keepHistory: false, clock: "realtime" }); return send({ ok: true, message: "已重置", run: s.run }); }
    const action = v.action;
    return command((e) => C.taskCommand(e, { action, item: v.item, laps: v.laps, taskId: v.task_id }));
  }) },
  { method: "POST", path: "fetch/confirm", help: "{answer: yes|no} 页面确认抓取", run: body(z.strictObject({ answer: z.enum(["yes", "no"]) }), (v) => command((e) => confirmFetch(e, v.answer === "yes"))) },
  { method: "POST", path: "fetch/taken", help: "托盘物品已取走", run: () => command((e) => itemTaken(e)) },

  { method: "POST", path: "med/trigger", help: "{elder_id} 手动触发服药提醒", run: body(z.strictObject({ elder_id: elderId, schedule_id: z.string().max(40).optional() }), (v) => command((e) => C.triggerMed(e, v.elder_id, v.schedule_id))) },
  { method: "POST", path: "med/ack", help: "{task_id?, source, response?: taken|refused}", run: body(z.strictObject({ task_id: z.string().max(40).optional(), source, response: z.enum(["taken", "refused"]).default("taken") }), (v) => command((e) => ackMed(e, v.task_id ?? null, v.response, v.source))) },
  { method: "PUT", path: "med/schedules", help: "新增/修改服药计划", run: body(z.strictObject({ id: z.string().regex(/^[\w-]{1,40}$/), elder_id: elderId, time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), med_name: z.string().min(1).max(30), slot: z.string().max(10), color: z.string().max(10), waypoint_id: z.enum(["P2", "P3"]), enabled: z.boolean() }), async (v) => {
    const sch = { id: v.id, elderId: v.elder_id, time: v.time, medName: v.med_name, slot: v.slot, color: v.color, waypointId: v.waypoint_id, enabled: v.enabled };
    return command((e) => {
      if (!e.s.schedules.some((s) => s.id === sch.id) && e.s.schedules.length >= 20) return { ok: false, code: "conflict", message: "服药计划最多 20 条" };
      e.s.schedules = [...e.s.schedules.filter((s) => s.id !== sch.id), sch];
      e.fx.push({ t: "schedule", schedule: sch });
      e.event("schedule_saved", { id: sch.id });
      return { ok: true, message: "已保存", schedule: sch };
    });
  }) },
  { method: "GET", path: "med/logs", help: "服药记录", run: async (c) => Response.json({ ok: true, items: await Q.listMedLogs(await runOf(c.query)) }) },

  { method: "POST", path: "health/ack", help: "{alert_id, source, then?: resume|cancel}", run: body(z.strictObject({ alert_id: z.string().max(40), source, then: z.enum(["resume", "cancel"]).default("resume") }), (v) => command((e) => ackAlert(e, v.alert_id, v.source, v.then))) },
  { method: "POST", path: "health/respond", help: "{alert_id, answer: need_help|decline_help|ok, source?} 老人对'要不要通知家里人/打 120'的回答(屏幕/页面按钮, 与语音同等效力)", run: body(z.strictObject({ alert_id: z.string().max(40), answer: z.enum(["need_help", "decline_help", "ok"]), source: z.enum(["voice", "screen", "page"]).default("screen") }), (v) => command((e) => C.respondHealth(e, v.alert_id, v.answer, v.source))) },
  { method: "GET", path: "emergency", help: "紧急呼叫记录(当前轮)", run: async (c) => Response.json({ ok: true, items: await Q.listEmergencyCalls(await runOf(c.query)) }) },
  { method: "POST", path: "emergency/:id/ack", help: "{action: cancel|handled, source: family|caregiver} 家属/护理端停止呼叫或标记已处理", run: async (c) => {
    const parsed = z.strictObject({ action: z.enum(["cancel", "handled"]), source: z.enum(["family", "caregiver"]) }).safeParse(c.body);
    if (!parsed.success) return fail(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
    return command((e) => resolveEmergencyCall(e, c.params[0], parsed.data.action, parsed.data.source));
  } },
  { method: "GET", path: "alerts", help: "告警列表", run: async (c) => Response.json({ ok: true, items: await Q.listAlerts(await runOf(c.query)) }) },
  { method: "GET", path: "alerts/:id", help: "告警详情与处理时间线", run: async (c) => { await current(); const d = await Q.alertDetail(c.params[0]); return d ? Response.json({ ok: true, ...d }) : fail(404, "not_found", "告警不存在"); } },
  { method: "GET", path: "notifications", help: "通知卡片 (?show_names=1)", run: async (c) => {
    const items = await Q.withProcessingRecord(await Q.listNotifications(await runOf(c.query)));
    const names = c.query.get("show_names") === "1" ? await Q.identityMap() : null;
    return Response.json({ ok: true, items: names ? items.map((n) => ({ ...n, elderName: n.elderId ? names[n.elderId] : null })) : items });
  } },
  { method: "POST", path: "notifications/:id/read", help: "标记已读", run: async (c) => ((await Q.markRead(c.params[0])) ? send({ ok: true, message: "已读" }) : fail(404, "not_found", "通知不存在或已处理")) },
  { method: "GET", path: "tasks", help: "任务历史", run: async (c) => Response.json({ ok: true, items: await Q.listTasks(await runOf(c.query)) }) },
  { method: "GET", path: "tasks/:id", help: "任务时间线", run: async (c) => { await current(); const d = await Q.taskDetail(c.params[0]); return d ? Response.json({ ok: true, ...d }) : fail(404, "not_found", "任务不存在"); } },
  { method: "GET", path: "patrol/logs", help: "巡检到点记录(§4.1 字段)", run: async (c) => Response.json({ ok: true, items: (await Q.listPatrolLogs(await runOf(c.query))).map(patrolJson) }) },
  { method: "GET", path: "patrol/reports", help: "巡检报告列表", run: async (c) => Response.json({ ok: true, items: (await Q.listReports(await runOf(c.query))).map((r) => r.report) }) },
  { method: "GET", path: "patrol/reports/:id", help: "单份报告 (?format=md|json)", run: async (c) => {
    const r = await Q.reportById(c.params[0]);
    if (!r) return fail(404, "not_found", "报告不存在");
    return c.query.get("format") === "md" ? new Response(Q.reportMarkdown(r), { headers: { "content-type": "text/markdown; charset=utf-8" } }) : Response.json({ ok: true, report: r });
  } },
  { method: "GET", path: "vitals", help: "手环读数 (?device_id&limit)", run: async (c) => { const limit = Math.min(Math.max(Number(c.query.get("limit")) || 100, 1), 1000); return Response.json({ ok: true, items: await Q.listVitals((await current()).run, c.query.get("device_id"), limit) }); } },
  { method: "GET", path: "events", help: "事件流(增量) ?after=<id>&type=say", run: async (c) => {
    const parsedAfter = parseAfter(c.query.get("after"));
    if (parsedAfter === undefined) return fail(400, "invalid", "after 必须是非负安全整数");
    const after = parsedAfter ?? 0;
    const limit = Math.min(Math.max(Number(c.query.get("limit")) || 200, 1), 1000);
    const items = await Q.listEvents((await current()).run, after, limit, c.query.get("type") ?? undefined);
    return Response.json({ ok: true, items, next: items.at(-1)?.id ?? after });
  } },
  { method: "GET", path: "events/stream", help: "SSE 实时推送: alert / emergency_call / notification / say / task 事件 (?after=<id>)", run: async (c) => {
    const parsedAfter = parseAfter(c.query.get("after"));
    // 非法 after(负数/小数/Infinity/超安全整数等)夹到 0: 绝不把非有限或非整数传给 SQL; 仅本连接从头补齐, 不影响其他连接
    const initialAfter = parsedAfter ?? 0;
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;
    const onAbort = () => sseCleanup(client);
    const client: SseClient = {
      after: initialAfter,
      busy: false,
      push: (frame) => {
        if (closed || !controller) return;
        try { controller.enqueue(encoder.encode(frame)); }
        catch { sseCleanup(client); }
      },
      close: () => {
        if (closed) return;
        closed = true;
        c.req.signal.removeEventListener("abort", onAbort);
        try { controller?.close(); } catch { /* 客户端已断开 */ }
      },
    };
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        controller = ctl;
        client.push(": connected\n\n");
        if (c.req.signal.aborted) { sseCleanup(client); return; }
        c.req.signal.addEventListener("abort", onAbort, { once: true });
        sseAdd(client);
      },
      cancel() { sseCleanup(client); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
  } },
  { method: "GET", path: "export/notifications.jsonl", help: "通知导出", run: async (c) => ndjson((await Q.listNotifications(await runOf(c.query))).reverse()) },
  { method: "GET", path: "export/patrol.jsonl", help: "巡检导出", run: async (c) => ndjson((await Q.listPatrolLogs(await runOf(c.query), 5000)).map(patrolJson)) },
  { method: "GET", path: "summary", help: "子女端当日摘要(本轮记录)", run: async () => Response.json(await Q.familySummary((await current()).run)) },
  { method: "GET", path: "metrics", help: "实测指标(仿真), 无样本写待测", run: async (c) => Response.json(await Q.metrics(await runOf(c.query))) },

  { method: "POST", path: "reset", help: "{keep_history?, clock?: realtime|manual}", run: body(z.strictObject({ keep_history: z.boolean().default(false), clock: z.enum(["realtime", "manual"]).default("realtime") }), async (v) => { const s = await resetAll({ keepHistory: v.keep_history, clock: v.clock }); return send({ ok: true, message: "已重置", run: s.run, clock: s.clock.mode }); }) },
  { method: "POST", path: "sim/band", help: "{mode, device_id?} 模拟手环", run: body(band, (v) => command((e) => C.setBand(e, v.mode, v.device_id ?? v.elder_id ?? ELDER_IDS[0]))) },
  { method: "POST", path: "sim/fault", help: "注入 nav/detect/grasp 失败与到位误差", run: body(z.strictObject({ nav_fail: z.number().int().min(0).max(10).optional(), detect_fail: z.number().int().min(0).max(10).optional(), grasp_fail: z.number().int().min(0).max(10).optional(), arrival_error_m: z.number().min(0).max(0.3).optional(), arrival_error_deg: z.number().min(-15).max(15).optional(), arrival_error_times: z.number().int().min(1).max(10).optional() }), (v) => command((e) => C.setFaults(e, {
    ...(v.nav_fail != null && { navFail: v.nav_fail }), ...(v.detect_fail != null && { detectFail: v.detect_fail }), ...(v.grasp_fail != null && { graspFail: v.grasp_fail }),
    ...(v.arrival_error_m != null && { arrivalErrorM: v.arrival_error_m }), ...(v.arrival_error_deg != null && { arrivalErrorDeg: v.arrival_error_deg }), ...(v.arrival_error_times != null && { arrivalErrorTimes: v.arrival_error_times }),
  }))) },
  { method: "POST", path: "sim/step", help: "{seconds} 手动时钟推进(需 reset clock=manual)", run: body(z.strictObject({ seconds: z.number().min(0.5).max(600) }), (v) => command((e) => {
    if (e.s.clock.mode !== "manual") return { ok: false, code: "conflict", message: "仅手动时钟模式可步进, 先 POST /api/reset {\"clock\":\"manual\"}" };
    // 传精确步长(≤0.5 s), 让不足 500 ms 的余量也被推进而不是被丢弃
    e.advance(e.now + v.seconds * 1000, Math.max(1, Math.min(v.seconds * 1000, STEP_MS)));
    return { ok: true, message: "已推进", now: new Date(e.now).toISOString() };
  })) },
  { method: "POST", path: "bracelet/ingest", help: "外部手环数据(BLE 适配器预留)", run: body(z.strictObject({ device_id: elderId, hr: z.number().min(0).max(300).nullable(), spo2: z.number().min(0).max(100).nullable(), battery: z.number().min(0).max(100), link_state: z.enum(["online", "offline"]).default("online"), wearing: z.boolean().default(true) }), (v) => command((e) => C.ingestSample(e, { deviceId: v.device_id, hr: v.hr, spo2: v.spo2, battery: v.battery, link: v.link_state, wearing: v.wearing }))) },
  { method: "POST", path: "person", help: "匿名人体检测结构化结果(拒收图像/身份字段)", run: async (c) => {
    const schema = z.strictObject({ detected: z.boolean(), bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable().default(null), distance_m: z.number().min(0).max(20).nullable().default(null), bearing_deg: z.number().min(-180).max(180).nullable().default(null), pose: z.enum(["sit", "stand", "unknown"]).default("unknown"), gesture: z.enum(["none", "wave"]).default("none"), temp_track_id: z.number().int().nullable().default(null) });
    const parsed = schema.safeParse(c.body);
    if (!parsed.success) return fail(400, parsed.error.issues.some((i) => i.code === "unrecognized_keys") ? "privacy" : "invalid", "只接收匿名结构化字段: detected, bbox, distance_m, bearing_deg, pose, gesture, temp_track_id");
    const v = parsed.data;
    return command((e) => C.setPerson(e, { detected: v.detected, bbox: v.bbox, distanceM: v.distance_m, bearingDeg: v.bearing_deg, pose: v.pose, gesture: v.gesture, tempTrackId: v.temp_track_id }));
  } },

  { method: "POST", path: "robot/estop", help: "{engaged} 软件急停", run: body(z.strictObject({ engaged: z.boolean() }), (v) => command((e) => C.setEstop(e, v.engaged))) },
  { method: "POST", path: "robot/mode", help: "{mode: sim|external} 切换执行器", run: body(z.strictObject({ mode: z.enum(["sim", "external"]) }), (v) => command((e) => C.setNavMode(e, v.mode))) },
  { method: "GET", path: "robot/action", help: "ROS 桥轮询当前动作", run: async () => {
    const s = await current();
    const a = s.robot.action;
    const w = a?.waypointId ? LAYOUT.waypoints.find((p) => p.id === a.waypointId) : null;
    // 抓取/放置时下发按"实测到位位姿 + 识别位姿"在线解出的关节角(固定轨迹容差只有 ±1.25 cm)
    const t = a ? s.tasks[a.taskId] : null;
    const here = [s.robot.x, s.robot.y, s.robot.yaw];
    const it = a?.itemId ? detectedItem(a.itemId, t?.data.itemId === a.itemId ? t?.data.detected : undefined) : null;
    // 俯角只取决于抓取时的几何; 换了位置才需要放下(卸载)时, 退回标称 P1 位姿解出的关节角
    const grasp = it && (graspable(it, here).motion ?? itemMotion(it, LAYOUT.waypoints.find((w) => w.id === "P1")!.pose));
    const joints =
      a?.kind === "grasp" ? grasp
      : a?.kind === "place_tray" ? (it && grasp && solvePlace(it, grasp, here))
      : a?.kind === "safe_pose" ? { safe: presets.safe_pose }
      : null;
    return Response.json({ ok: true, navMode: s.robot.navMode, estop: s.robot.estop, action: a && {
      joints,
      width: it ? Math.min(it.size[0], it.size[1]) : null, actionId: a.id, kind: a.kind, waypointId: a.waypointId ?? null, goal: a.kind === "navigate" && w ? { x: w.pose[0], y: w.pose[1], yawDeg: w.pose[2] } : null, itemId: a.itemId ?? null, timeoutS: a.timeoutS } });
  } },
  { method: "POST", path: "robot/action-result", help: "ROS 桥上报动作结果(过期 id 会被拒绝)", run: body(z.strictObject({ action_id: z.string().max(40), success: z.boolean(), arrival_error_m: z.number().min(0).max(20).optional(), arrival_error_deg: z.number().min(0).max(180).optional(), pose: z.tuple([z.number(), z.number(), z.number()]).optional(), item_pose: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(), message: z.string().max(200).optional() }), (v) => command((e) => C.actionResult(e, v.action_id, { success: v.success, arrivalErrorM: v.arrival_error_m, arrivalErrorDeg: v.arrival_error_deg, pose: v.pose, itemPose: v.item_pose, message: v.message }))) },
];

export function match(method: string, segments: string[]) {
  let pathExists = false;
  for (const route of routes) {
    const parts = route.path.split("/");
    if (parts.length !== segments.length || !parts.every((p, i) => p.startsWith(":") || p === segments[i])) continue;
    pathExists = true;
    if (route.method === method) return { route, params: segments.filter((_, i) => parts[i].startsWith(":")) };
  }
  return { route: null, params: [], pathExists };
}
