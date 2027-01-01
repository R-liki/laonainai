// 吃药提醒: 提醒 -> 确认 -> 15s 再提醒 -> 30s 升级。只提醒/确认/通知, 不判断剂量、不发药。
import type { Engine } from "../engine";
import type { AckSource, CommandResult, MedLog, MedSchedule, Task } from "../types";
import { maybeReturnHome, near, type TaskHandler } from "./common";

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
