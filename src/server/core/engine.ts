// 确定性仿真引擎: 状态 + 时间步进 -> 副作用列表。不访问数据库/网络, 便于测试。
import { sampleBracelet } from "./bracelet";
import { ACTION_SECONDS, PRIORITY, TZ_OFFSET_MIN } from "./config";
import { processSample, tickAlerts } from "./health";
import { waypoint } from "./layout";
import { planNav, poseAt } from "./nav";
import { handlers } from "./tasks";
import { createMedTask } from "./tasks/medication";
import type { ActionKind, ActionResult, Alert, EngineState, Effect, Notification, RobotAction, Task, TaskData, TaskKind } from "./types";

export const STEP_MS = 500;

export class Engine {
  fx: Effect[] = [];
  private navCache = new Map<string, ReturnType<typeof planNav>>();
  constructor(public s: EngineState) {}

  /** 按 (from, to) 精确复用导航计划; 相同输入必得相同结果, 避免重复 A*。 */
  private planNavCached(from: [number, number, number], to: [number, number, number]): ReturnType<typeof planNav> {
    const key = `${from[0]},${from[1]},${from[2]}|${to[0]},${to[1]},${to[2]}`;
    const hit = this.navCache.get(key);
    if (hit !== undefined) return hit;
    const plan = planNav(from, to);
    if (this.navCache.size >= 256) this.navCache.clear();
    this.navCache.set(key, plan);
    return plan;
  }

  get now() {
    return this.s.clock.now;
  }

  random(): number {
    // mulberry32, 种子保存在状态里 -> 重启后可复现
    let t = (this.s.rng = (this.s.rng + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  nextId(kind: keyof EngineState["seq"]): string {
    const prefix = { task: "T", alert: "AL", notif: "N", action: "AC", call: "EC" }[kind];
    return `R${this.s.run}-${prefix}${String(++this.s.seq[kind]).padStart(4, "0")}`;
  }

  event(type: string, payload: Record<string, unknown>) {
    this.fx.push({ t: "event", ts: this.now, type, payload });
  }

  say(text: string, priority: "normal" | "urgent" = "normal") {
    // 3 秒内同一句话不重复播报
    const last = this.s.recentSays.at(-1);
    if (last?.text === text && this.now - last.at < 3000) return;
    this.s.recentSays = [...this.s.recentSays.slice(-5), { text, at: this.now }];
    this.event("say", { text, priority });
  }

  /** 屏幕(机器人头部屏幕 / 镜像页)。alertId 让页面上的"需要/不需要"按钮知道对应哪条告警。 */
  screen(title: string, lines: string[] = [], alertId: string | null = null) {
    this.s.robot.screen = { title, lines, alertId };
  }

  notify(n: Omit<Notification, "id" | "ts">) {
    const key = `${n.kind}:${n.relatedId}`;
    for (const [k, at] of Object.entries(this.s.recentNotify)) if (this.now - at >= 60_000) delete this.s.recentNotify[k];
    if (this.now - (this.s.recentNotify[key] ?? -1e15) < 60_000) return;
    this.s.recentNotify[key] = this.now;
    const full: Notification = { ...n, id: this.nextId("notif"), ts: this.now };
    this.fx.push({ t: "notification", n: full });
    this.event("notification", { id: full.id, level: full.level, title: full.title, relatedId: full.relatedId });
  }

  alertChanged(a: Alert, event: string, detail: Record<string, unknown>) {
    this.fx.push({ t: "alert", alert: structuredClone(a) });
    this.fx.push({ t: "alertEvent", ts: this.now, alertId: a.id, event, detail });
    this.event("alert", { alertId: a.id, event, state: a.state, severity: a.severity, elderId: a.elderId });
  }

  // ---------- 任务与调度 ----------
  activeTask(): Task | null {
    return this.s.activeTaskId ? (this.s.tasks[this.s.activeTaskId] ?? null) : null;
  }

  openTasks(kind?: TaskKind): Task[] {
    return Object.values(this.s.tasks).filter((t) => !kind || t.kind === kind);
  }

  createTask(kind: TaskKind, data: TaskData): Task {
    const task: Task = {
      id: this.nextId("task"), kind, priority: PRIORITY[kind], status: "queued", phase: "queued", phaseSince: this.now,
      createdAt: this.now, startedAt: null, finishedAt: null, result: null, retryCount: 0, suspendCount: 0, data,
    };
    this.s.tasks[task.id] = task;
    this.taskEvent(task, "created", { kind, priority: task.priority });
    return task;
  }

  taskEvent(task: Task, event: string, detail: Record<string, unknown> = {}) {
    this.fx.push({ t: "task", task: structuredClone(task) });
    this.fx.push({ t: "taskEvent", ts: this.now, taskId: task.id, event, detail });
    this.event("task", { taskId: task.id, kind: task.kind, event, phase: task.phase, status: task.status, ...detail });
  }

  setPhase(task: Task, phase: string, detail: Record<string, unknown> = {}) {
    task.phase = phase;
    task.phaseSince = this.now;
    this.taskEvent(task, "phase", { phase, ...detail });
  }

  finish(task: Task, status: "done" | "failed" | "cancelled", result: string) {
    task.status = status;
    task.result = result;
    task.finishedAt = this.now;
    if (this.s.robot.action?.taskId === task.id) this.cancelAction("task_finished");
    this.taskEvent(task, status, { result });
    delete this.s.tasks[task.id];
    if (this.s.activeTaskId === task.id) this.s.activeTaskId = null;
  }

  cancelTask(task: Task, reason: string) {
    handlers[task.kind].cancel?.(this, task);
    const wasActive = this.s.activeTaskId === task.id;
    this.finish(task, "cancelled", reason);
    const held = this.s.robot.holding;
    // 取消时夹爪里有东西: 先放回托盘再收臂, 不带物到处走
    if (task.kind === "fetch" && held && !this.s.robot.estop && !this.activeTask()) this.startAction("system", "place_tray", { itemId: held });
    else if (wasActive) this.secureArm("system");
  }

  cancelNonEmergency(reason: string) {
    for (const t of this.openTasks()) if (t.kind !== "emergency") this.cancelTask(t, reason);
  }

  suspend(task: Task) {
    this.cancelAction("preempted"); // 先取消导航目标, 再停底盘
    task.status = "suspended";
    task.suspendCount++;
    this.s.activeTaskId = null;
    handlers[task.kind].suspend?.(this, task);
    this.taskEvent(task, "suspended", { checkpoint: task.phase, holding: this.s.robot.holding, tray: this.s.robot.tray });
  }

  private activate(task: Task) {
    const resuming = task.status === "suspended";
    task.status = "running";
    task.startedAt ??= this.now;
    this.s.activeTaskId = task.id;
    this.taskEvent(task, resuming ? "resumed" : "started", { checkpoint: task.phase });
    handlers[task.kind][resuming ? "resume" : "start"](this, task);
  }

  schedule() {
    const active = this.activeTask();
    if (this.s.robot.estop) {
      if (active) this.suspend(active);
      return;
    }
    const best = this.openTasks()
      .filter((t) => t.status === "queued" || t.status === "suspended")
      .sort((a, b) => a.priority - b.priority || Number(b.status === "suspended") - Number(a.status === "suspended") || a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
    if (!best) return;
    if (!active) this.activate(best);
    else if (best.priority < active.priority) {
      this.suspend(active);
      this.activate(best);
    }
  }

  // ---------- 机器人动作 ----------
  private armSafe() {
    return this.s.robot.arm === "safe" || this.s.robot.arm === "holding_safe";
  }

  secureArm(taskId: string) {
    if (!this.armSafe() && this.s.robot.action?.kind !== "safe_pose") this.startAction(taskId, "safe_pose");
  }

  startAction(taskId: string, kind: ActionKind, opts: { waypointId?: string; itemId?: string } = {}) {
    const r = this.s.robot;
    if (r.estop) return;
    if (r.action) this.cancelAction("superseded");
    // 臂动时底盘锁死: 机械臂不在安全位时, 先收臂再导航
    if (kind === "navigate" && !this.armSafe()) {
      this.startAction(taskId, "safe_pose");
      (r.action as RobotAction | null)!.waypointId = opts.waypointId;
      return;
    }
    const action: RobotAction = { id: this.nextId("action"), kind, taskId, startedAt: this.now, durationS: 0, timeoutS: 60, ...opts };
    if (kind === "navigate") {
      const plan = this.planNavCached([r.x, r.y, r.yaw], waypoint(opts.waypointId!).pose as [number, number, number]);
      if (plan) action.plan = plan;
      action.durationS = plan ? plan.rotStartS + plan.driveS + plan.rotEndS : 1;
      action.timeoutS = 180;
    } else {
      action.durationS = ACTION_SECONDS[kind];
      if (kind !== "detect") r.arm = "moving";
    }
    r.action = action;
    this.event("action_started", { actionId: action.id, kind, ...opts });
  }

  cancelAction(reason: string) {
    const r = this.s.robot;
    const a = r.action;
    if (!a) return;
    if (a.kind === "navigate" && a.plan && r.navMode === "sim") {
      [r.x, r.y, r.yaw] = poseAt(a.plan, (this.now - a.startedAt) / 1000);
    }
    if (a.kind === "grasp" || a.kind === "place_tray" || a.kind === "safe_pose") r.arm = "extended";
    r.action = null;
    this.event("action_cancelled", { actionId: a.id, kind: a.kind, reason });
  }

  completeAction(result: ActionResult) {
    const r = this.s.robot;
    const a = r.action;
    if (!a) return;
    r.action = null;
    if (a.kind === "grasp") {
      r.arm = "extended";
      if (result.success) r.holding = a.itemId!;
    } else if (a.kind === "place_tray") {
      r.arm = "extended";
      if (result.success) {
        r.tray = r.holding;
        r.holding = null;
      }
    } else if (a.kind === "safe_pose") {
      r.arm = r.holding ? "holding_safe" : "safe";
    }
    this.event("action_finished", { actionId: a.id, kind: a.kind, ...result });
    if (a.kind === "safe_pose" && a.waypointId) {
      this.startAction(a.taskId, "navigate", { waypointId: a.waypointId });
      return;
    }
    if (a.taskId === "system" && a.kind === "place_tray") return this.secureArm("system");
    const task = this.activeTask();
    if (task && task.id === a.taskId) handlers[task.kind].onAction?.(this, task, a, result);
  }

  private simResult(a: RobotAction): ActionResult {
    const f = this.s.faults;
    const r = this.s.robot;
    if (a.kind === "navigate") {
      if (!a.plan || f.navFail > 0) {
        if (a.plan) f.navFail--;
        return { success: false, message: "导航失败(仿真)" };
      }
      const errM = f.arrivalErrorM ?? 0.008 + this.random() * 0.027;
      const errDeg = f.arrivalErrorDeg ?? (this.random() - 0.5) * 2.4;
      const dir = this.random() * Math.PI * 2;
      [r.x, r.y, r.yaw] = [a.plan.to[0] + errM * Math.cos(dir), a.plan.to[1] + errM * Math.sin(dir), a.plan.to[2] + errDeg];
      // 注入误差按次数消耗(默认 1 次, 模拟"二次靠位后改善")
      if (f.arrivalErrorTimes > 0 && --f.arrivalErrorTimes === 0) f.arrivalErrorM = f.arrivalErrorDeg = null;
      return { success: true, arrivalErrorM: Number(errM.toFixed(4)), arrivalErrorDeg: Number(Math.abs(errDeg).toFixed(2)) };
    }
    if (a.kind === "detect" && f.detectFail > 0) {
      f.detectFail--;
      return { success: false, message: "未识别到目标(仿真)" };
    }
    if (a.kind === "grasp" && f.graspFail > 0) {
      f.graspFail--;
      return { success: false, message: "抓取失败(仿真)" };
    }
    return { success: true };
  }

  private progressAction() {
    const r = this.s.robot;
    const a = r.action;
    if (!a) return;
    const elapsed = (this.now - a.startedAt) / 1000;
    if (r.navMode === "external") {
      if (elapsed >= a.timeoutS) this.completeAction({ success: false, message: "外部执行器超时" });
      return;
    }
    if (a.kind === "navigate" && a.plan && elapsed < a.durationS) {
      [r.x, r.y, r.yaw] = poseAt(a.plan, elapsed);
    }
    if (elapsed >= a.durationS) this.completeAction(this.simResult(a));
  }

  // ---------- 时间推进 ----------
  private sampleAll() {
    for (const br of Object.values(this.s.bracelets)) {
      if (br.source === "sim") {
        if (this.now - br.lastSampleAt >= 1000) {
          br.lastSampleAt = this.now;
          processSample(this, sampleBracelet(this, br));
        }
      } else if (this.now - br.lastSampleAt >= 10_000 && br.last && Math.floor(this.now / STEP_MS) % 2 === 0) {
        // 外部手环超过 10 s 无数据: 之后每秒按"离线"处理(lastSampleAt 只记录真实数据)
        processSample(this, { ...br.last, ts: this.now, link: "offline", hr: null, spo2: null });
      }
    }
  }

  private medClock() {
    const local = new Date(this.now + TZ_OFFSET_MIN * 60_000);
    const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
    for (const sch of this.s.schedules) {
      if (!sch.enabled) continue;
      const [h, m] = sch.time.split(":").map(Number);
      const late = minutes - (h * 60 + m);
      const key = `${local.toISOString().slice(0, 10)}:${sch.id}`;
      if (late >= 0 && late < 5 && !this.s.firedSchedules.includes(key)) {
        this.s.firedSchedules = [...this.s.firedSchedules.slice(-99), key];
        createMedTask(this, sch, "schedule");
      }
    }
    for (const t of this.openTasks("med_remind")) {
      if (t.status !== "running" && !t.data.windowStart && !t.data.delayNotified && this.now - t.createdAt >= this.s.rules.medDeliveryDeadlineS * 1000) {
        t.data.delayNotified = true;
        this.notify({ kind: "med_delayed", level: "warning", audience: "caregiver", title: `服药提醒延迟 ${t.data.elderId}`, body: "提醒任务长时间未能送达, 请人工关注。", elderId: t.data.elderId ?? null, deviceId: null, relatedId: t.id, fields: {} });
      }
    }
  }

  private battery(dtS: number) {
    const r = this.s.robot;
    const moving = r.action?.kind === "navigate";
    const dock = waypoint("P0").pose;
    const docked = !r.action && Math.hypot(r.x - dock[0], r.y - dock[1]) < 0.15;
    r.battery = Math.min(100, Math.max(0, r.battery + dtS * (moving ? -0.01 : docked ? 0.05 : -0.002)));
    if (r.battery < 20 && !r.lowBatteryNotified) {
      r.lowBatteryNotified = true;
      this.notify({ kind: "robot_low_battery", level: "warning", audience: "caregiver", title: "机器人电量低", body: "将在空闲时返回充电位。", elderId: null, deviceId: null, relatedId: "robot", fields: {} });
      if (!this.openTasks("return_home").length) this.createTask("return_home", {});
    } else if (r.battery > 40) r.lowBatteryNotified = false;
  }

  step(dtMs = STEP_MS) {
    this.s.clock.now += dtMs;
    this.sampleAll();
    tickAlerts(this);
    this.medClock();
    // 先调度本步新产生的告警/服药任务; 动作完成或任务在 tick 中结束时当步立即补调度,
    // 否则挂起任务要多等一步(0.5 s)才恢复, 且期间会对外暴露无活动任务的空档。
    // 导航计划已按起止点缓存(planNavCached), 同一状态重复调度不会重复跑 A*。
    this.schedule();
    this.progressAction();
    this.schedule();
    const active = this.activeTask();
    if (active) handlers[active.kind].tick?.(this, active);
    this.schedule();
    this.battery(dtMs / 1000);
    const r = this.s.robot;
    r.light = r.estop || Object.keys(this.s.alerts).length ? "red" : this.activeTask() ? "green" : "blue";
    if (!this.activeTask() && !Object.keys(this.s.alerts).length && !r.estop) this.screen("待命", ["我在这里, 需要帮忙请叫我"]);
  }

  /**
   * 推进时钟到 toMs。
   * - 省略 dtMs: 保持默认 0.5 s 整步, 不足一步的尾差丢弃(既有确定性测试行为不变)。
   * - 传入精确 dtMs(毫秒, 由调用方按墙钟差值给出): 按 dtMs 步进, 末段不足一步时以剩余时间补一个分数步,
   *   使时钟精确对齐到 toMs(eliminate 丢弃的 <500ms 尾差)。
   */
  advance(toMs: number, dtMs?: number) {
    if (dtMs === undefined) {
      while (this.s.clock.now + STEP_MS <= toMs) this.step();
      return;
    }
    if (!(dtMs > 0) || !Number.isFinite(dtMs)) return;
    while (this.s.clock.now + dtMs <= toMs) this.step(dtMs);
    const tail = toMs - this.s.clock.now;
    if (tail > 0) this.step(tail);
  }
}
