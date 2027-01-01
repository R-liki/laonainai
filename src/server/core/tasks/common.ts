import type { Engine } from "../engine";
import { waypoint } from "../layout";
import type { ActionResult, RobotAction, Task } from "../types";

export interface TaskHandler {
  start(e: Engine, t: Task): void;
  resume(e: Engine, t: Task): void;
  tick?(e: Engine, t: Task): void;
  onAction?(e: Engine, t: Task, a: RobotAction, r: ActionResult): void;
  suspend?(e: Engine, t: Task): void;
  cancel?(e: Engine, t: Task): void;
}

export function near(e: Engine, waypointId: string, tol = 0.15): boolean {
  const p = waypoint(waypointId).pose;
  return Math.hypot(p[0] - e.s.robot.x, p[1] - e.s.robot.y) <= tol;
}

/** 当前任务结束后, 若队列为空且不在充电位, 安排回位。 */
export function maybeReturnHome(e: Engine) {
  if (!e.openTasks().length && !near(e, "P0", 0.3)) e.createTask("return_home", {});
}

export const returnHome: TaskHandler = {
  start: goHome,
  resume: goHome,
  onAction(e, t, a, r) {
    if (a.kind !== "navigate") return;
    if (r.success) e.finish(t, "done", "已回到充电位");
    else if (t.retryCount < 1) {
      t.retryCount++;
      e.startAction(t.id, "navigate", { waypointId: "P0" });
    } else {
      e.say("暂时无法回到充电位, 请人工协助。");
      e.finish(t, "failed", "返回充电位失败");
    }
  },
};

function goHome(e: Engine, t: Task) {
  if (near(e, "P0", 0.15)) return e.finish(t, "done", "已在充电位");
  e.setPhase(t, "nav");
  e.screen("返回充电位", []);
  e.startAction(t.id, "navigate", { waypointId: "P0" });
}
