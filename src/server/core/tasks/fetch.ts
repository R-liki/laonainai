// 语音取物状态机: NAV_P1 → ARRIVE_CHECK → DETECT → CONFIRM → GRASP → PLACE_TRAY → NAV_P2 → DELIVERED → RETURN。
import type { Engine } from "../engine";
import { graspable } from "../kinematics";
import { item, waypoint } from "../layout";
import { angleDiff } from "../nav";
import type { ActionResult, CommandResult, Task } from "../types";
import { maybeReturnHome, type TaskHandler } from "./common";

const nameOf = (t: Task) => item(t.data.itemId!)!.name;

export function createFetchTask(e: Engine, itemId: string): CommandResult {
  const it = item(itemId);
  if (!it || !it.enabled) return { ok: false, code: "unsupported", message: "目前只支持固定位置的遥控器、小水杯和手帕纸" };
  const dup = e.openTasks("fetch")[0];
  if (dup) return { ok: false, code: "conflict", message: `正在办${nameOf(dup)}这件事, 请稍候`, taskId: dup.id };
  const onTray = e.s.robot.tray;
  if (onTray && onTray !== itemId) return { ok: false, code: "conflict", message: `托盘上还有${item(onTray)!.name}, 请先把上面的东西交给家里人, 我再来帮您` };
  const t = e.createTask("fetch", { itemId, navRetry: 0, redock: 0, detectRetry: 0, graspRetry: 0 });
  // 播报里动词不与物品名相邻(如"去拿遥控器"): 否则麦克风回声会再下一次取物指令
  e.say(e.openTasks("emergency").length || e.openTasks("med_remind").length ? `好嘞, 忙完手头的事就去办${it.name}这件事。` : `好嘞, 这就去办${it.name}这件事。`);
  return { ok: true, message: `开始取${it.name}`, taskId: t.id };
}

function go(e: Engine, t: Task, phase: "nav_p1" | "nav_p2") {
  e.setPhase(t, phase);
  e.screen(phase === "nav_p1" ? "去茶几" : "给您送过去", [nameOf(t)]);
  e.startAction(t.id, "navigate", { waypointId: phase === "nav_p1" ? "P1" : "P2" });
}

function act(e: Engine, t: Task, phase: string, kind: "detect" | "grasp" | "place_tray", itemId = t.data.itemId!) {
  e.setPhase(t, phase);
  e.startAction(t.id, kind, { itemId });
}

/** 开始与断点恢复共用: 按机器人手里/托盘上的实际情况决定从哪一步继续。 */
function begin(e: Engine, t: Task) {
  const r = e.s.robot;
  const id = t.data.itemId!;
  if (r.tray === id) {
    t.data.navRetry = 0;
    return go(e, t, "nav_p2");
  }
  if (r.holding === id) return act(e, t, "place_tray", "place_tray");
  if (r.holding) {
    e.say("我先把手里的东西放到托盘上。");
    return act(e, t, "unload", "place_tray", r.holding);
  }
  // 尚未拿到: 场景可能已变化, 重新靠位、识别、确认
  t.data.navRetry = 0;
  t.data.redock = 0;
  go(e, t, "nav_p1");
}

function fail(e: Engine, t: Task, message: string) {
  e.say(message);
  e.screen("取物未完成", [message]);
  e.finish(t, "failed", message);
  e.secureArm("system");
  maybeReturnHome(e);
}

function arriveCheck(e: Engine, t: Task, r: ActionResult) {
  const p = waypoint("P1").pose;
  const robot = e.s.robot;
  const errM = r.arrivalErrorM ?? Math.hypot(robot.x - p[0], robot.y - p[1]);
  const errDeg = r.arrivalErrorDeg ?? Math.abs(angleDiff(robot.yaw, p[2]));
  const g = graspable(item(t.data.itemId!)!, [robot.x, robot.y, robot.yaw]);
  const inGate = errM <= e.s.rules.arrivalGateM + 1e-6 && errDeg <= e.s.rules.arrivalGateDeg + 1e-6;
  e.setPhase(t, "arrive_check", { arrivalErrorM: errM, arrivalErrorDeg: errDeg, inGate, graspable: g.ok, reason: g.reason });
  if (inGate && g.ok) return act(e, t, "detect", "detect");
  if (t.data.redock! < 1) {
    t.data.redock!++;
    t.retryCount++;
    e.say("我再对准一下位置。");
    return go(e, t, "nav_p1");
  }
  fail(e, t, "到位偏差太大, 我先不抓。请人工协助。");
}

function ask(e: Engine, t: Task) {
  const it = item(t.data.itemId!)!;
  e.say(`我看到一个${it.color_name}${it.name}, 是您要的那件吗?`); // 不说"是这个吗": 回声截到"是这个"等于替老人确认
  e.screen("请确认", [`${it.color_name}${it.name}`, "请说“是”或“不是”"]);
}

export const fetch: TaskHandler = {
  start: begin,
  resume: begin,
  onAction(e, t, a, r) {
    if (a.kind === "navigate") {
      if (!r.success) {
        if (t.data.navRetry! < 1) {
          t.data.navRetry!++;
          t.retryCount++;
          return e.startAction(t.id, "navigate", { waypointId: a.waypointId });
        }
        return fail(e, t, t.phase === "nav_p2" ? `暂时无法到达, 请人工协助。${nameOf(t)}在我的托盘上。` : "暂时无法到达, 请人工协助。");
      }
      if (t.phase === "nav_p1") return arriveCheck(e, t, r);
      e.setPhase(t, "handover");
      e.say(`${nameOf(t)}已经放在托盘上了。`);
      e.screen("请取走", [nameOf(t), "拿到后可以说“拿到了”"]);
    } else if (a.kind === "detect") {
      if (r.success) {
        e.setPhase(t, "confirm");
        t.data.reasked = false;
        return ask(e, t);
      }
      if (t.data.detectRetry! < 1) {
        t.data.detectRetry!++;
        t.retryCount++;
        return act(e, t, "detect", "detect");
      }
      fail(e, t, `没有看清, 请把${nameOf(t)}放到茶几靠边位置。`);
    } else if (a.kind === "grasp") {
      if (r.success) {
        t.data.graspMs = e.now - a.startedAt;
        e.taskEvent(t, "grasp_done", { graspMs: t.data.graspMs, retries: t.data.graspRetry });
        return act(e, t, "place_tray", "place_tray");
      }
      if (t.data.graspRetry! < 1) {
        t.data.graspRetry!++;
        t.retryCount++;
        e.say("没抓稳, 我再试一次。");
        return act(e, t, "grasp", "grasp");
      }
      fail(e, t, `这个我抓不住, 请把${nameOf(t)}放到托盘旁。`);
    } else if (a.kind === "place_tray") {
      if (!r.success) return fail(e, t, "放到托盘时出错, 请人工协助。");
      if (t.phase === "unload") return begin(e, t);
      e.setPhase(t, "stow");
      e.startAction(t.id, "safe_pose");
    } else if (a.kind === "safe_pose" && t.phase === "stow") {
      t.data.navRetry = 0;
      go(e, t, "nav_p2");
    }
  },
  tick(e, t) {
    const waited = (e.now - t.phaseSince) / 1000;
    if (t.phase === "confirm") {
      if (waited >= e.s.rules.fetchConfirmTimeoutS) {
        e.say("没有收到确认, 这件东西我先不去动。");
        e.finish(t, "cancelled", "确认超时");
        maybeReturnHome(e);
      } else if (waited >= e.s.rules.fetchConfirmTimeoutS / 2 && !t.data.reasked) {
        t.data.reasked = true;
        ask(e, t);
      }
    } else if (t.phase === "handover" && waited >= e.s.rules.handoverTimeoutS) {
      // 没人取走就留在沙发旁等, 不带着东西离开; 高优先级任务仍可打断
      e.say(`${nameOf(t)}还在托盘上, 请及时交给家里人。`);
      e.finish(t, "done", "delivered_waiting_pickup");
    }
  },
};

export function confirmFetch(e: Engine, yes: boolean): CommandResult {
  const t = e.activeTask();
  if (!t || t.kind !== "fetch" || t.phase !== "confirm") return { ok: false, code: "conflict", message: "现在没有等您点头的事情" };
  if (yes) act(e, t, "grasp", "grasp");
  else {
    e.say("好嘞, 那我不去动它了。");
    e.finish(t, "cancelled", "user_rejected");
    maybeReturnHome(e);
  }
  return { ok: true, message: yes ? "已确认, 开始抓取" : "已取消抓取", taskId: t.id };
}

export function itemTaken(e: Engine): CommandResult {
  const had = e.s.robot.tray;
  if (!had) return { ok: false, code: "conflict", message: "托盘上没有物品" };
  e.s.robot.tray = null;
  e.say("好嘞, 不客气。");
  e.event("item_taken", { itemId: had });
  // 取物任务即使正处于挂起状态, 也要结束, 否则恢复后会重复去拿
  const t = e.openTasks("fetch").find((x) => x.data.itemId === had);
  if (t) e.finish(t, "done", "delivered");
  maybeReturnHome(e);
  return { ok: true, message: "已记录物品取走" };
}
