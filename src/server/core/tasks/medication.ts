// 吃药提醒: 提醒 -> 确认 -> 15s 再提醒 -> 30s 升级。只提醒/确认/通知, 不判断剂量、不发药。
import type { Engine } from "../engine";
import type { AckSource, CommandResult, MedLog, MedSchedule, Task } from "../types";
import { maybeReturnHome, near, type TaskHandler } from "./common";

const ELDER_SOURCES: AckSource[] = ["voice", "screen", "page"];

function log(e: Engine, t: Task, state: MedLog["state"], extra: Partial<MedLog> = {}) {
  e.fx.push({ t: "medLog", log: { taskId: t.id, elderId: t.data.elderId!, scheduleId: t.data.scheduleId ?? null, state, ...extra } });
}

export function createMedTask(e: Engine, sch: MedSchedule, trigger: string): CommandResult {
  const dup = e.openTasks("med_remind").find((t) => t.data.elderId === sch.elderId);
  if (dup) return { ok: false, code: "conflict", message: `${sch.elderId} 已有未完成的服药提醒`, taskId: dup.id };
  const t = e.createTask("med_remind", { scheduleId: sch.id, elderId: sch.elderId, medName: sch.medName, slot: sch.slot, color: sch.color, waypointId: sch.waypointId, windowStart: null, navRetry: 0, trigger });
  log(e, t, "queued");
  return { ok: true, message: "服药提醒已排入任务", taskId: t.id };
}

/** 排队中的服药计划最长等多久: 超过仍没发出去就放弃并通知(绝不静默丢弃)。 */
export const MED_DEFER_LIMIT_MS = 60 * 60_000;
const deferList = (e: Engine) => (e.s.deferredSchedules ??= []);

/** 到点时同一老人还有未完成的服药提醒: 排队(releaseDeferredSchedules 每个时间步重试), 并通知护理端。 */
export const MAX_DEFERRED = 19; // 同时排队上限(两位老人一天最多几剂, 正常到不了)
export function deferSchedule(e: Engine, sch: MedSchedule, key: string): void {
  const list = deferList(e);
  if (list.length >= MAX_DEFERRED) {
    // 排满了: 最早的一条等不到了 —— 放弃并通知(绝不静默丢弃)
    const oldest = list[0];
    e.s.firedSchedules = [...e.s.firedSchedules.slice(-99), oldest.key];
    e.notify({ kind: "med_deferred_dropped", level: "warning", audience: "caregiver", title: `排队中的服药提醒未发出 ${oldest.elderId ?? ""}`, body: "排队的提醒太多, 最早的一条被放弃, 请人工确认。", elderId: oldest.elderId, deviceId: null, relatedId: null, fields: {} });
  }
  e.s.deferredSchedules = [...list.slice(1 - MAX_DEFERRED), { key, since: e.now, elderId: sch.elderId }];
  e.event("med_schedule_deferred", { scheduleId: sch.id, elderId: sch.elderId, key });
  // relatedId = 计划 id: 60 s 内同一条通知只发一次, 不同计划排队各自有通知(修前都用 null, 60 s 内排队的第二条会被去重吞掉)
  e.notify({ kind: "med_deferred", level: "warning", audience: "caregiver", title: `服药提醒排队 ${sch.elderId}`, body: `${sch.time} 的 ${sch.medName}: 到点时老人还有未完成的服药提醒, 将在其结束后补发(最多 60 分钟)。`, elderId: sch.elderId, deviceId: null, relatedId: sch.id, fields: { medName: sch.medName, time: sch.time } });
}

/** 某计划的排队项移除: 这一剂已经由别的途径提醒到了(手动触发 / 同一计划的提醒已在进行), 不再补发 —— 否则同一剂药会提醒两次。 */
export function dropDeferred(e: Engine, scheduleId: string): void {
  const before = deferList(e).length;
  e.s.deferredSchedules = deferList(e).filter((d) => !d.key.endsWith(`:${scheduleId}`));
  if (e.s.deferredSchedules.length !== before) e.event("med_schedule_undeferred", { scheduleId });
}

/** 冲突原因: 挡路的那条提醒就是同一个计划(这一剂已经在提醒中) → 本次到点视为已发, 不排队。 */
export const sameScheduleOpen = (e: Engine, r: CommandResult, scheduleId: string) => typeof r.taskId === "string" && e.s.tasks[r.taskId]?.data.scheduleId === scheduleId;

/** 排队的计划: 老人没有未完成的服药提醒了就补发; 排队超过 MED_DEFER_LIMIT_MS 仍未发出 → 放弃并通知。 */
export function releaseDeferredSchedules(e: Engine): void {
  const keep: { key: string; since: number; elderId: string | null }[] = [];
  for (const d of deferList(e)) {
    const sch = e.s.schedules.find((x) => d.key.endsWith(`:${x.id}`));
    const drop = (why: string) => e.notify({ kind: `med_deferred_${why}`, level: "warning", audience: "caregiver", title: `排队中的服药提醒未发出 ${sch?.elderId ?? d.elderId ?? ""}`, body: why === "dropped" ? "排队超过 60 分钟仍未发出, 请人工确认。" : "计划已被删除或停用。", elderId: sch?.elderId ?? d.elderId, deviceId: null, relatedId: null, fields: { medName: sch?.medName ?? null, time: sch?.time ?? null } });
    // 放弃的计划记进 firedSchedules: 否则下一个时间步"到点 5 分钟内且未发过"的条件又成立, 会被再次排队
    const giveUp = (why: string) => {
      e.s.firedSchedules = [...e.s.firedSchedules.slice(-99), d.key];
      drop(why);
    };
    if (!sch || !sch.enabled) { giveUp("removed"); continue; }
    if (e.now - d.since > MED_DEFER_LIMIT_MS) { giveUp("dropped"); continue; }
    const r = createMedTask(e, sch, "schedule_deferred");
    if (r.ok) {
      e.s.firedSchedules = [...e.s.firedSchedules.slice(-99), d.key];
      e.notify({ kind: "med_deferred_release", level: "info", audience: "caregiver", title: `排队的服药提醒已发出 ${sch.elderId}`, body: `${sch.time} 的 ${sch.medName}: 前一个提醒已结束, 现已补发。`, elderId: sch.elderId, deviceId: null, relatedId: typeof r.taskId === "string" ? r.taskId : null, fields: { medName: sch.medName, time: sch.time } });
      continue;
    }
    if (r.code === "conflict" && !sameScheduleOpen(e, r, sch.id)) keep.push(d); // 另一剂的提醒仍在进行: 继续排队
    else if (r.code === "conflict") e.s.firedSchedules = [...e.s.firedSchedules.slice(-99), d.key]; // 同一剂已在提醒: 视为已发
    else giveUp("dropped"); // 其它失败(不该发生): 不再重试
  }
  e.s.deferredSchedules = keep;
}

function phrase(t: Task) {
  return `${t.data.elderId} 您好, 该吃${t.data.medName}了, 药盒${t.data.color}${t.data.slot}。`;
}

function announce(e: Engine, t: Task) {
  e.setPhase(t, "waiting");
  t.data.windowStart = e.now;
  t.data.remindedAgain = false;
  e.say(phrase(t));
  e.screen(`服药提醒 ${t.data.elderId}`, [t.data.medName!, `药盒: ${t.data.color} ${t.data.slot}`, "已确认请点按或说“我吃了”"]);
  log(e, t, "waiting", { remindedAt: e.now });
}

function goOrAnnounce(e: Engine, t: Task) {
  t.data.windowStart = null;
  if (near(e, t.data.waypointId!, 0.15)) return announce(e, t);
  e.setPhase(t, "nav");
  e.screen("前往提醒服药", [t.data.elderId!]);
  e.startAction(t.id, "navigate", { waypointId: t.data.waypointId });
}

export const medication: TaskHandler = {
  start: goOrAnnounce,
  resume: goOrAnnounce, // 被告警打断后重新计时, 不把处理告警的时间算作"未确认"
  onAction(e, t, a, r) {
    if (a.kind !== "navigate") return;
    if (r.success) return announce(e, t);
    if (t.data.navRetry! < 1) {
      t.data.navRetry!++;
      t.retryCount++;
      return e.startAction(t.id, "navigate", { waypointId: t.data.waypointId });
    }
    e.say(`暂时无法到达。${phrase(t)}`);
    e.notify({ kind: "med_not_delivered", level: "warning", audience: "both", title: `服药提醒未送达 ${t.data.elderId}`, body: "机器人导航失败, 请人工提醒。", elderId: t.data.elderId!, deviceId: null, relatedId: t.id, fields: { medName: t.data.medName } });
    log(e, t, "not_delivered");
    e.finish(t, "failed", "导航失败, 提醒未送达");
  },
  tick(e, t) {
    if (t.phase !== "waiting" || t.data.windowStart == null) return;
    const waited = (e.now - t.data.windowStart) / 1000;
    if (waited >= e.s.rules.medAckTimeoutS) {
      log(e, t, "escalated", { escalatedAt: e.now });
      e.s.escalatedMeds = [...e.s.escalatedMeds.slice(-9), { taskId: t.id, elderId: t.data.elderId!, scheduleId: t.data.scheduleId ?? null, at: e.now }];
      e.notify({ kind: "med_unconfirmed", level: "warning", audience: "both", title: `未确认服药 ${t.data.elderId}`, body: `${t.data.medName} 提醒两次后仍未确认。`, elderId: t.data.elderId!, deviceId: null, relatedId: t.id, fields: { medName: t.data.medName, slot: t.data.slot } });
      e.say("我先告诉家属一声, 吃过之后再来告诉我一声也行。");
      e.finish(t, "done", "escalated");
      maybeReturnHome(e);
    } else if (waited >= e.s.rules.medRemindAgainS && !t.data.remindedAgain) {
      t.data.remindedAgain = true;
      e.say(`再提醒一下, ${phrase(t)}`);
      e.taskEvent(t, "reminded_again");
      log(e, t, "waiting", { reRemindedAt: e.now });
    }
  },
  cancel(e, t) {
    log(e, t, "cancelled");
  },
};

export function ackMed(e: Engine, taskId: string | null, response: "taken" | "refused", source: AckSource): CommandResult {
  const open = e.openTasks("med_remind").sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || a.createdAt - b.createdAt);
  const t = taskId ? open.find((x) => x.id === taskId) : open[0];
  if (!t) {
    const late = e.s.escalatedMeds.filter((m) => (!taskId || m.taskId === taskId) && e.now - m.at < 2 * 3600_000).at(-1);
    if (late && response === "taken") {
      e.s.escalatedMeds = e.s.escalatedMeds.filter((m) => m !== late);
      e.fx.push({ t: "medLog", log: { ...late, state: "escalated", ackedAt: e.now, ackSource: source } });
      e.notify({ kind: "med_late_confirm", level: "info", audience: "both", title: `事后确认服药 ${late.elderId}`, body: "此前未确认的服药提醒, 老人已补充确认。", elderId: late.elderId, deviceId: null, relatedId: late.taskId, fields: {} });
      e.say("好嘞, 已经补记下来了。");
      return { ok: true, message: "已记录事后确认", taskId: late.taskId, late: true };
    }
    return { ok: false, code: "not_found", message: "现在没有待确认的服药提醒" };
  }
  // 老人侧的"我吃了"(语音 / 屏幕 / 页面按钮): 只有提醒已经送到(机器人在老人身边, phase = waiting)时才算确认;
  // 途中(去老人那里的导航阶段)说的不算 —— 到了会再提醒一次, 那时再说一遍即可。护理端手动记录不受此限。
  if (response === "taken" && ELDER_SOURCES.includes(source) && t.phase !== "waiting") {
    e.taskEvent(t, "premature_med_ack", { source, phase: t.phase });
    return { ok: false, code: "conflict", message: "我还在路上, 到了您身边再说一声。", taskId: t.id, phase: t.phase };
  }
  if (response === "taken") {
    log(e, t, "confirmed", { ackedAt: e.now, ackSource: source });
    e.say("好嘞, 已经记下来了。");
    e.finish(t, "done", "confirmed");
  } else {
    log(e, t, "refused", { ackedAt: e.now, ackSource: source });
    e.notify({ kind: "med_refused", level: "warning", audience: "both", title: `拒绝服药 ${t.data.elderId}`, body: `${t.data.medName}: 老人表示不吃, 请人工跟进。`, elderId: t.data.elderId!, deviceId: null, relatedId: t.id, fields: { medName: t.data.medName } });
    e.say("好嘞, 我会告诉家属。用药问题请和医生或家人确认。");
    e.finish(t, "done", "refused");
  }
  maybeReturnHome(e);
  return { ok: true, message: response === "taken" ? "已确认服药" : "已记录拒服并通知", taskId: t.id };
}
