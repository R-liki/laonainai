// 文档 §9 回归清单(引擎级, 确定性时钟, 不需要数据库)。
import { describe, expect, it } from "vitest";
import presets from "../src/server/config/arm_presets.json";
import { confirmFetch } from "../src/server/core/tasks/fetch";
import { actionResult, handleVoice, ingestSample, initialState, respondHealth, setNavMode, setBand, setEstop, setFaults, setPerson, setRules, taskCommand, triggerMed } from "../src/server/core/commands";
import { resolveEmergencyCall } from "../src/server/core/emergency";
import { Engine } from "../src/server/core/engine";
import { ackAlert } from "../src/server/core/health";
import { graspable, itemMotion, solvePlace } from "../src/server/core/kinematics";
import { ITEMS, waypoint } from "../src/server/core/layout";
import { ackMed } from "../src/server/core/tasks/medication";
import { isEcho, parseIntent } from "../src/server/core/voice";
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
    assertSaysSafe(e); // 取物流程的播报已改写(不再有「我先不拿了」等说法), cancel 同样检查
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

  it.each([
    ["先不拿水杯了", "cancel"], ["把巡检停了", "cancel"], ["巡逻先停一停", "cancel"], ["别拿了", "cancel"], ["停止呼叫", "cancel"],
    ["不用了, 谢谢", "decline_help"], ["吃过药了", "med_ack"], ["我身体还行", "health_ok"], ["这个药我不要吃", "med_refuse"], ["不肯吃药", "med_refuse"],
    ["麻烦通知我家里人一声", "need_help"], ["我不行了", "call_help"], ["撑不住了", "call_help"],
    // 交叉审查 R1 发现的回归与边界(每条都对应一条真实说法)
    ["药不用吃了", "med_refuse"], ["不用吃药了", "med_refuse"], ["不用了你先停下", "cancel"], ["不用了取消吧", "cancel"], ["不用了, 谢谢", "decline_help"],
    ["不要联系家里人", "decline_help"], ["不想通知家里人", "decline_help"], ["先不通知家里人", "decline_help"], ["不联系子女", "decline_help"],
    ["空调停了", "unknown"], ["电梯停了", "unknown"], ["降压药停了两天了", "unknown"], ["我心脏停了", "unknown"], ["你先停了", "cancel"], ["把巡检停了", "cancel"],
    ["我吃过药了吗", "unknown"], ["吃过药没有", "unknown"], ["吃过药了", "med_ack"], ["今天天气还行", "unknown"], ["我身体还行", "health_ok"],
    ["不要吃凉的帮我拿热水", "fetch_unsupported"], ["等一下停下", "cancel"], ["等一下停一下", "cancel"], ["分别拿遥控器和水杯", "fetch"],
  ])("口语改写“%s” → %s(规则解析, 不依赖 LLM)", (text, intent) => expect(parseIntent(text).intent).toBe(intent));

  it("回声防线运行期闸门: 含指令词的文案不播报, 只记 say_blocked", () => {
    const e = make();
    e.say("好的, 我去拿遥控器。");
    e.say("我看到遥控器, 是这个吗?");
    e.say("好嘞, 这就去办遥控器这件事。");
    const says = e.fx.filter((f) => f.t === "event" && f.type === "say");
    const blocked = e.fx.filter((f) => f.t === "event" && f.type === "say_blocked");
    expect(says).toHaveLength(1);
    expect(((says[0] as unknown as { payload: { text: string } }).payload).text).toBe("好嘞, 这就去办遥控器这件事。");
    expect(((blocked[0] as unknown as { payload: { risky: string[] } }).payload).risky).toContain("拿遥控器");
    expect(((blocked[1] as unknown as { payload: { risky: string[] } }).payload).risky).toContain("是这个");
    expect(e.s.recentSays.map((x) => x.text)).toEqual(["好嘞, 这就去办遥控器这件事。"]); // 被拦截的不进回声窗口
  });

  it("回声窗口按播报字数加长: 长句播完之后仍算回声", () => {
    const said = { text: "我没有听到您的回答。10 秒后, 我将为您呼叫家里人并拨打急救电话。您能听见吗?", at: 1000 };
    expect(isEcho("我将为您呼叫家里人并拨打急救电话", [said], 1000 + 8300)).toBe(true); // 8.3 s: 老规则(8 s)已放行, 这句 34 字还没播完
    expect(isEcho("我将为您呼叫家里人并拨打急救电话", [said], 1000 + 20000)).toBe(false); // 上限 20 s
    expect(isEcho("呼叫家里人", [said], 1000 + 1000)).toBe(false); // 不足 6 字不拦(靠文案不含指令词)
  });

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

// 普通意图的口语补充(规则基线增强): LLM 关闭时也要认得出 tools/llm_paraphrases.json 里原先标"规则认不出 / 认错"的 10 句。
// 每条新说法都配了边界句; 标“已知误判 / 漏判”的是权衡后接受的行为 —— 改规则时不要悄悄变掉, 变了就同步 voice.ts 注释与数据集 note。
describe("普通意图口语补充(规则解析, 不依赖 LLM)", () => {
  it.each([
    // 复述: 再说一次 / 再讲一次 / 重复一遍 / 重复一下。“我再说一遍…”是老人在强调, 不算; “你跟我再说一遍”的“我”是介词宾语, 算
    ["能再说一次吗", "repeat"], ["麻烦重复一下刚才的话", "repeat"], ["再讲一次", "repeat"], ["你重复一遍", "repeat"], ["你跟我再说一遍", "repeat"], ["跟我说一遍", "repeat"],
    ["再说", "unknown"], ["重复", "unknown"], ["重复吃药了怎么办", "unknown"], ["我重复一遍", "unknown"],
    ["我再说一遍, 帮我拿遥控器", "fetch"], ["我再说一次, 我不要吃药", "med_refuse"],
    // 回位: 回到/回 + 起点 + 那/吧/去/待/等/歇; 回/回到 + 你/您 + 位置/位子/座位/地方/老地方/那儿/那里/那边
    ["你回到起点那里待命", "go_home"], ["回你的位置待着", "go_home"], ["回你原来的位置", "go_home"], ["回你自己的地方待着", "go_home"], ["回您那里去", "go_home"],
    // 裸“回到起点”与两处回位 / 回起点失败播报的片段不能命中(回声): speech_scan 审计与 fuzz 的 say_blocked 不变量也会拦
    ["回到起点", "unknown"], ["好嘞, 稍后我回到起点。", "unknown"], ["回起点这一步没成功, 请人工协助。", "unknown"], ["回到出发点待命", "unknown"],
    ["你回你的, 我走我的", "unknown"], ["我回你那儿", "unknown"], ["回到起点再出发", "unknown"],
    // 取走: 取走了 / 取出来了, 带“了”的完成体; 没有“了”的是请求, 仍走取物判断
    ["东西我已经从托盘上取走了", "taken"], ["东西我已经取出来了", "taken"], ["药我已经取出来了", "taken"],
    ["请取走托盘上的东西", "fetch_unsupported"], ["你把托盘上的东西取走", "fetch_unsupported"], ["你帮我取出来", "fetch_unsupported"],
    ["我还没取走", "med_not_yet"], ["药取出来了, 现在不吃", "med_refuse"],
    // 巡检: 检查一遍(后面不跟“了”); 走一圈看看(排除“我 + 3 字以内”)
    ["去把家里检查一遍", "start_patrol"], ["帮我检查一遍家里", "start_patrol"], ["在家里走一圈看看有没有什么情况", "start_patrol"], ["你走一圈看看", "start_patrol"],
    ["医生给我检查了一遍, 说没事", "health_ok"], ["我刚检查了一遍", "unknown"], ["检查一下家里", "unknown"],
    ["我走一圈就回来", "unknown"], ["我出去走一圈看看", "unknown"], ["走一圈", "unknown"],
    // 推迟吃药: 过一会儿(再吃); 句首“过一会儿”后面跟着拿/取/递/送/过来是交代机器人的事, 不算
    ["过一会儿再吃", "med_not_yet"], ["过一会儿", "med_not_yet"], ["过会儿再吃", "med_not_yet"], ["我过一会儿就吃", "med_not_yet"],
    ["过一会儿你把遥控器拿来", "fetch"], ["过一会儿你过来一下", "unknown"], ["一会儿再吃", "unknown"],
  ])("口语补充“%s” → %s", (text, intent) => expect(parseIntent(text).intent).toBe(intent));

  // 权衡后接受的行为(每条都有对应的不命中写法, 见 voice.ts 注释)
  it("已知误判 / 漏判(接受, 防止悄悄变化)", () => {
    // 误判: 否定回位仍算回位(与既有“别回去”一致); 老人讲别的带“了”的取走也当 taken(托盘空时只是 409); 句首“过一会儿”泛指“待会儿”
    expect(parseIntent("别回你的位置").intent).toBe("go_home");
    expect(parseIntent("快递已经被取走了").intent).toBe("taken");
    expect(parseIntent("过一会儿再说").intent).toBe("med_not_yet");
    // 漏判: “帮我走一圈看看”被第一人称排除误伤(“我”紧挨着); 留给 LLM / 提示
    expect(parseIntent("帮我走一圈看看").intent).toBe("unknown");
  });

  it("留给 LLM 的说法: 规则认不出或认错(tests/llm.test.ts 的样板句)", () => {
    expect(parseIntent("能不能把遥控器给我").intent).toBe("unknown");
    expect(parseIntent("帮我看看家里有没有什么情况").intent).toBe("unknown");
    expect(parseIntent("你回你自己待的地方去吧").intent).toBe("unknown");
    expect(parseIntent("刚才那句没听明白").intent).toBe("unknown");
    expect(parseIntent("东西我已经拿在手上了").intent).toBe("fetch_unsupported");
  });

  const start = (e: Engine) => expect(handleVoice(e, "帮我拿遥控器")).toMatchObject({ ok: true, intent: "fetch" });
  const deliver = (e: Engine) => {
    expect(until(e, () => phase(e, "fetch") === "confirm")).toBe(true);
    handleVoice(e, "是的");
    expect(until(e, () => phase(e, "fetch") === "handover")).toBe(true);
    expect(e.s.robot.tray).toBe("remote");
  };

  it.each([["再讲一次"], ["麻烦重复一下刚才的话"], ["能再说一次吗"]])("复述口语“%s”复述上一句", (text) => {
    const e = make();
    e.say("这句是上一句播报。");
    expect(handleVoice(e, text)).toMatchObject({ ok: true, intent: "repeat", message: "这句是上一句播报。" });
    expect(said(e).filter((t) => t === "这句是上一句播报。")).toHaveLength(2);
  });

  it.each([["东西我已经从托盘上取走了"], ["东西我已经取出来了"]])("取走口语“%s”结束递送并回位; 托盘空时 409", (text) => {
    const e = make();
    start(e);
    deliver(e);
    expect(handleVoice(e, text)).toMatchObject({ ok: true, intent: "taken" });
    expect(finished(e, "fetch")!.result).toBe("delivered");
    expect(e.openTasks("return_home")).toHaveLength(1);
    expect(e.s.robot.tray).toBeNull();
    expect(handleVoice(e, text)).toMatchObject({ ok: false, code: "conflict" });
  });

  it("巡检 / 回位口语建任务; 过去式与老人自己出去走不建任务", () => {
    const e = make();
    expect(handleVoice(e, "去把家里检查一遍")).toMatchObject({ ok: true, intent: "start_patrol" });
    expect(e.openTasks("patrol")).toHaveLength(1);
    expect(handleVoice(e, "在家里走一圈看看有没有什么情况")).toMatchObject({ ok: false, code: "conflict" }); // 已在巡检, 不重复建
    expect(handleVoice(e, "取消")).toMatchObject({ ok: true });
    expect(handleVoice(e, "你回到起点那里待命")).toMatchObject({ ok: true, intent: "go_home" });
    expect(e.openTasks("return_home")).toHaveLength(1);
    for (const text of ["我刚检查了一遍", "我出去走一圈看看", "回到起点"]) expect(handleVoice(e, text), text).toMatchObject({ ok: false, code: "unknown_intent" });
    expect(e.openTasks("patrol")).toHaveLength(0);
  });

  it("推迟吃药口语“过一会儿”: 有待确认提醒时等一等, 没有时 404; “过一会儿你帮我拿…”仍是取物", () => {
    const e = make();
    expect(triggerMed(e, "A02").ok).toBe(true);
    expect(until(e, () => phase(e, "med_remind") === "waiting")).toBe(true);
    expect(handleVoice(e, "过一会儿再吃")).toMatchObject({ ok: true, intent: "med_not_yet", message: "好嘞, 您慢慢来, 我等您。" });
    const f = make();
    expect(handleVoice(f, "过一会儿")).toMatchObject({ ok: false, code: "not_found" });
    expect(handleVoice(f, "过一会儿你把遥控器拿来")).toMatchObject({ ok: true, intent: "fetch" });
  });
});

describe("审查回归(第 10 轮 · 本机 VM 实测 F2–F5)", () => {
  const calls = (e: Engine) => Object.values(e.s.emergencyCalls);
  const raise = (e: Engine, elder = "A01") => {
    setBand(e, "mild", elder);
    run(e, 7);
    return alerts(e).find((a) => a.elderId === elder)!;
  };
  const alertEvents = (e: Engine, name: string) => fx(e, "alertEvent").filter((f) => f.event === name).map((f) => f.detail);

  it("F2 已升级的告警掉线后恢复仍异常: 只补一条提示, 不再询问、不重复呼叫 / 拨 120", () => {
    const e = make();
    const a = raise(e);
    run(e, 30); // 沉默: 15 s 询问 + 10 s 倒计时 → 升级 + 呼叫(silent)
    expect(alerts(e)[0].state).toBe("escalated");
    const first = calls(e)[0];
    expect(alerts(e)[0].emergencyCallId).toBe(first.id);
    setBand(e, "offline", "A01");
    run(e, 6);
    expect(alerts(e)[0]).toMatchObject({ signalLost: true, state: "escalated" });
    setBand(e, "mild", "A01");
    run(e, 8);
    expect(alerts(e)[0]).toMatchObject({ signalLost: false, state: "escalated", helpPhase: null });
    expect(alertEvents(e, "signal_restored_still_abnormal")).toHaveLength(1);
    expect(notes(e).some((n) => n.title.includes("手环恢复在线"))).toBe(true);
    run(e, 40); // 再过 15 s 询问 + 10 s 倒计时的时长: 不得回到询问, 不得出现第二条呼叫
    expect(alerts(e)[0]).toMatchObject({ state: "escalated", helpPhase: null });
    expect(calls(e)).toHaveLength(1);
    expect(emergencyNotes(e)).toHaveLength(1);
  });

  it("F2 老人答'需要'升级后掉线再恢复: 同样不重复呼叫", () => {
    const e = make();
    raise(e);
    expect(handleVoice(e, "需要")).toMatchObject({ ok: true });
    const first = calls(e)[0];
    setBand(e, "offline", "A01");
    run(e, 6);
    setBand(e, "mild", "A01");
    run(e, 40);
    expect(alerts(e)[0]).toMatchObject({ state: "escalated", emergencyCallId: first.id });
    expect(calls(e)).toHaveLength(1);
  });

  it("F2/F5 已升级后再答'需要': 有进行中的呼叫则不新建, 但记时间线 + 通知; 呼叫已结束则新建一条", () => {
    const e = make();
    raise(e);
    handleVoice(e, "需要");
    const before = notes(e).length;
    expect(respondHealth(e, alerts(e)[0].id, "need_help", "voice")).toMatchObject({ ok: true });
    expect(calls(e)).toHaveLength(1);
    expect(alerts(e)[0]).toMatchObject({ state: "escalated", elderResponded: true });
    expect(alertEvents(e, "elder_reiterated_need")).toHaveLength(1);
    expect(emergencyNotes(e).at(-1)!.title).toContain("老人再次表示需要帮助");
    expect(notes(e).length).toBe(before + 1);
    // 呼叫被家属停止后再答"需要": 新建一条(仍在同一条告警下, 时间线有记录)
    resolveEmergencyCall(e, calls(e)[0].id, "cancel", "family");
    expect(respondHealth(e, alerts(e)[0].id, "need_help", "voice")).toMatchObject({ ok: true });
    expect(calls(e)).toHaveLength(2);
    expect(calls(e)[1]).toMatchObject({ status: "triggered", trigger: "accepted" });
    expect(emergencyNotes(e).at(-1)!.title).toContain("老人再次要求联系家属并拨打 120"); // 与首次升级的通知不同 kind, 不被 60 s 去重吞掉
  });

  it("F5 确认后仍异常升级(只通知, 无呼叫)后老人说'需要': 新建呼叫并写通知与时间线", () => {
    const e = make();
    raise(e);
    handleVoice(e, "我没事");
    run(e, 70);
    expect(alerts(e)[0].state).toBe("escalated");
    expect(calls(e)).toHaveLength(0);
    expect(respondHealth(e, alerts(e)[0].id, "need_help", "voice")).toMatchObject({ ok: true });
    expect(calls(e)).toHaveLength(1);
    expect(alerts(e)[0].emergencyCallId).toBe(calls(e)[0].id);
    expect(emergencyNotes(e).at(-1)!.title).toContain("老人再次要求联系家属并拨打 120");
    expect(alertEvents(e, "elder_reiterated_need")).toHaveLength(1);
  });

  it("F5 家属 / 护理'标记已处理'时关联呼叫一起收尾(不留仍在拨号的记录), 事件只记一次", () => {
    const e = make();
    raise(e);
    run(e, 30);
    expect(calls(e)[0].status).toBe("triggered");
    expect(ackAlert(e, alerts(e)[0].id, "caregiver")).toMatchObject({ ok: true, state: "handled" });
    expect(calls(e)[0]).toMatchObject({ status: "handled", resolvedBy: "caregiver" });
    expect(alerts(e)[0].state).toBe("handled");
    expect(alertEvents(e, "handled_by_caregiver")).toHaveLength(1);
    // 呼叫已先被家属处理: 标记已处理照常, 不重复
    const f = make();
    raise(f);
    run(f, 30);
    resolveEmergencyCall(f, calls(f)[0].id, "handled", "family");
    expect(ackAlert(f, alerts(f)[0].id, "family")).toMatchObject({ ok: false, code: "conflict" });
  });

  it("F5 escalate 写回 emergencyCallId(快照 / 列表与呼叫记录一致)", () => {
    const e = make();
    raise(e);
    handleVoice(e, "需要");
    expect(alerts(e)[0].emergencyCallId).toBe(calls(e)[0].id);
    expect(alerts(e)[0].escalatedAt).not.toBeNull();
  });

  it("F3 到点时同一老人已有未完成的服药提醒: 排队并通知, 前一个结束后补发(超过 5 分钟窗口也发); 不再静默丢弃", () => {
    const e = make();
    setRules(e, { medAckTimeoutS: 480 }); // 第一条提醒 8 分钟内都不会自己结束: 排队会跨过"到点后 5 分钟内"的触发窗口
    e.s.clock.now = Date.parse("2027-01-06T07:59:50+08:00");
    for (const b of Object.values(e.s.bracelets)) b.lastSampleAt = 0;
    // 挡路的是另一剂药(R5: 以前这里不带 schedule_id 手动触发, 选中的恰好就是 08:00 这条本身 —— 同一剂已在提醒不排队, 见 R5 用例)
    e.s.schedules.push({ ...e.s.schedules.find((x) => x.id === "med-a02-0800")!, id: "med-a02-0700", time: "07:00" });
    expect(triggerMed(e, "A02", "med-a02-0700").ok).toBe(true);
    run(e, 15); // 跨过 08:00
    expect(e.openTasks("med_remind")).toHaveLength(1);
    const key = "2027-01-06:med-a02-0800";
    expect(e.s.firedSchedules).not.toContain(key);
    expect(e.s.deferredSchedules.map((d) => d.key)).toEqual([key]);
    expect(notes(e).map((n) => n.kind)).toContain("med_deferred");
    run(e, 330); // 08:05:35, 早已超过"到点后 5 分钟内"的窗口: 仍在排队, 不丢弃
    expect(e.openTasks("med_remind")).toHaveLength(1);
    expect(e.s.deferredSchedules.map((d) => d.key)).toEqual([key]);
    expect(ackMed(e, null, "taken", "caregiver").ok).toBe(true);
    run(e, 1);
    expect(e.openTasks("med_remind")).toHaveLength(1); // 补发的那一条
    expect(e.openTasks("med_remind")[0].data).toMatchObject({ scheduleId: "med-a02-0800", trigger: "schedule_deferred" });
    expect(["queued", "running"]).toContain(task(e, "med_remind")!.status);
    expect(e.s.firedSchedules).toContain(key);
    expect(e.s.deferredSchedules).toEqual([]);
    expect(notes(e).at(-1)!.kind).toBe("med_deferred_release");
  });

  it("F3 排队超过 60 分钟仍未发出: 放弃并通知; 计划被停用: 放弃并通知", () => {
    const e = make();
    e.s.clock.now = Date.parse("2027-01-06T07:59:50+08:00");
    for (const b of Object.values(e.s.bracelets)) b.lastSampleAt = 0;
    e.s.schedules.push({ ...e.s.schedules.find((x) => x.id === "med-a02-0800")!, id: "med-a02-0700", time: "07:00" }); // 另一剂药挡路(同上)
    triggerMed(e, "A02", "med-a02-0700");
    run(e, 15);
    e.s.deferredSchedules[0].since = e.now - 61 * 60_000;
    run(e, 2);
    expect(e.s.deferredSchedules).toEqual([]);
    expect(e.s.firedSchedules).toContain("2027-01-06:med-a02-0800"); // 放弃后记为已处理, 不会被再次排队
    expect(e.openTasks("med_remind")).toHaveLength(1);
    expect(notes(e).at(-1)!.kind).toBe("med_deferred_dropped");
    run(e, 3);
    expect(e.s.deferredSchedules).toEqual([]);
    const f = make();
    f.s.clock.now = Date.parse("2027-01-06T07:59:50+08:00");
    for (const b of Object.values(f.s.bracelets)) b.lastSampleAt = 0;
    f.s.schedules.push({ ...f.s.schedules.find((x) => x.id === "med-a02-0800")!, id: "med-a02-0700", time: "07:00" });
    triggerMed(f, "A02", "med-a02-0700");
    run(f, 15);
    expect(f.s.deferredSchedules).toHaveLength(1);
    f.s.schedules.find((s) => s.id === "med-a02-0800")!.enabled = false;
    run(f, 2);
    expect(f.s.deferredSchedules).toEqual([]);
    expect(notes(f).at(-1)!.kind).toBe("med_deferred_removed");
  });

  it("F4 途中说'我吃了'不算确认(提醒还没送到), 到老人身边提醒后再说才算; 护理端手动记录不受限", () => {
    const e = make();
    expect(triggerMed(e, "A02").ok).toBe(true);
    expect(phase(e, "med_remind")).toBe("queued"); // 还没出发: 提醒远未送到
    expect(handleVoice(e, "我吃了")).toMatchObject({ ok: false, code: "conflict" });
    expect(phase(e, "med_remind")).toBe("queued");
    expect(["queued", "running"]).toContain(task(e, "med_remind").status);
    expect(fx(e, "taskEvent").some((f) => f.event === "premature_med_ack")).toBe(true);
    expect(medState(e)).not.toBe("confirmed");
    expect(ackMed(e, null, "taken", "page")).toMatchObject({ ok: false, code: "conflict" });
    expect(ackMed(e, null, "taken", "caregiver").ok).toBe(true); // 护理端在控制台手动记"已吃": 任何时候都可以
    expect(medState(e)).toBe("confirmed");
    const f = make();
    triggerMed(f, "A02");
    until(f, () => phase(f, "med_remind") === "waiting");
    expect(handleVoice(f, "我吃了")).toMatchObject({ ok: true });
    expect(medState(f)).toBe("confirmed");
  });
});

describe("审查回归(R5 交叉审查 · 语音路径与呼叫帮助收尾)", () => {
  const calls = (e: Engine) => Object.values(e.s.emergencyCalls);
  const raise = (e: Engine, elder = "A01") => {
    setBand(e, "mild", elder);
    run(e, 7);
    return alerts(e).find((a) => a.elderId === elder)!;
  };
  const alertEvents = (e: Engine, name: string) => fx(e, "alertEvent").filter((f) => f.event === name).map((f) => f.detail);
  const types = (e: Engine) => alerts(e).map((a) => a.type).sort();

  it("R5 沉默升级后语音说'需要'(不带 120): 记在同一条告警下, 不另起呼叫帮助、不建第二条呼叫; 呼叫被停止后再说才新建", () => {
    const e = make();
    const a = raise(e);
    run(e, 30); // 沉默: 升级 + 呼叫(silent)
    const first = calls(e)[0];
    const saidCount = notes(e).length;
    expect(handleVoice(e, "需要")).toMatchObject({ ok: true, alertId: a.id, callId: first.id });
    expect(types(e)).toEqual(["vital_abnormal"]); // 修前: 多出一条 call_help
    expect(calls(e)).toHaveLength(1); // 修前: 2 条(第二条只通知家属)
    expect(alertEvents(e, "elder_reiterated_need")).toHaveLength(1);
    expect(notes(e).length).toBe(saidCount + 1);
    expect(emergencyNotes(e).at(-1)!.title).toContain("老人再次表示需要帮助");
    resolveEmergencyCall(e, first.id, "cancel", "family");
    expect(handleVoice(e, "需要")).toMatchObject({ ok: true, alertId: a.id });
    expect(calls(e)).toHaveLength(2);
    expect(calls(e)[1]).toMatchObject({ status: "triggered", trigger: "accepted", channels: ["family", "120"] });
    expect(types(e)).toEqual(["vital_abnormal"]);
  });

  it("R5 回答'需要'升级后再说'需要' / '不舒服': 都记在同一条告警下, 不另起呼叫帮助", () => {
    const e = make();
    raise(e);
    expect(handleVoice(e, "需要")).toMatchObject({ ok: true });
    expect(handleVoice(e, "需要")).toMatchObject({ ok: true, callId: calls(e)[0].id });
    expect(handleVoice(e, "不舒服")).toMatchObject({ ok: true });
    expect(types(e)).toEqual(["vital_abnormal"]);
    expect(calls(e)).toHaveLength(1);
    expect(emergencyNotes(e).at(-1)!.title).toContain("老人表示不舒服");
  });

  it("R5 已升级(答过'需要', 呼叫进行中)后再说'我没事': 记时间线 + 通知家属(修前只回'那就好', 家属不知道老人已改口)", () => {
    const e = make();
    raise(e);
    run(e, 30);
    expect(respondHealth(e, alerts(e)[0].id, "need_help", "screen")).toMatchObject({ ok: true });
    expect(alerts(e)[0]).toMatchObject({ state: "escalated", elderResponded: true });
    const before = notes(e).length;
    expect(handleVoice(e, "我没事")).toMatchObject({ ok: true, alertId: alerts(e)[0].id });
    expect(alertEvents(e, "elder_responded_after_escalation")).toHaveLength(1);
    expect(notes(e).slice(before).some((n) => n.kind === "alert_老人已回应")).toBe(true);
    expect(calls(e)[0].status).toBe("triggered"); // 沉默触发的拨号不因老人一句"我没事"而撤销
  });

  it("R5 家属在呼叫卡片点'我已处理': 呼叫帮助告警随之收尾(修前卡在 handled: 红灯不灭, 老人此后再也呼不出新的帮助)", () => {
    const e = make();
    expect(handleVoice(e, "呼叫帮助")).toMatchObject({ ok: true, message: "已通知家属/护理端" });
    expect(resolveEmergencyCall(e, calls(e)[0].id, "handled", "family")).toMatchObject({ ok: true });
    expect(handleVoice(e, "呼叫帮助")).toMatchObject({ ok: true, message: "已通知家属/护理端" }); // 手动时钟下还没 step: 也不能被已处理的那条挡住
    expect(calls(e)).toHaveLength(2);
    const f = make();
    handleVoice(f, "呼叫帮助");
    run(f, 0.5); // 灯色只在时间步里更新
    expect(f.s.robot.light).toBe("red");
    resolveEmergencyCall(f, calls(f)[0].id, "handled", "family");
    run(f, 1);
    expect(alerts(f)).toHaveLength(0);
    expect(f.s.robot.light).not.toBe("red");
    expect(fx(f, "alertEvent").filter((x) => x.event === "closed")).toHaveLength(1);
  });

  it("R5 护理'标记已处理'联动呼叫: 通知状态只写一次(修前 fx 里重复一条 notificationStatus = 多一次无谓的 UPDATE)", () => {
    const e = make();
    raise(e);
    run(e, 30);
    const n = fx(e, "notificationStatus").length;
    expect(ackAlert(e, alerts(e)[0].id, "caregiver")).toMatchObject({ ok: true });
    expect(fx(e, "notificationStatus").length).toBe(n + 1);
  });

  it("R5 手动触发排队中的计划成功后该计划不再排队; 到点时同一计划已在提醒也不排队 —— 同一剂药不会被提醒两次", () => {
    const e = make();
    setRules(e, { medAckTimeoutS: 480 }); // 第一条提醒 8 分钟内不会自己结束
    e.s.clock.now = Date.parse("2027-01-06T07:59:50+08:00");
    for (const b of Object.values(e.s.bracelets)) b.lastSampleAt = 0;
    triggerMed(e, "A02", "med-a02-0800"); // 07:59:50 手动触发 08:00 的计划
    run(e, 15); // 跨过 08:00: 同一计划到点
    expect(e.s.deferredSchedules).toEqual([]); // 修前: 排队
    expect(e.s.firedSchedules).toContain("2027-01-06:med-a02-0800");
    expect(notes(e).some((n) => n.kind === "med_deferred")).toBe(false);
    // 另一种: 另一剂药(08:05)在排队时, 手动把它触发成功(手动时钟下队列还没来得及补发)
    e.s.schedules.push({ ...e.s.schedules.find((x) => x.id === "med-a02-0800")!, id: "med-a02-0805", time: "08:05" });
    run(e, 305); // 跨过 08:05: 08:00 的提醒仍未结束 → 08:05 排队
    expect(e.s.deferredSchedules.map((d) => d.key)).toEqual([expect.stringContaining(":med-a02-0805")]);
    ackMed(e, null, "taken", "caregiver"); // 08:00 结束(手动时钟: 还没 step, 队列尚未补发)
    expect(triggerMed(e, "A02", "med-a02-0805").ok).toBe(true); // 手动触发成功
    expect(e.s.deferredSchedules).toEqual([]); // 修前: 仍在队列里
    run(e, 1);
    ackMed(e, null, "taken", "caregiver"); // 手动的那条结束
    run(e, 1);
    expect(e.openTasks("med_remind")).toHaveLength(0); // 修前: 补发第二条(同一剂药)
    expect(notes(e).some((n) => n.kind === "med_deferred_release")).toBe(false);
  });
});
