// 文档 §9 回归清单(引擎级, 确定性时钟, 不需要数据库)。
import { describe, expect, it } from "vitest";
import presets from "../src/server/config/arm_presets.json";
import { confirmFetch } from "../src/server/core/tasks/fetch";
import { actionResult, handleVoice, ingestSample, initialState, resetRules, respondHealth, setNavMode, setBand, setEstop, setFaults, setPerson, setRules, taskCommand, triggerMed } from "../src/server/core/commands";
import { DEFAULT_RULES } from "../src/server/core/config";
import { resolveEmergencyCall } from "../src/server/core/emergency";
import { Engine } from "../src/server/core/engine";
import { ackAlert } from "../src/server/core/health";
import { graspable, itemMotion, solvePlace } from "../src/server/core/kinematics";
import { ITEMS, waypoint } from "../src/server/core/layout";
import { ackMed } from "../src/server/core/tasks/medication";
import { parseIntent } from "../src/server/core/voice";
import type { Effect, Task } from "../src/server/core/types";

const make = (seed?: number) => {
  const e = new Engine(initialState(1, "manual", 0));
  if (seed !== undefined) e.s.rng = seed;
  e.step();
  return e;
};
const run = (e: Engine, seconds: number) => e.advance(e.now + seconds * 1000);
function until(e: Engine, pred: () => boolean, maxS = 200) {
  for (let i = 0; i < maxS * 2; i++) {
    if (pred()) return true;
    e.step();
  }
  return pred();
}
const fx = <T extends Effect["t"]>(e: Engine, t: T) => e.fx.filter((f): f is Extract<Effect, { t: T }> => f.t === t);
const events = (e: Engine, type: string) => fx(e, "event").filter((f) => f.type === type).map((f) => f.payload);
const said = (e: Engine) => events(e, "say").map((p) => p.text as string);
const notes = (e: Engine) => fx(e, "notification").map((f) => f.n);
const emergencyNotes = (e: Engine) => notes(e).filter((n) => n.level === "emergency");
const alerts = (e: Engine) => Object.values(e.s.alerts);
const task = (e: Engine, kind: Task["kind"]) => e.openTasks(kind)[0];
const phase = (e: Engine, kind: Task["kind"]) => task(e, kind)?.phase;
const finished = (e: Engine, kind: Task["kind"]) => fx(e, "task").map((f) => f.task).filter((t) => t.kind === kind && ["done", "failed", "cancelled"].includes(t.status)).at(-1);
const medState = (e: Engine) => fx(e, "medLog").at(-1)?.log.state;

describe("健康告警", () => {
  it("H1 正常 60s 无告警无通知", () => {
    const e = make();
    run(e, 60);
    expect(alerts(e)).toHaveLength(0);
    expect(notes(e)).toHaveLength(0);
  });

  it("H2 HR115 持续≥5s 才告警, 确认后不升级, 3 次正常后恢复", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 4);
    expect(alerts(e)).toHaveLength(0);
    expect(e.s.monitors.A01.state).toBe("warn");
    run(e, 3);
    expect(alerts(e)[0]).toMatchObject({ state: "pending_confirm", severity: "mild" });
    expect(handleVoice(e, "我没事").ok).toBe(true);
    run(e, 20);
    expect(emergencyNotes(e)).toHaveLength(0);
    setBand(e, "recover", "A01");
    run(e, 5);
    expect(alerts(e)).toHaveLength(0);
    expect(e.s.monitors.A01.state).toBe("normal");
  });

  it("单次异常只记 WARN, 不打扰", () => {
    const e = make();
    setBand(e, "urgent", "A01");
    run(e, 1);
    setBand(e, "normal", "A01");
    run(e, 30);
    expect(alerts(e)).toHaveLength(0);
    expect(events(e, "health_warn")).toHaveLength(1);
    expect(said(e)).toHaveLength(0);
  });

  it("H3 15s 未确认升级恰好 1 次, 通知字段齐全", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 60);
    expect(alerts(e)[0].state).toBe("escalated");
    expect(emergencyNotes(e)).toHaveLength(1);
    for (const k of ["elderId", "deviceId", "abnormalItems", "currentValue", "durationS", "occurredAt", "robotLocation", "confirmStatus", "processing"]) expect(emergencyNotes(e)[0].fields).toHaveProperty(k);
  });

  it("H4 HR135+ 为紧急级别; 轻微可升级为紧急并重新询问", () => {
    const e = make();
    setBand(e, "urgent", "A01");
    run(e, 8);
    expect(alerts(e)[0].severity).toBe("urgent");
    const f = make();
    setBand(f, "mild", "A01");
    run(f, 8);
    ackAlert(f, alerts(f)[0].id, "screen");
    setBand(f, "urgent", "A01");
    run(f, 8);
    expect(alerts(f)[0]).toMatchObject({ severity: "urgent", state: "pending_confirm" });
    expect(task(f, "emergency")).toBeDefined();
  });

  it.each(["invalid", "offline", "off_wrist"] as const)("H5 %s 只报设备问题, 恢复后仍异常要再告警", (mode) => {
    const e = make();
    setBand(e, mode, "A01");
    run(e, 30);
    expect(alerts(e)).toHaveLength(0);
    expect(notes(e).some((n) => n.kind.startsWith("device_"))).toBe(true);
    expect(emergencyNotes(e)).toHaveLength(0);
    setBand(e, "urgent", "A01");
    run(e, 8);
    expect(alerts(e)).toHaveLength(1);
  });

  it("H5b 告警中掉线不算恢复, 超时照常升级; 上线仍异常重新询问", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 8);
    ackAlert(e, alerts(e)[0].id, "screen");
    setBand(e, "offline", "A01");
    run(e, 30);
    expect(alerts(e)[0]).toMatchObject({ signalLost: true, state: "confirmed" });
    setBand(e, "mild", "A01");
    run(e, 8);
    expect(alerts(e)[0].state).toBe("pending_confirm");
    setBand(e, "offline", "A01");
    run(e, 32); // 15 s 询问 + 10 s 拨号倒计时
    expect(alerts(e)[0].state).toBe("escalated");
  });

  it("低电量只提醒设备, 不屏蔽生命体征判断", () => {
    const e = make();
    setBand(e, "low_battery", "A01");
    run(e, 10);
    expect(notes(e).map((n) => n.kind)).toContain("device_low_battery");
    for (let i = 0; i < 8; i++) {
      ingestSample(e, { deviceId: "A01", hr: 140, spo2: 96, battery: 5, link: "online", wearing: true });
      run(e, 1);
    }
    expect(alerts(e)).toHaveLength(1);
  });

  it("H6 确认后持续异常满 60s(从异常开始算)再次升级且只一次", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 7);
    const a = alerts(e)[0];
    ackAlert(e, a.id, "voice");
    run(e, 50);
    expect(alerts(e)[0].state).toBe("confirmed");
    run(e, 10);
    expect(alerts(e)[0].state).toBe("escalated");
    expect(e.s.clock.now - a.startedAt).toBeLessThan(70_000);
    run(e, 120);
    expect(emergencyNotes(e)).toHaveLength(1);
  });

  it("H7 两位老人告警互不覆盖; 语音无法区分时不代为确认", () => {
    const e = make();
    setBand(e, "mild", "A01");
    setBand(e, "urgent", "A02");
    run(e, 8);
    expect(alerts(e).map((a) => a.elderId).sort()).toEqual(["A01", "A02"]);
    expect(e.openTasks("emergency")).toHaveLength(2);
    expect(handleVoice(e, "我没事")).toMatchObject({ ok: false, code: "ambiguous" });
    ackAlert(e, alerts(e).find((a) => a.elderId === "A01")!.id, "screen");
    expect(alerts(e).find((a) => a.elderId === "A02")!.state).toBe("pending_confirm");
    run(e, 2);
    expect(e.openTasks("emergency")).toHaveLength(1);
  });

  it("说“不舒服”立即升级, 不等 15s", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 7);
    handleVoice(e, "我有点不舒服");
    expect(alerts(e)[0].state).toBe("escalated");
    expect(emergencyNotes(e)).toHaveLength(1);
  });

  it("呼叫帮助立即通知, 不绑定身份, 需护理端处理", () => {
    const e = make();
    expect(handleVoice(e, "救命, 呼叫帮助").ok).toBe(true);
    handleVoice(e, "呼叫帮助");
    run(e, 5);
    expect(alerts(e)).toHaveLength(1);
    expect(alerts(e)[0].elderId).toBeNull();
    expect(emergencyNotes(e)).toHaveLength(1);
    expect(ackAlert(e, alerts(e)[0].id, "voice").ok).toBe(false);
    expect(ackAlert(e, alerts(e)[0].id, "caregiver").ok).toBe(true);
    run(e, 2);
    expect(e.openTasks("emergency")).toHaveLength(0);
  });
});

describe("吃药提醒", () => {
  const toWaiting = (e: Engine) => {
    expect(triggerMed(e, "A02").ok).toBe(true);
    expect(until(e, () => phase(e, "med_remind") === "waiting")).toBe(true);
    const p3 = waypoint("P3").pose;
    expect(Math.hypot(e.s.robot.x - p3[0], e.s.robot.y - p3[1])).toBeLessThan(0.05);
  };

  it("M1 到点→P3→提醒→确认", () => {
    const e = make();
    toWaiting(e);
    expect(handleVoice(e, "我吃了").ok).toBe(true);
    expect(medState(e)).toBe("confirmed");
    expect(notes(e)).toHaveLength(0);
  });

  it("M2 15s 再提醒, 30s 升级; 事后确认补记", () => {
    const e = make();
    toWaiting(e);
    run(e, 16);
    expect(said(e).some((t) => t.startsWith("再提醒"))).toBe(true);
    expect(medState(e)).toBe("waiting");
    run(e, 15);
    expect(medState(e)).toBe("escalated");
    expect(notes(e).map((n) => n.kind)).toEqual(["med_unconfirmed"]);
    expect(handleVoice(e, "我吃过了")).toMatchObject({ ok: true, late: true });
    expect(notes(e).at(-1)!.kind).toBe("med_late_confirm");
  });

  it("M3 拒服记录并通知; “还没吃”不算拒服也不算确认", () => {
    const e = make();
    toWaiting(e);
    handleVoice(e, "我还没吃");
    expect(phase(e, "med_remind")).toBe("waiting");
    handleVoice(e, "我不吃");
    expect(medState(e)).toBe("refused");
    expect(notes(e).map((n) => n.kind)).toContain("med_refused");
  });

  it("按计划时间自动触发, 同一天只触发一次; 重复手动触发被拒", () => {
    const e = make();
    e.s.clock.now = Date.parse("2027-01-06T07:59:50+08:00");
    for (const b of Object.values(e.s.bracelets)) b.lastSampleAt = 0;
    run(e, 15);
    expect(e.openTasks("med_remind")).toHaveLength(1);
    expect(triggerMed(e, "A02").ok).toBe(false);
    ackMed(e, null, "taken", "page");
    run(e, 120);
    expect(e.openTasks("med_remind")).toHaveLength(0);
  });

  it("提醒中被告警打断, 恢复后重新计时", () => {
    const e = make();
    toWaiting(e);
    run(e, 10);
    setBand(e, "mild", "A01");
    run(e, 8);
    expect(task(e, "med_remind").status).toBe("suspended");
    run(e, 10);
    handleVoice(e, "我没事");
    until(e, () => phase(e, "med_remind") === "waiting" && task(e, "med_remind").status === "running");
    run(e, 20);
    expect(medState(e)).toBe("waiting");
  });
});

describe("语音取物", () => {
  const start = (e: Engine) => {
    expect(handleVoice(e, "帮我拿遥控器")).toMatchObject({ ok: true, intent: "fetch" });
  };
  const toConfirm = (e: Engine) => expect(until(e, () => phase(e, "fetch") === "confirm")).toBe(true);
  const deliver = (e: Engine) => expect(until(e, () => phase(e, "fetch") === "handover")).toBe(true);

  it("F1 正常全流程 → 托盘递送 → 回充电位", () => {
    const e = make();
    start(e);
    toConfirm(e);
    expect(handleVoice(e, "是的").ok).toBe(true);
    deliver(e);
    expect(e.s.robot.tray).toBe("remote");
    expect(said(e)).toContain("遥控器已经放在托盘上了。");
    handleVoice(e, "拿到了");
    expect(finished(e, "fetch")!.result).toBe("delivered");
    expect(until(e, () => e.openTasks().length === 0)).toBe(true);
    expect(e.s.robot.tray).toBeNull();
  });

  it("没人取走时停在 P2 等待, 取走后才回位", () => {
    const e = make();
    start(e);
    toConfirm(e);
    handleVoice(e, "是");
    deliver(e);
    run(e, 60);
    const p2 = waypoint("P2").pose;
    expect(Math.hypot(e.s.robot.x - p2[0], e.s.robot.y - p2[1])).toBeLessThan(0.05);
    expect(e.openTasks()).toHaveLength(0);
    handleVoice(e, "拿到了");
    expect(e.openTasks("return_home")).toHaveLength(1);
  });

  it("F2 识别失败重试 1 次; 两次失败给提示并记录", () => {
    const e = make();
    setFaults(e, { detectFail: 1 });
    start(e);
    toConfirm(e);
    const f = make();
    setFaults(f, { detectFail: 2 });
    start(f);
    until(f, () => !task(f, "fetch"));
    expect(finished(f, "fetch")!.status).toBe("failed");
    expect(said(f).some((t) => t.includes("靠边"))).toBe(true);
  });

  it("F3 抓取失败 1 次重试成功; 连续 2 次走兜底, 不反复空抓", () => {
    const e = make();
    setFaults(e, { graspFail: 1 });
    start(e);
    toConfirm(e);
    handleVoice(e, "好的");
    deliver(e);
    const f = make();
    setFaults(f, { graspFail: 5 });
    start(f);
    toConfirm(f);
    handleVoice(f, "对");
    until(f, () => !task(f, "fetch"));
    expect(finished(f, "fetch")!.status).toBe("failed");
    expect(events(f, "action_started").filter((a) => a.kind === "grasp")).toHaveLength(2);
    until(f, () => f.openTasks().length === 0);
    expect(f.s.robot.arm).toBe("safe");
  });

  it("F4 到位超差二次靠位; 仍超则中止", () => {
    const e = make();
    setFaults(e, { arrivalErrorM: 0.09 });
    start(e);
    toConfirm(e);
    expect(task(e, "fetch").data.redock).toBe(1);
    const f = make();
    setFaults(f, { arrivalErrorM: 0.09, arrivalErrorTimes: 2 });
    start(f);
    until(f, () => !task(f, "fetch"));
    expect(finished(f, "fetch")!.status).toBe("failed");
    expect(events(f, "action_started").filter((a) => a.kind === "grasp")).toHaveLength(0);
  });

  it.each(["nav_p1", "detect", "confirm", "grasp", "place_tray", "stow", "nav_p2", "handover"])("F5 在 %s 阶段插入告警: ≤1s 停车收臂, 确认后从断点完成", (at) => {
    const e = make();
    start(e);
    const reach = (p: string) => until(e, () => phase(e, "fetch") === p);
    if (["grasp", "place_tray", "stow", "nav_p2", "handover"].includes(at)) {
      toConfirm(e);
      handleVoice(e, "是");
    }
    expect(reach(at)).toBe(true);
    // 直接注入一条已满足降噪条件的样本序列太慢, 用呼叫帮助验证同一抢占路径
    handleVoice(e, "呼叫帮助");
    e.schedule();
    expect(task(e, "fetch").status).toBe("suspended");
    expect(e.s.robot.action?.kind ?? "none").not.toBe("navigate");
    const pos = [e.s.robot.x, e.s.robot.y];
    run(e, 6);
    expect([e.s.robot.x, e.s.robot.y]).toEqual(pos);
    expect(["safe", "holding_safe"]).toContain(e.s.robot.arm);
    ackAlert(e, alerts(e)[0].id, "caregiver");
    expect(
      until(e, () => {
        if (phase(e, "fetch") === "confirm") confirmFetch(e, true);
        return phase(e, "fetch") === "handover" || !task(e, "fetch");
      }),
    ).toBe(true);
    expect(e.s.robot.tray).toBe("remote");
  });

  it("F5b 告警处理时选择取消", () => {
    const e = make();
    start(e);
    run(e, 3);
    setBand(e, "urgent", "A01");
    run(e, 8);
    ackAlert(e, alerts(e)[0].id, "screen", "cancel");
    expect(finished(e, "fetch")!.status).toBe("cancelled");
  });

  it("F6 “不是”取消抓取; 确认超时取消", () => {
    const e = make();
    start(e);
    toConfirm(e);
    handleVoice(e, "不是");
    expect(finished(e, "fetch")!.result).toBe("user_rejected");
    expect(events(e, "action_started").filter((a) => a.kind === "grasp")).toHaveLength(0);
    const f = make();
    start(f);
    toConfirm(f);
    run(f, 31);
    expect(finished(f, "fetch")!.result).toBe("确认超时");
  });

  it("F7 导航失败重试 1 次, 再失败请人工协助", () => {
    const e = make();
    setFaults(e, { navFail: 1 });
    start(e);
    toConfirm(e);
    const f = make();
    setFaults(f, { navFail: 2 });
    start(f);
    until(f, () => !task(f, "fetch"));
    expect(said(f).some((t) => t.includes("人工协助"))).toBe(true);
  });

  it("小水杯/手帕纸走同一流程; 纸巾盒与手机被拒绝", () => {
    for (const [text, id] of [["帮我拿水杯", "cup"], ["帮我拿一包手帕纸", "tissue_pack"]]) {
      const e = make();
      expect(handleVoice(e, text).ok).toBe(true);
      toConfirm(e);
      handleVoice(e, "是");
      deliver(e);
      expect(e.s.robot.tray).toBe(id);
    }
    expect(handleVoice(make(), "帮我拿纸巾盒")).toMatchObject({ ok: false, code: "unsupported" });
    expect(handleVoice(make(), "帮我拿手机")).toMatchObject({ ok: false, code: "unsupported" });
  });
});

describe("巡检 / 调度 / 安全", () => {
  it("P1 一圈 4 点 + 报告, 用时 ≤150s(仿真)", () => {
    const e = make();
    taskCommand(e, { action: "start_patrol" });
    until(e, () => !task(e, "patrol"));
    const r = fx(e, "patrolReport")[0].report;
    expect(r).toMatchObject({ status: "done", arrivals: 4, targets: 4 });
    expect(r.durationS).toBeLessThanOrEqual(150);
  });

  it("10 圈全部到达", () => {
    const e = make();
    taskCommand(e, { action: "start_patrol", laps: 10 });
    until(e, () => !task(e, "patrol"), 2000);
    expect(fx(e, "patrolReport")[0].report).toMatchObject({ arrivals: 40, failedPoints: [] });
  });

  it("P2 单点失败重试后记 NAV_FAIL 并继续", () => {
    const e = make();
    setFaults(e, { navFail: 2 });
    taskCommand(e, { action: "start_patrol" });
    until(e, () => !task(e, "patrol"));
    const r = fx(e, "patrolReport")[0].report;
    expect(r).toMatchObject({ arrivals: 3, retries: 1, failedPoints: ["第1圈 P1"] });
  });

  it("P3 告警打断巡检后恢复, 写进报告", () => {
    const e = make();
    taskCommand(e, { action: "start_patrol" });
    run(e, 5);
    setBand(e, "urgent", "A01");
    run(e, 8);
    handleVoice(e, "我没事");
    setBand(e, "normal", "A01");
    until(e, () => !task(e, "patrol"));
    expect(fx(e, "patrolReport")[0].report).toMatchObject({ interrupted: 1, resumed: 1, arrivals: 4 });
  });

  it("S1 优先级抢占与依次恢复: emergency > med > fetch > patrol", () => {
    const e = make();
    taskCommand(e, { action: "start_patrol" });
    run(e, 3);
    handleVoice(e, "帮我拿遥控器");
    e.schedule();
    expect(e.activeTask()!.kind).toBe("fetch");
    triggerMed(e, "A02");
    e.schedule();
    expect(e.activeTask()!.kind).toBe("med_remind");
    handleVoice(e, "呼叫帮助");
    e.schedule();
    expect(e.activeTask()!.kind).toBe("emergency");
    ackAlert(e, alerts(e)[0].id, "caregiver");
    const order: string[] = [];
    until(e, () => {
      const k = e.activeTask()?.kind;
      if (k && order.at(-1) !== k) order.push(k);
      if (phase(e, "fetch") === "confirm") confirmFetch(e, true);
      if (phase(e, "med_remind") === "waiting") ackMed(e, null, "taken", "screen");
      return e.openTasks().length === 0;
    }, 400);
    expect(order.filter((k) => k !== "emergency").slice(0, 3)).toEqual(["med_remind", "fetch", "patrol"]);
  });

  it("语音“取消”不能取消吃药提醒", () => {
    const e = make();
    triggerMed(e, "A02");
    run(e, 2);
    expect(handleVoice(e, "取消")).toMatchObject({ ok: false });
    expect(task(e, "med_remind")).toBeDefined();
  });

  it("急停: 停车停臂, 监测仍运行, 解除后恢复", () => {
    const e = make();
    taskCommand(e, { action: "start_patrol" });
    run(e, 5);
    setEstop(e, true);
    const pos = [e.s.robot.x, e.s.robot.y];
    setBand(e, "mild", "A01");
    run(e, 40);
    expect([e.s.robot.x, e.s.robot.y]).toEqual(pos);
    expect(emergencyNotes(e)).toHaveLength(1);
    ackAlert(e, alerts(e)[0].id, "caregiver");
    setBand(e, "normal", "A01");
    setEstop(e, false);
    expect(until(e, () => e.openTasks().length === 0, 300)).toBe(true);
  });

  it("匿名人体状态拒收图像/身份字段", () => {
    const e = make();
    const base = { detected: true, bbox: null, distanceM: 1.2, bearingDeg: 0, pose: "sit" as const, gesture: "none" as const, tempTrackId: 3 };
    expect(setPerson(e, base).ok).toBe(true);
    expect(setPerson(e, { ...base, image: "..." } as never)).toMatchObject({ ok: false, code: "privacy" });
  });

  it("参数交叉校验", () => {
    const e = make();
    expect(setRules(e, { urgent: { hrHigh: 100, hrLow: 40, spo2Low: 90 } }).ok).toBe(false);
    expect(setRules(e, { ackTimeoutS: 20 }).ok).toBe(true);
  });
});

describe("审查回归(第 1 轮)", () => {
  it("外部手环断流约 12s 报离线", () => {
    const e = make();
    ingestSample(e, { deviceId: "A01", hr: 72, spo2: 98, battery: 80, link: "online", wearing: true });
    run(e, 13);
    expect(e.s.monitors.A01.deviceIssue).toBe("offline");
    expect(alerts(e)).toHaveLength(0);
  });

  it("挂起中的取物被取走后不会重复去拿", () => {
    const e = make();
    handleVoice(e, "帮我拿遥控器");
    until(e, () => phase(e, "fetch") === "confirm");
    handleVoice(e, "是");
    until(e, () => phase(e, "fetch") === "nav_p2");
    handleVoice(e, "呼叫帮助");
    e.schedule();
    expect(handleVoice(e, "拿到了").ok).toBe(true);
    expect(e.openTasks("fetch")).toHaveLength(0);
  });

  it("夹着物品时取消: 放回托盘并收臂", () => {
    const e = make();
    handleVoice(e, "帮我拿遥控器");
    until(e, () => phase(e, "fetch") === "confirm");
    handleVoice(e, "是");
    until(e, () => phase(e, "fetch") === "place_tray");
    handleVoice(e, "取消");
    run(e, 12);
    expect(e.s.robot).toMatchObject({ holding: null, tray: "remote", arm: "safe" });
  });

  it("真实手环数据下的告警在取物途中抢占", () => {
    const e = make();
    handleVoice(e, "帮我拿遥控器");
    setBand(e, "urgent", "A01");
    until(e, () => alerts(e).length > 0, 20);
    e.schedule();
    expect(e.activeTask()!.kind).toBe("emergency");
    expect(events(e, "base_stopped")[0].latencyMs).toBeLessThanOrEqual(1000);
  });
});

describe("审查回归(第 2 轮)", () => {
  it("托盘上有别的物品时拒绝再取", () => {
    const e = make();
    e.s.robot.tray = "remote";
    expect(handleVoice(e, "帮我拿水杯")).toMatchObject({ ok: false, code: "conflict" });
    expect(handleVoice(e, "帮我拿遥控器").ok).toBe(true);
  });

  it("拿药属于范围外(不自动发药)", () => {
    expect(handleVoice(make(), "帮我拿药")).toMatchObject({ ok: false, code: "unsupported" });
  });

  it("外部执行器: 导航必须带实测位姿; 识别位姿抓不到则不抓", () => {
    const e = make();
    setNavMode(e, "external");
    handleVoice(e, "帮我拿遥控器");
    e.schedule();
    const p1 = waypoint("P1").pose as [number, number, number];
    expect(actionResult(e, e.s.robot.action!.id, { success: true })).toMatchObject({ ok: false, code: "invalid" });
    actionResult(e, e.s.robot.action!.id, { success: true, pose: p1 });
    expect(phase(e, "fetch")).toBe("detect");
    // 遥控器被横放: 长轴偏角过大 -> 视为识别后不可抓
    for (let i = 0; i < 2; i++) actionResult(e, e.s.robot.action!.id, { success: true, itemPose: [2.2, 2.69, 0.63, 0] });
    expect(task(e, "fetch")).toBeUndefined();
    expect(events(e, "action_started").filter((a) => a.kind === "grasp")).toHaveLength(0);
  });

  it("每次重置使用不同随机种子(批跑不是同一条轨迹的复制)", () => {
    expect(initialState(1, "manual", 0).rng).not.toBe(initialState(2, "manual", 0).rng);
  });
});

describe("审查回归(第 3 轮)", () => {
  it("机器人自己的任何播报被麦克风收回都不改变状态", () => {
    const e = make();
    const heard = () => {
      const last = said(e).at(-1)!;
      const before = JSON.stringify({ tasks: e.s.tasks, alerts: e.s.alerts });
      const r = handleVoice(e, last);
      expect([last, JSON.stringify({ tasks: e.s.tasks, alerts: e.s.alerts }) === before, r.ok]).toEqual([last, true, false]);
    };
    handleVoice(e, "帮我拿遥控器");
    heard();
    until(e, () => phase(e, "fetch") === "confirm");
    heard(); // "我看到一个黑色遥控器, 是这个吗?"
    handleVoice(e, "是");
    until(e, () => phase(e, "fetch") === "handover");
    heard();
    handleVoice(e, "拿到了");
    setBand(e, "mild", "A01");
    run(e, 7);
    heard(); // 健康询问
    run(e, 10);
    heard(); // "我已经通知家属和护理端。"
    ackAlert(e, alerts(e)[0].id, "caregiver");
    setBand(e, "normal", "A01");
    run(e, 10);
    triggerMed(e, "A02");
    until(e, () => phase(e, "med_remind") === "waiting");
    heard(); // 服药提醒
  });

  it("健康告警时“嗯/好的/知道了”不算确认, 超时照常升级", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 7);
    for (const text of ["嗯", "好的", "知道了"]) expect(handleVoice(e, text)).toMatchObject({ ok: false, code: "ambiguous" });
    run(e, 15);
    expect(alerts(e)[0]).toMatchObject({ state: "pending_confirm", helpPhase: "countdown" });
    run(e, 10);
    expect(alerts(e)[0].state).toBe("escalated");
  });

  it("“再说一遍”复述上一句; 超时过半追问一次且不改变升级时间", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 7);
    const question = said(e).at(-1)!;
    expect(handleVoice(e, "没听清, 再说一遍")).toMatchObject({ ok: true, message: question });
    const a = alerts(e)[0];
    run(e, 9);
    expect(said(e).filter((t) => t.includes("能听见吗"))).toHaveLength(1);
    expect(alerts(e)[0].state).toBe("pending_confirm");
    run(e, 17);
    expect(alerts(e)[0].escalatedAt! - a.promptedAt).toBeLessThanOrEqual(15_000 + 10_000 + 500);
  });

  it.each([["对, 拿吧", "yes"], ["就是它", "yes"], ["不拿了", "cancel"]])("确认阶段口语“%s” → %s", (text, intent) => expect(parseIntent(text).intent).toBe(intent));
});

describe("紧急联系先问老人 (docs/项目计划.md §4)", () => {
  const calls = (e: Engine) => Object.values(e.s.emergencyCalls);
  const raise = (e: Engine, elder = "A01") => {
    setBand(e, "mild", elder);
    run(e, 7);
    return alerts(e).find((a) => a.elderId === elder)!;
  };
  // 回声防线: 这些意图若由机器人自己的播报触发, 后果是误拨 120 / 误取消拨号 / 误确认 / 误取消任务 / 急停
  const CRITICAL = new Set(["need_help", "decline_help", "health_ok", "unwell", "call_help", "cancel", "estop"]);
  const BROADER = new Set([...CRITICAL, "med_ack", "med_refuse", "taken", "start_patrol"]);
  // 取物流程里基线自带"我先不拿了"等含"不拿了"的播报(有自己的回声过滤), 取物场景不检查 cancel
  const NO_CANCEL = new Set([...CRITICAL].filter((i) => i !== "cancel"));
  const assertSaysSafe = (e: Engine, set: Set<string> = CRITICAL) => {
    for (const text of said(e)) expect(set.has(parseIntent(text).intent), `播报会被解析成关键指令: "${text}" → ${parseIntent(text).intent}`).toBe(false);
  };

  it("E1 回答'需要' → 1 s 内通知家属 + 呼叫(含 120)", () => {
    const e = make();
    const a = raise(e);
    const t0 = e.now;
    expect(handleVoice(e, "需要")).toMatchObject({ ok: true });
    expect(alerts(e)[0].state).toBe("escalated");
    expect(e.now - t0).toBeLessThanOrEqual(1000);
    const c = calls(e);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ trigger: "accepted", channels: ["family", "120"], status: "triggered", alertId: a.id, elderId: "A01" });
    expect(emergencyNotes(e)).toHaveLength(1);
    expect(emergencyNotes(e)[0].fields).toMatchObject({ emergencyCallId: c[0].id, callTrigger: "accepted" });
    assertSaysSafe(e);
  });

  it("E2 回答'不需要' → 不联系、不拨 120、机器人继续任务; 2 分钟后仍异常再问(最多 2 次), 再问不回应也不联系", () => {
    const e = make();
    taskCommand(e, { action: "start_fetch", item: "remote" });
    run(e, 2);
    raise(e);
    expect(task(e, "emergency")).toBeDefined();
    expect(handleVoice(e, "不需要")).toMatchObject({ ok: true, state: "declined" });
    expect(alerts(e)[0]).toMatchObject({ state: "declined", declines: 1, reasks: 0 });
    expect(until(e, () => !task(e, "emergency"), 5)).toBe(true);
    expect(e.activeTask()?.kind).toBe("fetch");
    run(e, 100);
    expect(emergencyNotes(e)).toHaveLength(0);
    expect(calls(e)).toHaveLength(0);
    expect(alerts(e)[0].state).toBe("declined");
    run(e, 21);
    expect(alerts(e)[0]).toMatchObject({ state: "pending_confirm", reasks: 1, declines: 1 }); // 软再问
    run(e, 16);
    expect(alerts(e)[0]).toMatchObject({ state: "declined", reasks: 1 });
    run(e, 121);
    expect(alerts(e)[0]).toMatchObject({ state: "pending_confirm", reasks: 2 });
    run(e, 16);
    expect(alerts(e)[0].state).toBe("declined");
    run(e, 600);
    expect(alerts(e)[0]).toMatchObject({ state: "declined", reasks: 2 });
    expect(emergencyNotes(e)).toHaveLength(0);
    expect(calls(e)).toHaveLength(0);
    assertSaysSafe(e, NO_CANCEL);
  });

  it("E3 沉默: 15 s 询问 + 10 s 倒计时 → 通知家属 + 拨打 120; 倒计时中说'不需要'可取消", () => {
    const e = make();
    const a = raise(e);
    expect(until(e, () => alerts(e)[0].helpPhase === "countdown", 20)).toBe(true);
    expect(alerts(e)[0]).toMatchObject({ state: "pending_confirm", helpPhase: "countdown" });
    expect(alerts(e)[0].promptedAt === a.promptedAt).toBe(true);
    expect(calls(e)).toHaveLength(0);
    expect(until(e, () => alerts(e)[0]?.state === "escalated", 15)).toBe(true);
    const gap = alerts(e)[0].escalatedAt! - a.promptedAt;
    expect(gap).toBeGreaterThanOrEqual(25_000);
    expect(gap).toBeLessThan(26_000);
    expect(calls(e)).toHaveLength(1);
    expect(calls(e)[0]).toMatchObject({ trigger: "silent", channels: ["family", "120"], status: "triggered" });
    expect(emergencyNotes(e)).toHaveLength(1);
    expect(emergencyNotes(e)[0].fields).toMatchObject({ callTrigger: "silent" });
    assertSaysSafe(e);

    const f = make();
    raise(f);
    until(f, () => alerts(f)[0].helpPhase === "countdown", 20);
    expect(handleVoice(f, "不用了")).toMatchObject({ ok: true, state: "declined", cancelledCountdown: true });
    run(f, 30);
    expect(alerts(f)[0].state).toBe("declined");
    expect(calls(f)).toHaveLength(0);
    expect(emergencyNotes(f)).toHaveLength(0);
  });

  it("E4 回答'我没事' → confirmed 不升级; 确认后仍异常 60 s 只通知家属, 不拨 120", () => {
    const e = make();
    raise(e);
    expect(handleVoice(e, "我没事")).toMatchObject({ ok: true });
    expect(alerts(e)[0].state).toBe("confirmed");
    run(e, 70);
    expect(alerts(e)[0].state).toBe("escalated");
    expect(calls(e)).toHaveLength(0);
    expect(emergencyNotes(e)).toHaveLength(1);
  });

  it("E5 家属取消呼叫 / 标记已处理; 老人不能撤销沉默触发的拨号", () => {
    const e = make();
    raise(e);
    run(e, 30);
    const c = calls(e)[0];
    expect(c.status).toBe("triggered");
    expect(resolveEmergencyCall(e, c.id, "handled", "family")).toMatchObject({ ok: true, status: "handled", alertState: "handled" });
    expect(alerts(e)[0].state).toBe("handled");
    const f = make();
    raise(f);
    run(f, 30);
    expect(resolveEmergencyCall(f, calls(f)[0].id, "cancel", "caregiver")).toMatchObject({ ok: true, status: "cancelled" });
    expect(alerts(f)[0].state).toBe("escalated");
    expect(resolveEmergencyCall(f, calls(f)[0].id, "cancel", "caregiver")).toMatchObject({ ok: false, code: "conflict" });
    const g = make();
    raise(g);
    run(g, 30);
    expect(resolveEmergencyCall(g, calls(g)[0].id, "cancel", "voice")).toMatchObject({ ok: false, code: "invalid" });
    // 老人自己发起的呼叫可以自己撤销
    const h = make();
    handleVoice(h, "呼叫帮助");
    expect(resolveEmergencyCall(h, calls(h)[0].id, "cancel", "voice")).toMatchObject({ ok: true });
    assertSaysSafe(e);
    assertSaysSafe(f);
  });

  it("E6 两位老人同时告警: 语音无法区分时不代为回答; 屏幕/页面按编号分别处理", () => {
    const e = make();
    setBand(e, "mild", "A01");
    setBand(e, "urgent", "A02");
    run(e, 8);
    expect(alerts(e)).toHaveLength(2);
    expect(handleVoice(e, "需要")).toMatchObject({ ok: false, code: "ambiguous" });
    expect(handleVoice(e, "不需要")).toMatchObject({ ok: false, code: "ambiguous" });
    expect(calls(e)).toHaveLength(0);
    const a1 = alerts(e).find((a) => a.elderId === "A01")!;
    const a2 = alerts(e).find((a) => a.elderId === "A02")!;
    expect(respondHealth(e, a1.id, "decline_help", "screen")).toMatchObject({ ok: true, state: "declined" });
    expect(respondHealth(e, a2.id, "need_help", "page")).toMatchObject({ ok: true, state: "escalated" });
    expect(alerts(e).find((a) => a.id === a1.id)!.state).toBe("declined");
    expect(calls(e)).toHaveLength(1);
    expect(calls(e)[0]).toMatchObject({ elderId: "A02", trigger: "accepted" });
  });

  it("E7 正常数据 24 h 模拟: 0 告警 0 呼叫 0 紧急通知", () => {
    const e = make();
    run(e, 86_400);
    expect(alerts(e)).toHaveLength(0);
    expect(calls(e)).toHaveLength(0);
    expect(emergencyNotes(e).filter((n) => n.kind.startsWith("alert_"))).toHaveLength(0);
  });

  it("E8 call120OnSilence=false: 沉默只通知家属不拨 120; 屏幕按钮与语音同等效力", () => {
    const e = make();
    setRules(e, { call120OnSilence: false });
    raise(e);
    run(e, 16);
    expect(alerts(e)[0].state).toBe("escalated");
    expect(calls(e)).toHaveLength(0);
    expect(emergencyNotes(e)).toHaveLength(1);
    const f = make();
    const b = raise(f);
    expect(respondHealth(f, b.id, "need_help", "screen")).toMatchObject({ ok: true });
    expect(calls(f)[0]).toMatchObject({ trigger: "accepted", channels: ["family", "120"] });
  });

  it("E9 '不舒服' 立即通知家属但不拨 120; 老人主动说'帮我打 120'且无告警时记 120 呼叫", () => {
    const e = make();
    raise(e);
    expect(handleVoice(e, "有点难受")).toMatchObject({ ok: true });
    expect(alerts(e)[0].state).toBe("escalated");
    expect(calls(e)).toHaveLength(0);
    const f = make();
    expect(handleVoice(f, "帮我打 120")).toMatchObject({ ok: true });
    expect(calls(f)[0]).toMatchObject({ trigger: "accepted", channels: ["family", "120"] });
    expect(handleVoice(f, "取消呼叫帮助")).toMatchObject({ ok: true });
    expect(calls(f)[0].status).toBe("cancelled");
  });

  it("所有播报都不会被解析成关键指令(回声防线)", () => {
    const e = make();
    raise(e, "A01");
    setBand(e, "urgent", "A02");
    run(e, 8);
    respondHealth(e, alerts(e)[0].id, "need_help", "screen");
    respondHealth(e, alerts(e).find((a) => a.elderId === "A02")!.id, "decline_help", "screen");
    run(e, 300);
    resolveEmergencyCall(e, calls(e)[0].id, "cancel", "family");
    handleVoice(e, "呼叫帮助");
    handleVoice(e, "取消呼叫帮助");
    expect(said(e).length).toBeGreaterThan(5);
    assertSaysSafe(e, BROADER);
  });
});

describe("语音意图与运动学", () => {
  it.each([
    ["不是", "no"], ["不对", "no"], ["是", "yes"], ["好的", "yes"], ["知道了", "yes"], ["我不好", "unwell"], ["不太好", "unwell"], ["还好", "health_ok"], ["我没事", "health_ok"],
    ["我吃了", "med_ack"], ["我没吃", "med_not_yet"], ["不想吃", "med_refuse"], ["不要拿遥控器", "cancel"], ["帮我拿一下遥控器。", "fetch"], ["拿到了", "taken"], ["今天天气怎么样", "unknown"],
    ["不是很好", "unwell"], ["不太舒服", "unwell"], ["没有不舒服", "health_ok"], ["我不难受", "health_ok"], ["没事就是有点胸痛", "unwell"], ["取消呼叫帮助", "cancel"],
    ["需要", "need_help"], ["需要帮助", "need_help"], ["帮我打 120", "need_help"], ["拨打120", "need_help"], ["联系子女", "need_help"], ["叫救护车", "need_help"],
    ["不需要", "decline_help"], ["不用了", "decline_help"], ["别打 120", "decline_help"], ["我自己来", "decline_help"], ["不用麻烦", "decline_help"],
    // 机器人自己的询问 / 倒计时话术不能命中任何关键意图
    ["A01 您好, 您的心率有点快。要不要我帮您给家里人打电话, 或者打急救电话?", "unknown"],
    ["我没有听到您的回答。10 秒后, 我将为您呼叫家里人并拨打急救电话。您能听见吗?", "unknown"],
  ])("“%s” → %s", (text, intent) => expect(parseIntent(text).intent).toBe(intent));

  it("TS 与 Python 的 IK 结果一致", () => {
    const pose = waypoint("P1").pose;
    for (const [id, p] of Object.entries(presets.items)) {
      const it = ITEMS.find((i) => i.id === id)!;
      const m = itemMotion(it, pose)!;
      expect(m.pitchDeg).toBe(p.approach_pitch_deg);
      solvePlace(it, m, pose)!.grasp.forEach((v, i) => expect(v).toBeCloseTo(p.place[i], 3));
      m.grasp.forEach((v, i) => expect(v).toBeCloseTo(p.grasp[i], 3));
    }
  });

  it("文档原尺寸不可达, 采用方案可达", () => {
    expect(presets.doc_nominal_feasible).toBe(false);
    expect(graspable(ITEMS[0], waypoint("P1").pose).ok).toBe(true);
    expect(graspable({ ...ITEMS[0], yaw_deg: 0 }, waypoint("P1").pose).ok).toBe(false);
  });
});

describe("外部执行器取物全链路(精确动作结果)", () => {
  it("外部执行器: 导航失败重试 → 识别 → 确认 → 抓取 → 放托盘 → 送达 → 回充电位", () => {
    const e = make();
    expect(setNavMode(e, "external").ok).toBe(true);
    expect(handleVoice(e, "帮我拿遥控器")).toMatchObject({ ok: true, intent: "fetch" });
    e.schedule();
    const cur = () => e.s.robot.action!;
    expect(cur()).toMatchObject({ kind: "navigate", waypointId: "P1" });
    // 外部导航失败 1 次: 任务重试计数 +1, 重新发起导航
    expect(actionResult(e, cur().id, { success: false, message: "外部执行器暂不可用" })).toMatchObject({ ok: true });
    expect(cur()).toMatchObject({ kind: "navigate", waypointId: "P1" });
    expect(task(e, "fetch")!.data.navRetry).toBe(1);
    expect(task(e, "fetch")!.retryCount).toBe(1);
    // 导航成功必须带实测位姿
    expect(actionResult(e, cur().id, { success: true })).toMatchObject({ ok: false, code: "invalid" });
    expect(actionResult(e, cur().id, { success: true, pose: waypoint("P1").pose as [number, number, number] })).toMatchObject({ ok: true });
    expect(phase(e, "fetch")).toBe("detect");
    expect(cur().kind).toBe("detect");
    actionResult(e, cur().id, { success: true });
    expect(phase(e, "fetch")).toBe("confirm");
    expect(handleVoice(e, "是").ok).toBe(true);
    expect(phase(e, "fetch")).toBe("grasp");
    actionResult(e, cur().id, { success: true });
    expect(e.s.robot.holding).toBe("remote");
    expect(phase(e, "fetch")).toBe("place_tray");
    actionResult(e, cur().id, { success: true });
    expect(e.s.robot).toMatchObject({ holding: null, tray: "remote" });
    expect(phase(e, "fetch")).toBe("stow");
    expect(cur().kind).toBe("safe_pose");
    actionResult(e, cur().id, { success: true });
    expect(e.s.robot.arm).toBe("safe");
    expect(phase(e, "fetch")).toBe("nav_p2");
    expect(cur()).toMatchObject({ kind: "navigate", waypointId: "P2" });
    actionResult(e, cur().id, { success: true, pose: waypoint("P2").pose as [number, number, number] });
    expect(phase(e, "fetch")).toBe("handover");
    expect(said(e)).toContain("遥控器已经放在托盘上了。");
    expect(handleVoice(e, "拿到了").ok).toBe(true);
    expect(finished(e, "fetch")!.result).toBe("delivered");
    expect(e.openTasks("return_home")).toHaveLength(1);
    e.schedule();
    expect(cur()).toMatchObject({ kind: "navigate", waypointId: "P0" });
    actionResult(e, cur().id, { success: true, pose: waypoint("P0").pose as [number, number, number] });
    expect(e.openTasks()).toHaveLength(0);
    expect(e.s.robot).toMatchObject({ x: waypoint("P0").pose[0], y: waypoint("P0").pose[1], yaw: waypoint("P0").pose[2], tray: null, holding: null, arm: "safe" });
  });

  it("外部执行器超时: 抓取 60 s 无结果按失败处理, 自动重试 1 次后兜底", () => {
    const e = make();
    setNavMode(e, "external");
    handleVoice(e, "帮我拿遥控器");
    e.schedule();
    const cur = () => e.s.robot.action!;
    actionResult(e, cur().id, { success: true, pose: waypoint("P1").pose as [number, number, number] });
    actionResult(e, cur().id, { success: true }); // 识别成功 → confirm
    expect(phase(e, "fetch")).toBe("confirm");
    handleVoice(e, "是");
    expect(phase(e, "fetch")).toBe("grasp");
    expect(cur().timeoutS).toBe(60);
    run(e, 60);
    expect(phase(e, "fetch")).toBe("grasp");
    expect(task(e, "fetch")!.data.graspRetry).toBe(1);
    run(e, 60);
    expect(finished(e, "fetch")!.status).toBe("failed");
    expect(e.openTasks("fetch")).toHaveLength(0);
    expect(events(e, "action_finished").filter((a) => a.kind === "grasp").every((a) => a.success === false)).toBe(true);
  });
});

describe("服药提醒延迟通知 med_delayed", () => {
  it("任务 600 s 未送达只通知一次; 解除急停后正常送达并确认", () => {
    const e = make();
    setEstop(e, true);
    expect(triggerMed(e, "A02").ok).toBe(true);
    const t = task(e, "med_remind")!;
    run(e, 599);
    expect(notes(e).filter((n) => n.kind === "med_delayed")).toHaveLength(0);
    run(e, 2);
    expect(t.data.delayNotified).toBe(true);
    const delayed = notes(e).filter((n) => n.kind === "med_delayed");
    expect(delayed).toHaveLength(1);
    expect(delayed[0]).toMatchObject({ kind: "med_delayed", level: "warning", audience: "caregiver", elderId: "A02", relatedId: t.id });
    expect(delayed[0].title).toContain("A02");
    run(e, 60);
    expect(notes(e).filter((n) => n.kind === "med_delayed")).toHaveLength(1);
    expect(e.openTasks("med_remind")).toHaveLength(1);
    setEstop(e, false);
    expect(until(e, () => phase(e, "med_remind") === "waiting", 100)).toBe(true);
    expect(handleVoice(e, "我吃了").ok).toBe(true);
    expect(medState(e)).toBe("confirmed");
    expect(e.openTasks("med_remind")).toHaveLength(0);
  });
});

const callsOfEmergency = (e: Engine) => Object.values(e.s.emergencyCalls);

describe("时钟跳变 clock_jump", () => {
  it("跳变 1 h 后待确认告警立即进入倒计时并按新时间升级", () => {
    const e = make();
    setBand(e, "mild", "A01");
    run(e, 7);
    expect(alerts(e)[0]).toMatchObject({ state: "pending_confirm", helpPhase: "ask" });
    // 模拟 store.ts 长时间停机后的追帧: 记录事件并把时钟直接拨到新时间
    e.event("clock_jump", { skippedS: 3600 });
    e.s.clock.now += 3_600_000;
    e.step();
    expect(events(e, "clock_jump")).toHaveLength(1);
    expect(alerts(e)[0].helpPhase).toBe("countdown");
    run(e, 11);
    expect(alerts(e)[0].state).toBe("escalated");
    expect(callsOfEmergency(e)).toHaveLength(1);
    expect(callsOfEmergency(e)[0]).toMatchObject({ trigger: "silent", channels: ["family", "120"] });
  });

  it("跳变跳过服药窗口(超过 5 min)不补发; 落在窗口内仍触发一次", () => {
    const missed = make();
    missed.s.clock.now = Date.parse("2027-01-06T07:00:00+08:00");
    missed.s.firedSchedules = [];
    for (const b of Object.values(missed.s.bracelets)) b.lastSampleAt = 0;
    missed.event("clock_jump", { skippedS: 7200 });
    missed.s.clock.now = Date.parse("2027-01-06T09:00:00+08:00");
    run(missed, 10);
    expect(missed.openTasks("med_remind")).toHaveLength(0);

    const hit = make();
    hit.s.clock.now = Date.parse("2027-01-06T08:02:00+08:00");
    for (const b of Object.values(hit.s.bracelets)) b.lastSampleAt = 0;
    run(hit, 1);
    expect(hit.openTasks("med_remind")).toHaveLength(1);
    expect(task(hit, "med_remind")!.data.elderId).toBe("A02");
    expect(hit.s.firedSchedules).toContain("2027-01-06:med-a02-0800");
  });
});

describe("参数校验 setRules / resetRules", () => {
  it("非法组合被拒绝且不修改现有规则; 合法补丁合并生效; resetRules 恢复默认", () => {
    const e = make();
    expect(setRules(e, { urgent: { hrHigh: 100, hrLow: 40, spo2Low: 90 } })).toMatchObject({ ok: false, code: "invalid" });
    expect(setRules(e, { urgent: { hrHigh: 130, hrLow: 50, spo2Low: 90 } })).toMatchObject({ ok: false, code: "invalid" });
    expect(setRules(e, { urgent: { hrHigh: 130, hrLow: 40, spo2Low: 93 } })).toMatchObject({ ok: false, code: "invalid" });
    expect(setRules(e, { mild: { hrHigh: 50, hrLow: 50, spo2Low: 93 } })).toMatchObject({ ok: false, code: "invalid" });
    expect(setRules(e, { medAckTimeoutS: 15 })).toMatchObject({ ok: false, code: "invalid" });
    expect(e.s.rules.ackTimeoutS).toBe(15);
    expect(e.s.rules.mild).toEqual(DEFAULT_RULES.mild);
    expect(events(e, "rules_changed")).toHaveLength(0);

    expect(setRules(e, { ackTimeoutS: 20, mild: { hrHigh: 120, hrLow: 45, spo2Low: 92 } }).ok).toBe(true);
    expect(e.s.rules).toMatchObject({ ackTimeoutS: 20, mild: { hrHigh: 120, hrLow: 45, spo2Low: 92 }, urgent: { hrHigh: 130, hrLow: 40, spo2Low: 90 } });
    expect(events(e, "rules_changed")).toHaveLength(1);

    expect(resetRules(e).ok).toBe(true);
    expect(e.s.rules).toEqual(DEFAULT_RULES);
  });

  it("规则修改影响判定: 单样本 + 3 s 确认超时 + 沉默不拨 120", () => {
    const e = make();
    expect(setRules(e, { consecutiveSamples: 1, minDurationS: 0, ackTimeoutS: 3, call120OnSilence: false }).ok).toBe(true);
    setBand(e, "mild", "A01");
    run(e, 1);
    expect(alerts(e)).toHaveLength(1);
    const a = alerts(e)[0];
    expect(a.state).toBe("pending_confirm");
    run(e, 3);
    expect(alerts(e)[0].state).toBe("escalated");
    expect(alerts(e)[0].escalatedAt! - a.promptedAt).toBeLessThanOrEqual(3500);
    expect(emergencyNotes(e)).toHaveLength(1);
    expect(callsOfEmergency(e)).toHaveLength(0);
  });
});

describe("急停恢复", () => {
  it("抓取中急停: 动作取消、任务挂起、新任务排队; 解除后先收臂再按优先级恢复", () => {
    const e = make();
    handleVoice(e, "帮我拿遥控器");
    until(e, () => phase(e, "fetch") === "confirm");
    handleVoice(e, "是");
    expect(e.s.robot.action?.kind).toBe("grasp");
    setEstop(e, true);
    expect(e.s.robot.action).toBeNull();
    expect(e.s.robot.arm).toBe("extended");
    expect(task(e, "fetch")!.status).toBe("suspended");
    const pos = [e.s.robot.x, e.s.robot.y, e.s.robot.yaw];
    triggerMed(e, "A02");
    run(e, 10);
    expect([e.s.robot.x, e.s.robot.y, e.s.robot.yaw]).toEqual(pos);
    expect(e.s.robot.action).toBeNull();
    expect(task(e, "med_remind")!.status).toBe("queued");
    // 急停中监测与告警仍运行
    setBand(e, "mild", "A01");
    run(e, 7);
    expect(alerts(e)).toHaveLength(1);
    expect(e.openTasks("emergency")).toHaveLength(1);
    setBand(e, "normal", "A01");
    setEstop(e, false);
    // 机械臂不在安全位: 解除后先收臂
    expect(e.s.robot.action?.kind).toBe("safe_pose");
    const order: string[] = [];
    let polls = 0;
    expect(
      until(e, () => {
        const k = e.activeTask()?.kind;
        if (k && order.at(-1) !== k) order.push(k);
        // 第 0 次轮询发生在 step() 之前: 先让调度器把 emergency 任务激活并观察到, 再模拟护理端确认告警,
        // 否则 emergency 在首次激活当帧即结束, 轮询只能看到随后的 med_remind
        if (polls++ > 0) for (const a of Object.values(e.s.alerts)) if (a.state !== "handled") ackAlert(e, a.id, "caregiver");
        const t = e.activeTask();
        if (t?.kind === "fetch" && t.phase === "confirm") confirmFetch(e, true);
        if (t?.kind === "med_remind" && t.phase === "waiting") ackMed(e, null, "taken", "screen");
        if (e.s.robot.tray === "remote") handleVoice(e, "拿到了");
        return e.openTasks().length === 0;
      }, 400),
    ).toBe(true);
    expect(order[0]).toBe("emergency");
    expect(order.filter((k) => k !== "emergency").slice(0, 2)).toEqual(["med_remind", "fetch"]);
    expect(finished(e, "fetch")!.result).toBe("delivered");
    expect(medState(e)).toBe("confirmed");
    expect(e.s.robot).toMatchObject({ tray: null, holding: null, arm: "safe" });
  });
});

describe("巡检取消时已完成圈数", () => {
  it("按已记录检查点统计 lapsCompleted: 第2圈末取消=2, 第2圈中=1, 未开始=0, 正常完成=请求圈数", () => {
    const e = make();
    taskCommand(e, { action: "start_patrol", laps: 3 });
    until(e, () => (task(e, "patrol")?.data.rows?.length ?? 0) >= 8, 600);
    expect(task(e, "patrol")!.data).toMatchObject({ lap: 3, index: 0 });
    e.cancelTask(task(e, "patrol")!, "测试取消: 第2圈末");
    expect(fx(e, "patrolReport").at(-1)!.report).toMatchObject({ status: "cancelled", lapsRequested: 3, lapsCompleted: 2, arrivals: 8, targets: 12 });
    expect(e.openTasks("patrol")).toHaveLength(0);

    const f = make();
    taskCommand(f, { action: "start_patrol", laps: 3 });
    until(f, () => (task(f, "patrol")?.data.rows?.length ?? 0) >= 5, 600);
    f.cancelTask(task(f, "patrol")!, "测试取消: 第2圈中");
    expect(fx(f, "patrolReport").at(-1)!.report).toMatchObject({ status: "cancelled", lapsCompleted: 1, arrivals: 5 });

    const g = make();
    taskCommand(g, { action: "start_patrol", laps: 3 });
    g.cancelTask(task(g, "patrol")!, "测试取消: 未开始");
    expect(fx(g, "patrolReport").at(-1)!.report).toMatchObject({ status: "cancelled", lapsCompleted: 0, arrivals: 0 });

    const h = make();
    taskCommand(h, { action: "start_patrol", laps: 2 });
    until(h, () => !task(h, "patrol"), 600);
    expect(fx(h, "patrolReport").at(-1)!.report).toMatchObject({ status: "done", lapsRequested: 2, lapsCompleted: 2, arrivals: 8 });
  });
});

describe("精确步进 advance(toMs, dt)", () => {
  it("默认步进保持 0.5 s 整步并丢弃不足一步的尾差(既有行为不变)", () => {
    const e = make();
    const t0 = e.now;
    e.advance(t0 + 1234);
    expect(e.now).toBe(t0 + 1000);
    expect(e.s.robot.battery).toBeCloseTo(90.025 + 1 * 0.05, 5);
  });

  it("显式 dt=500 也补足尾差: 700→500+200, 503→500+3", () => {
    const e = make();
    const t0 = e.now;
    e.advance(t0 + 700, 500);
    expect(e.now).toBe(t0 + 700);
    expect(e.s.robot.battery).toBeCloseTo(90.025 + 0.7 * 0.05, 5);
    const f = make();
    const f0 = f.now;
    f.advance(f0 + 503, 500);
    expect(f.now).toBe(f0 + 503);
    expect(f.s.robot.battery).toBeCloseTo(90.025 + 0.503 * 0.05, 5);
  });

  it("显式精确 dt: 时钟精确对齐 toMs, 末段不足一步补分数步", () => {
    const e = make();
    const t0 = e.now;
    e.advance(t0 + 950, 200); // 200×4 + 150
    expect(e.now).toBe(t0 + 950);
    expect(e.s.robot.battery).toBeCloseTo(90.025 + 0.95 * 0.05, 5);
    const f = make();
    const f0 = f.now;
    f.advance(f0 + 1337, 1337);
    expect(f.now).toBe(f0 + 1337);
    const g = make();
    const g0 = g.now;
    g.advance(g0 + 2000, 700); // 700 + 700 + 600
    expect(g.now).toBe(g0 + 2000);
    expect(g.s.robot.battery).toBeCloseTo(90.025 + 2 * 0.05, 5);
    const h = make();
    const h0 = h.now;
    h.advance(h0 + 50, 100); // 不足一个 dt: 单个 50 ms 分数步
    expect(h.now).toBe(h0 + 50);
    expect(h.s.robot.battery).toBeCloseTo(90.025 + 0.05 * 0.05, 5);
  });

  it("精确 dt 下计时器照常生效(手环采样与告警)", () => {
    const e = make();
    setBand(e, "mild", "A01");
    const t0 = e.now;
    e.advance(t0 + 7000, 100);
    expect(e.now).toBe(t0 + 7000);
    expect(alerts(e)).toHaveLength(1);
    expect(alerts(e)[0]).toMatchObject({ state: "pending_confirm", helpPhase: "ask" });
  });

  it("零/负/非有限 dt 与回退时间不推进也不死循环", () => {
    const e = make();
    const t0 = e.now;
    e.advance(t0, 100);
    e.advance(t0 - 1000, 100);
    e.advance(t0 + 1000, 0);
    e.advance(t0 + 1000, -5);
    e.advance(t0 + 1000, Number.NaN);
    expect(e.now).toBe(t0);
    e.advance(t0 + 1000, 100);
    expect(e.now).toBe(t0 + 1000);
  });
});

describe("紧急呼叫与告警落库快照一致(F13)", () => {
  const raise = (e: Engine, elder = "A01") => {
    setBand(e, "mild", elder);
    run(e, 7);
    return alerts(e).find((a) => a.elderId === elder)!;
  };
  // persist() 对每个告警取事务内最后一帧 alert 快照 upsert; 本组校验最后一帧携带最新的 emergencyCallId,
  // 且不额外产生 alertEvent 时间线记录
  const lastAlertSnapshotEc = (e: Engine, aid: string) =>
    fx(e, "alert").filter((f) => f.alert.id === aid).at(-1)?.alert.emergencyCallId ?? null;

  it("回答需要(need_help)升级后, 最后一帧告警快照带 emergencyCallId", () => {
    const e = make();
    const a = raise(e);
    respondHealth(e, a.id, "need_help", "voice");
    expect(a.emergencyCallId).toBeTruthy();
    expect(lastAlertSnapshotEc(e, a.id)).toBe(a.emergencyCallId);
  });

  it("沉默超时升级后, 最后一帧告警快照带 emergencyCallId", () => {
    const e = make();
    const a = raise(e);
    run(e, 60);
    expect(a.state).toBe("escalated");
    expect(a.emergencyCallId).toBeTruthy();
    expect(lastAlertSnapshotEc(e, a.id)).toBe(a.emergencyCallId);
  });

  it("呼叫帮助(raiseHelp)后, created 快照之后补发含 emergencyCallId 的快照", () => {
    const e = make();
    const r = handleVoice(e, "呼叫帮助");
    const aid = String((r as { alertId?: unknown }).alertId);
    const a = e.s.alerts[aid];
    expect(a.emergencyCallId).toBeTruthy();
    expect(lastAlertSnapshotEc(e, aid)).toBe(a.emergencyCallId);
  });

  it("已升级告警取消呼叫后再次回答需要(重拨), 落库快照更新为新 emergencyCallId", () => {
    const e = make();
    const a = raise(e);
    respondHealth(e, a.id, "need_help", "voice");
    const oldCall = a.emergencyCallId!;
    resolveEmergencyCall(e, oldCall, "cancel", "family");
    respondHealth(e, a.id, "need_help", "voice");
    expect(a.emergencyCallId).toBeTruthy();
    expect(a.emergencyCallId).not.toBe(oldCall);
    expect(lastAlertSnapshotEc(e, a.id)).toBe(a.emergencyCallId);
  });
});
