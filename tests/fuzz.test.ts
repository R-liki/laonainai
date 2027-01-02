// 随机操作序列 + 安全不变量。任何失败都带种子与步号, 可复现。
import { describe, expect, it } from "vitest";
import { BAND_MODES } from "../src/server/core/bracelet";
import * as C from "../src/server/core/commands";
import { ELDER_IDS } from "../src/server/core/config";
import { Engine } from "../src/server/core/engine";
import { ackAlert } from "../src/server/core/health";
import { LAYOUT, waypoint } from "../src/server/core/layout";
import { ackMed } from "../src/server/core/tasks/medication";

const PHRASES = ["帮我拿遥控器", "帮我拿水杯", "帮我拿手帕纸", "是", "不是", "好的", "我没事", "不舒服", "我吃了", "我不吃", "取消", "停下", "拿到了", "呼叫帮助", "取消呼叫", "巡检", "回去充电", "再说一遍", "急停", "嗯"];

function clearance(x: number, y: number) {
  return Math.min(...LAYOUT.obstacles.map((b) => Math.hypot(Math.max(b[0] - x, 0, x - b[1]), Math.max(b[2] - y, 0, y - b[3]))));
}

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
}

function randomAction(e: Engine, r: () => number) {
  const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)];
  const sample = () =>
    C.ingestSample(e, {
      deviceId: pick(ELDER_IDS),
      hr: pick([70, 140, 0, null]),
      spo2: pick([97, 85, null]),
      battery: pick([80, 5]),
      link: pick(["online", "offline"] as const),
      wearing: r() < 0.9,
    });
  const roll = r();
  if (roll < 0.33) C.handleVoice(e, pick(PHRASES));
  else if (roll < 0.5) C.setBand(e, pick(BAND_MODES), pick(ELDER_IDS));
  else if (roll < 0.63) C.setBand(e, "normal", pick(ELDER_IDS));
  else if (roll < 0.69) C.triggerMed(e, pick(ELDER_IDS));
  else if (roll < 0.73) ackMed(e, null, r() < 0.8 ? "taken" : "refused", "screen");
  else if (roll < 0.79) {
    const a = pick(Object.values(e.s.alerts));
    if (a) ackAlert(e, a.id, pick(["screen", "caregiver"] as const), r() < 0.8 ? "resume" : "cancel");
  } else if (roll < 0.82) C.setEstop(e, !e.s.robot.estop);
  else if (roll < 0.86) C.setFaults(e, pick([{ navFail: 2 }, { graspFail: 2 }, { detectFail: 2 }, { arrivalErrorM: 0.12, arrivalErrorTimes: 2 }]));
  else if (roll < 0.89) C.taskCommand(e, { action: pick(["start_patrol", "start_fetch", "return_home", "cancel"] as const) });
  else if (roll < 0.935) sample();
  else if (roll < 0.95) C.setNavMode(e, e.s.robot.navMode === "sim" ? "external" : "sim");
  else if (roll < 0.985) {
    if (e.s.robot.navMode === "external") randomActionResult(e, r);
    else sample();
  } else sample();
  e.schedule();
}

/** 外部执行器: 对当前动作回报结果(导航必须带实测位姿; 偶尔注入失败/不可抓位姿)。 */
function randomActionResult(e: Engine, r: () => number) {
  const a = e.s.robot.action;
  if (!a || e.s.robot.navMode !== "external") return;
  if (a.kind === "navigate") {
    if (a.waypointId && r() < 0.85) {
      const pose = waypoint(a.waypointId).pose as [number, number, number];
      C.actionResult(e, a.id, { success: true, pose });
    } else C.actionResult(e, a.id, { success: false, message: "仿真: 外部导航失败" });
    return;
  }
  if (a.kind === "detect" && r() < 0.2) {
    // 识别到但横放: 视为识别后不可抓, 不走抓取
    C.actionResult(e, a.id, { success: true, itemPose: [2.2, 2.69, 0.63, 0] });
    return;
  }
  C.actionResult(e, a.id, { success: r() < 0.85 });
}

function invariants(e: Engine, where: string) {
  const { robot: r, tasks, alerts, monitors, activeTaskId, clock, rules } = e.s;
  const fail = (what: string) => expect.fail(`${where}: ${what}`);
  if (r.action?.kind === "navigate" && !["safe", "holding_safe"].includes(r.arm)) fail(`带臂移动 arm=${r.arm}`);
  if (r.estop && r.action) fail(`急停中仍有动作 ${r.action.kind}`);
  if (clearance(r.x, r.y) < 0.2) fail(`机器人进入障碍物 (${r.x.toFixed(2)}, ${r.y.toFixed(2)})`);
  if (r.holding && r.holding === r.tray) fail("同一物品同时在夹爪和托盘");
  if (activeTaskId && !tasks[activeTaskId]) fail("活动任务不存在");
  if (Object.values(tasks).filter((t) => t.status === "running").length > 1) fail("多个任务同时运行");
  const active = activeTaskId ? tasks[activeTaskId] : null;
  if (!r.estop && active && active.kind !== "emergency" && Object.values(tasks).some((t) => t.kind === "emergency")) fail("紧急任务未抢占");
  for (const a of Object.values(alerts)) if (a.state === "pending_confirm" && !Object.values(tasks).some((t) => t.kind === "emergency" && t.data.alertId === a.id)) fail(`待确认告警没有紧急任务 ${a.id}`);
  // 询问阶段满 ackTimeoutS 必须转移(进入倒计时 / declined / 升级); 倒计时阶段到点必须升级
  for (const a of Object.values(alerts)) if (a.state === "pending_confirm" && a.helpPhase === "ask" && clock.now - a.promptedAt > rules.ackTimeoutS * 1000 + 500) fail(`告警询问超时未转移 ${a.id}`);
  for (const a of Object.values(alerts)) if (a.state === "pending_confirm" && a.helpPhase === "countdown" && a.countdownEndsAt != null && clock.now > a.countdownEndsAt + 500) fail(`拨号倒计时到点未升级 ${a.id}`);
  // 老人说"不需要"的告警绝不产生紧急呼叫
  for (const a of Object.values(alerts)) if (a.state === "declined" && a.emergencyCallId) fail(`declined 告警不应有紧急呼叫 ${a.id}`);
  for (const m of Object.values(monitors)) if (m.activeAlertId && !alerts[m.activeAlertId]) fail("监测器指向已结束告警");
  for (const a of Object.values(alerts)) if (a.type === "vital_abnormal" && monitors[a.deviceId!].activeAlertId !== a.id) fail(`告警失联 ${a.id}`);
}

describe("随机压力(第 4 轮审查)", () => {
  it("150 个种子 × 1500 步, 不变量始终成立且最终可收敛", () => {
    const reached = new Set<string>();
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed);
      const e = new Engine(C.initialState(seed, "manual", 0));
      // 打断密度分三档, 保证既有高频抢占, 也能走到抓取/递送等深层阶段
      const rate = [0.008, 0.025, 0.08][seed % 3];
      for (let i = 0; i < 1500; i++) {
        if (r() < rate) randomAction(e, r);
        if (r() < 0.004) C.taskCommand(e, { action: "start_fetch", item: ["remote", "cup", "tissue_pack"][seed % 3] });
        if (e.activeTask()?.phase === "confirm" && r() < 0.15) C.handleVoice(e, "是");
        if (e.s.robot.tray && r() < 0.01) C.handleVoice(e, "拿到了");
        if (e.s.robot.estop && r() < 0.05) C.setEstop(e, false);
        e.step();
        invariants(e, `seed=${seed} step=${i}`);
        for (const f of e.fx) if (f.t === "taskEvent" && f.event === "phase") reached.add(String((f.detail as { phase: string }).phase));
        e.fx = [];
      }
      // 收敛: 解除急停、切回仿真执行器、恢复读数、护理端处理告警、逐一回应提问, 队列必须清空
      C.setEstop(e, false);
      C.setNavMode(e, "sim");
      for (const id of ELDER_IDS) C.setBand(e, "normal", id);
      C.setFaults(e, { navFail: 0, graspFail: 0, detectFail: 0, arrivalErrorM: null, arrivalErrorTimes: 0 });
      for (let i = 0; i < 1600 && (Object.keys(e.s.tasks).length || Object.keys(e.s.alerts).length); i++) {
        for (const a of Object.values(e.s.alerts)) if (a.state !== "handled") ackAlert(e, a.id, "caregiver");
        const t = e.activeTask();
        if (t?.kind === "fetch" && t.phase === "confirm") C.handleVoice(e, "是");
        if (t?.kind === "med_remind" && t.phase === "waiting") ackMed(e, null, "taken", "screen");
        if (e.s.robot.tray) e.s.robot.tray = null;
        e.step();
        invariants(e, `seed=${seed} drain=${i}`);
        e.fx = [];
      }
      expect({ seed, tasks: Object.values(e.s.tasks).map((t) => `${t.kind}:${t.status}:${t.phase}`), alerts: Object.values(e.s.alerts).map((a) => a.state) }).toEqual({ seed, tasks: [], alerts: [] });
    }
    // 防止随机测试"空转": 深层阶段必须真的走到过
    for (const phase of ["confirm", "grasp", "place_tray", "stow", "nav_p2", "handover", "securing", "dwell", "waiting"]) expect([...reached]).toContain(phase);
  });

  it("外部执行器 actionResult + 外部手环 ingestSample: 20 个种子下不变量成立且可收敛", () => {
    const pick = <T>(list: readonly T[], r: () => number) => list[Math.floor(r() * list.length)];
    const seenActions = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      const r = rng(seed + 1000);
      const e = new Engine(C.initialState(seed, "manual", 0));
      C.setNavMode(e, "external");
      C.ingestSample(e, { deviceId: ELDER_IDS[0], hr: 72, spo2: 98, battery: 80, link: "online", wearing: true });
      for (let i = 0; i < 600; i++) {
        const roll = r();
        if (roll < 0.25) randomAction(e, r);
        else if (roll < 0.55) randomActionResult(e, r);
        else if (roll < 0.7) {
          C.ingestSample(e, {
            deviceId: pick(ELDER_IDS, r),
            hr: pick([70, 115, 140], r),
            spo2: pick([98, 91, 85], r),
            battery: 80,
            link: r() < 0.08 ? "offline" : "online",
            wearing: r() < 0.95,
          });
        }
        if (r() < 0.02) C.setNavMode(e, e.s.robot.navMode === "external" ? "sim" : "external");
        if (e.activeTask()?.phase === "confirm" && r() < 0.35) C.handleVoice(e, "是");
        if (e.s.robot.tray && r() < 0.06) C.handleVoice(e, "拿到了");
        e.step();
        invariants(e, `external seed=${seed} step=${i}`);
        for (const f of e.fx) {
          if (f.t === "event" && f.type === "action_finished") seenActions.add(String(f.payload.kind));
          if (f.t === "taskEvent" && f.event === "phase") seenActions.add(`phase:${String((f.detail as { phase: string }).phase)}`);
        }
        e.fx = [];
      }
      // 收敛
      C.setEstop(e, false);
      C.setNavMode(e, "sim");
      for (const id of ELDER_IDS) C.setBand(e, "normal", id);
      C.setFaults(e, { navFail: 0, graspFail: 0, detectFail: 0, arrivalErrorM: null, arrivalErrorTimes: 0 });
      for (let i = 0; i < 1600 && (Object.keys(e.s.tasks).length || Object.keys(e.s.alerts).length); i++) {
        for (const a of Object.values(e.s.alerts)) if (a.state !== "handled") ackAlert(e, a.id, "caregiver");
        const t = e.activeTask();
        if (t?.kind === "fetch" && t.phase === "confirm") C.handleVoice(e, "是");
        if (t?.kind === "med_remind" && t.phase === "waiting") ackMed(e, null, "taken", "screen");
        if (e.s.robot.tray) e.s.robot.tray = null;
        e.step();
        invariants(e, `external seed=${seed} drain=${i}`);
        e.fx = [];
      }
      expect({ seed, tasks: Object.values(e.s.tasks).map((t) => `${t.kind}:${t.status}:${t.phase}`), alerts: Object.values(e.s.alerts).map((a) => a.state) }).toEqual({ seed, tasks: [], alerts: [] });
    }
    // 外部执行器动作结果确实被消费(导航动作由 actionResult 完成)
    expect(seenActions.has("navigate")).toBe(true);
  });
});
