// 只读查询与指标。指标只来自数据库里的实际记录, 没有样本就写"待测"。
import { and, asc, desc, eq, gt, inArray, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import * as T from "@/db/schema";
import { DISCLAIMER, ELDER_IDS } from "../core/config";
import { describeLocation } from "../core/layout";
import type { EngineState, PatrolReport } from "../core/types";

// DB jsonb 列的运行时校验: 结构不兼容时返回 null / 过滤掉, 不做不安全的类型断言。
const patrolReportCheck = z.looseObject({
  id: z.string(), taskId: z.string(), status: z.enum(["done", "cancelled", "failed"]), source: z.enum(["sim", "external"]),
  startedAt: z.number(), endedAt: z.number(), durationS: z.number(),
  lapsRequested: z.number(), lapsCompleted: z.number(), targets: z.number(), arrivals: z.number(),
  avgArrivalErrorM: z.number().nullable(), failedPoints: z.array(z.string()), retries: z.number(),
  braceletOnlineRate: z.number().nullable(),
  abnormalEvents: z.array(z.looseObject({ ts: z.number(), waypointId: z.string(), eventCode: z.string() })),
  interrupted: z.number(), resumed: z.number(),
});
const latencyPayloadCheck = z.looseObject({ latencyMs: z.number() });

export async function identityMap(): Promise<Record<string, string>> {
  const rows = await db.select().from(T.elderIdentity);
  return Object.fromEntries(rows.map((r) => [r.elderId, r.displayName]));
}

export function stateView(s: EngineState, names: Record<string, string> | null) {
  const tasks = Object.values(s.tasks).sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
  const brief = (t: (typeof tasks)[number]) => ({ taskId: t.id, kind: t.kind, priority: t.priority, status: t.status, phase: t.phase, elderId: t.data.elderId, item: t.data.itemId });
  const active = s.activeTaskId ? s.tasks[s.activeTaskId] : null;
  const r = s.robot;
  return {
    ok: true,
    run: s.run,
    clock: { mode: s.clock.mode, now: new Date(s.clock.now).toISOString() },
    robot: {
      pose: { x: +r.x.toFixed(3), y: +r.y.toFixed(3), yawDeg: +r.yaw.toFixed(1) }, location: describeLocation(r.x, r.y),
      arm: r.arm, holding: r.holding, tray: r.tray, batteryPct: Math.round(r.battery), estop: r.estop, light: r.light,
      navMode: r.navMode, action: r.action ? { actionId: r.action.id, kind: r.action.kind, waypointId: r.action.waypointId, itemId: r.action.itemId } : null,
    },
    screen: r.screen,
    lastSay: s.recentSays.at(-1)?.text ?? null,
    activeTask: active ? brief(active) : null,
    queue: tasks.filter((t) => t.id !== s.activeTaskId).map(brief),
    elders: Object.values(s.monitors).map((m) => {
      const b = s.bracelets[m.deviceId].last;
      const online = !!b && b.link === "online" && m.deviceIssue !== "offline";
      return {
        elderId: m.elderId, deviceId: m.deviceId, ...(names && { name: names[m.elderId] }),
        bracelet: { online, wearing: b?.wearing ?? null, batteryPct: b ? Math.round(b.battery) : null, hr: online ? b.hr : null, spo2: online ? b.spo2 : null, source: s.bracelets[m.deviceId].source },
        health: { state: m.state, deviceIssue: m.deviceIssue, alertId: m.activeAlertId },
      };
    }),
    alerts: Object.values(s.alerts).map((a) => ({ alertId: a.id, elderId: a.elderId, type: a.type, severity: a.severity, state: a.state, items: a.values.items, hr: a.values.hr, spo2: a.values.spo2, startedAt: new Date(a.startedAt).toISOString(), signalLost: a.signalLost,
      // 紧急联系"先问老人": 询问/倒计时阶段与再问计数, 供家属端/屏幕按钮使用
      helpPhase: a.helpPhase, countdownEndsAt: a.countdownEndsAt == null ? null : new Date(a.countdownEndsAt).toISOString(), declines: a.declines, reasks: a.reasks, emergencyCallId: a.emergencyCallId })),
    emergencyCalls: Object.values(s.emergencyCalls).map((c) => ({ callId: c.id, alertId: c.alertId, elderId: c.elderId, trigger: c.trigger, channels: c.channels, status: c.status, createdAt: new Date(c.createdAt).toISOString(), resolvedAt: c.resolvedAt == null ? null : new Date(c.resolvedAt).toISOString(), resolvedBy: c.resolvedBy, note: c.note })),
    medPending: tasks.filter((t) => t.kind === "med_remind").map((t) => ({ taskId: t.id, elderId: t.data.elderId, medName: t.data.medName, slot: `${t.data.color} ${t.data.slot}`, phase: t.phase })),
    person: s.person,
    disclaimer: DISCLAIMER,
  };
}

const runFilter = (column: Parameters<typeof eq>[0], run: number | null): SQL | undefined => (run == null ? undefined : eq(column, run));

export async function listEvents(run: number, after: number, limit: number, type?: string) {
  return db.select().from(T.events).where(and(eq(T.events.run, run), gt(T.events.id, after), type ? eq(T.events.type, type) : undefined)).orderBy(asc(T.events.id)).limit(limit);
}

export const listAlerts = (run: number | null) => db.select().from(T.alerts).where(runFilter(T.alerts.run, run)).orderBy(desc(T.alerts.startedAt), desc(T.alerts.alertId)).limit(200);
export const listTasks = (run: number | null) => db.select().from(T.tasks).where(runFilter(T.tasks.run, run)).orderBy(desc(T.tasks.createdAt), desc(T.tasks.taskId)).limit(200);
export const listMedLogs = (run: number | null) => db.select().from(T.medLogs).where(runFilter(T.medLogs.run, run)).orderBy(desc(T.medLogs.taskId)).limit(200);
export const listNotifications = (run: number | null) => db.select().from(T.notifications).where(runFilter(T.notifications.run, run)).orderBy(desc(T.notifications.ts), desc(T.notifications.id)).limit(200);
export const listPatrolLogs = (run: number | null, limit = 500) => db.select().from(T.patrolLogs).where(runFilter(T.patrolLogs.run, run)).orderBy(asc(T.patrolLogs.id)).limit(limit);
export const listReports = (run: number | null) => db.select().from(T.patrolReports).where(runFilter(T.patrolReports.run, run)).orderBy(desc(T.patrolReports.createdAt)).limit(50);
export const listVitals = (run: number, deviceId: string | null, limit: number) =>
  db.select().from(T.vitals).where(and(eq(T.vitals.run, run), deviceId ? eq(T.vitals.deviceId, deviceId) : undefined)).orderBy(desc(T.vitals.id)).limit(limit);

const RECORD_LABEL: Record<string, string> = { created: "已触发", reminded: "已提醒", confirmed: "老人说: 我没事", escalated: "已升级", elder_responded_after_escalation: "老人已回应", handled_by_caregiver: "护理端已处理", recovered: "已恢复", closed: "已关闭", signal_lost: "信号丢失", severity_upgraded: "级别升高", reprompted: "再次询问", countdown_started: "拨号倒计时", declined: "老人说: 不需要", soft_reask: "读数仍异常, 再问一次", emergency_call_cancelled: "家属停止呼叫" };

export const listEmergencyCalls = (run: number | null) => db.select().from(T.emergencyCalls).where(runFilter(T.emergencyCalls.run, run)).orderBy(desc(T.emergencyCalls.createdAt), desc(T.emergencyCalls.callId)).limit(200);

/** 通知卡片补充"处理记录"与当前确认状态(文档 §4.4); 存量字段是发出时刻的快照。 */
export async function withProcessingRecord<N extends { relatedId: string | null; fields: unknown }>(items: N[]) {
  const ids = [...new Set(items.map((n) => n.relatedId).filter((v): v is string => !!v && /-AL\d+$/.test(v)))];
  if (!ids.length) return items;
  const [timeline, current] = await Promise.all([
    db.select().from(T.alertEvents).where(inArray(T.alertEvents.alertId, ids)).orderBy(asc(T.alertEvents.id)),
    db.select().from(T.alerts).where(inArray(T.alerts.alertId, ids)),
  ]);
  return items.map((n) => {
    const a = current.find((x) => x.alertId === n.relatedId);
    if (!a) return n;
    return { ...n, confirmStatus: a.ackedAt ? "confirmed" : "unconfirmed", alertState: a.state, processingRecord: timeline.filter((t) => t.alertId === a.alertId).map((t) => ({ ts: t.ts, event: t.event, label: RECORD_LABEL[t.event] ?? t.event })) };
  });
}

export async function alertDetail(id: string) {
  const [alert] = await db.select().from(T.alerts).where(eq(T.alerts.alertId, id));
  if (!alert) return null;
  const timeline = await db.select().from(T.alertEvents).where(eq(T.alertEvents.alertId, id)).orderBy(asc(T.alertEvents.id));
  return { alert, timeline };
}

export async function taskDetail(id: string) {
  const [task] = await db.select().from(T.tasks).where(eq(T.tasks.taskId, id));
  if (!task) return null;
  const timeline = await db.select().from(T.taskEvents).where(eq(T.taskEvents.taskId, id)).orderBy(asc(T.taskEvents.id));
  return { task, timeline };
}

export async function markRead(id: string) {
  const rows = await db.update(T.notifications).set({ status: "read" }).where(and(eq(T.notifications.id, id), eq(T.notifications.status, "sent"))).returning();
  return rows.length > 0;
}

export async function reportById(id: string): Promise<PatrolReport | null> {
  const [row] = await db.select().from(T.patrolReports).where(eq(T.patrolReports.id, id));
  if (!row) return null;
  const parsed = patrolReportCheck.safeParse(row.report);
  return parsed.success ? (row.report as PatrolReport) : null;
}

export function reportMarkdown(r: PatrolReport): string {
  const t = (v: number) => new Date(v).toISOString();
  return [
    `# 巡检报告 ${r.id}`, "",
    `> 数据来源: ${r.source === "sim" ? "后端仿真执行器(非 Gazebo 实测)" : "外部执行器上报"}`, "",
    `- 状态: ${r.status}`, `- 起止: ${t(r.startedAt)} → ${t(r.endedAt)}(${r.durationS} s)`,
    `- 圈数: ${r.lapsCompleted}/${r.lapsRequested}`, `- 到达: ${r.arrivals}/${r.targets}`,
    `- 平均到位误差: ${r.avgArrivalErrorM == null ? "无数据" : `${r.avgArrivalErrorM} m`}`,
    `- 失败点: ${r.failedPoints.join("、") || "无"}(重试 ${r.retries} 次)`,
    `- 手环在线率: ${r.braceletOnlineRate == null ? "无数据" : `${(r.braceletOnlineRate * 100).toFixed(1)}%`}`,
    `- 告警打断/恢复: ${r.interrupted}/${r.resumed}`, "", "## 异常事件",
    ...(r.abnormalEvents.length ? r.abnormalEvents.map((a) => `- ${t(a.ts)} ${a.waypointId} ${a.eventCode}`) : ["- 无"]), "",
  ].join("\n");
}

/** 子女端当日摘要: 只汇总本轮数据库记录, 只含编号。 */
export async function familySummary(run: number) {
  const [alertRows, medRows, noteRows, reportRows, taskRows] = await Promise.all([listAlerts(run), listMedLogs(run), listNotifications(run), listReports(run), listTasks(run)]);
  const elders = ELDER_IDS.map((id) => {
    const meds = medRows.filter((m) => m.elderId === id);
    const vital = alertRows.filter((a) => a.elderId === id && a.type === "vital_abnormal");
    const taken = meds.filter((m) => m.ackedAt && m.state !== "refused").length;
    const missed = meds.filter((m) => ["escalated", "refused", "not_delivered"].includes(m.state) && !(m.state === "escalated" && m.ackedAt)).length;
    const open = vital.filter((a) => !a.resolvedAt).length;
    const line = [
      meds.length ? `服药提醒 ${meds.length} 次, 确认 ${taken} 次${missed ? `, 需跟进 ${missed} 次` : ""}` : "暂无服药提醒",
      vital.length ? `读数异常 ${vital.length} 次(升级 ${vital.filter((a) => a.escalatedAt).length} 次${open ? `, ${open} 次尚未恢复` : ""})` : "无读数异常告警",
    ].join("; ");
    return { elderId: id, medReminders: meds.length, medConfirmed: taken, medNeedFollowUp: missed, vitalAlerts: vital.length, openAlerts: open, text: `${id}: ${line}。` };
  });
  const helps = alertRows.filter((a) => a.type === "call_help").length;
  return {
    ok: true, run, elders, helpCalls: helps,
    unreadNotifications: noteRows.filter((n) => n.status === "sent").length,
    patrols: reportRows.length, fetches: taskRows.filter((t) => t.kind === "fetch" && t.result?.startsWith("delivered")).length,
    text: [...elders.map((e) => e.text), helps ? `呼叫帮助 ${helps} 次。` : "", "以上为提醒与通知记录, 不是医学判断。"].filter(Boolean).join(""),
  };
}

export async function metrics(run: number | null) {
  const [taskRows, alertRows, medRows, patrolRows, stopRows, susp] = await Promise.all([
    db.select().from(T.tasks).where(runFilter(T.tasks.run, run)),
    db.select().from(T.alerts).where(runFilter(T.alerts.run, run)),
    db.select().from(T.medLogs).where(runFilter(T.medLogs.run, run)),
    db.select().from(T.patrolLogs).where(runFilter(T.patrolLogs.run, run)),
    db.select().from(T.events).where(and(runFilter(T.events.run, run), eq(T.events.type, "base_stopped"))),
    db.select().from(T.taskEvents).where(and(runFilter(T.taskEvents.run, run), eq(T.taskEvents.event, "suspended"))),
  ]);
  const rate = (ok: number, n: number) => (n ? { value: +(ok / n).toFixed(3), ok, n } : { value: "待测", ok: 0, n: 0 });
  const ofKind = (k: string) => taskRows.filter((t) => t.kind === k && ["done", "failed", "cancelled"].includes(t.state));
  const fetches = ofKind("fetch");
  const errs = patrolRows.map((r) => r.arrivalErrorM).filter((v): v is number => v != null);
  const latencies = stopRows.flatMap((r) => {
    const p = latencyPayloadCheck.safeParse(r.payload);
    return p.success ? [p.data.latencyMs] : [];
  });
  const vital = alertRows.filter((a) => a.type === "vital_abnormal");
  return {
    ok: true,
    scope: run == null ? "all-runs" : `run-${run}`,
    source: "后端仿真执行器; 非 Gazebo / 实机数据, 不可直接写入对外材料的导航与抓取指标",
    patrolReachRate: rate(patrolRows.filter((r) => r.reachSuccess).length, patrolRows.length),
    patrolAvgArrivalErrorM: errs.length ? { value: +(errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(4), n: errs.length } : { value: "待测", n: 0 },
    fetchDeliverRate: rate(fetches.filter((t) => t.result?.startsWith("delivered")).length, fetches.length),
    alerts: { total: vital.length, confirmed: vital.filter((a) => a.ackSource && !a.escalatedAt).length, escalated: vital.filter((a) => a.escalatedAt).length, helpCalls: alertRows.length - vital.length },
    med: Object.fromEntries(["confirmed", "escalated", "refused", "not_delivered"].map((s) => [s, medRows.filter((m) => m.state === s).length])),
    emergencyStopLatencyMsMax: latencies.length ? { value: Math.max(...latencies), n: latencies.length } : { value: "待测", n: 0 },
    suspensions: susp.length,
  };
}
