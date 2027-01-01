// 优先级 0: 停底盘、机械臂回安全姿态、原地等待。机器人只通知, 不前往。
import type { Engine } from "../engine";
import { robotCanContinue } from "../health";
import type { Task } from "../types";
import type { TaskHandler } from "./common";

function secure(e: Engine, t: Task) {
  const a = e.s.alerts[t.data.alertId!];
  if (!a) return e.finish(t, "done", "告警已结束");
  e.screen(a.type === "call_help" ? "已呼叫家属/护理端" : `健康提醒 ${a.elderId}`, a.type === "call_help" ? ["请原地休息, 通知已发出"] : [a.values.items.join("、"), `心率 ${a.values.hr} · 血氧 ${a.values.spo2}%`, "请确认: 我没事 / 不舒服"]);
  e.event("base_stopped", { alertId: a.id, latencyMs: e.now - a.promptedAt });
  const armSafe = e.s.robot.arm === "safe" || e.s.robot.arm === "holding_safe";
  if (armSafe) e.setPhase(t, "waiting");
  else {
    e.setPhase(t, "securing");
    e.secureArm(t.id);
  }
}

export const emergency: TaskHandler = {
  start: secure,
  resume: secure,
  onAction(e, t, a) {
    if (a.kind === "safe_pose") e.setPhase(t, "waiting");
  },
  tick(e, t) {
    const a = e.s.alerts[t.data.alertId!];
    if (!robotCanContinue(a)) return;
    // 机械臂尚未收好时不结束, 避免带臂移动
    if (t.phase === "securing" && e.s.robot.action?.taskId === t.id) return;
    e.finish(t, "done", a ? a.state : "resolved");
    const rest = e.openTasks();
    if (rest.length && !rest.some((x) => x.kind === "emergency")) e.say("好嘞, 我继续刚才的事情。");
  },
};
