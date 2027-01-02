// 外部命令 -> 引擎。语音只用于执行指令, 不作身份认证。
import { DEFAULT_RULES, DEFAULT_SCHEDULES } from "./config";
import { resolveEmergencyCall } from "./emergency";
import type { Engine } from "./engine";
import { ackAlert, closeAlert, escalate, processSample, raiseHelp, respondHelp, sendAlertNotice } from "./health";
import { graspable } from "./kinematics";
import { detectedItem, item, waypoint } from "./layout";
import { CANNED, type ChatOutcome } from "./llm/chat";
import { evaluateStrategy, presetStrategy } from "./llm/grasp_planner";
import { checkSpeakable } from "./llm/speech_safety";
import { isCriticalIntent, type VoicePlan } from "./llm/types";
import { ackMed, createMedTask, dropDeferred } from "./tasks/medication";
import { confirmFetch, createFetchTask, itemTaken } from "./tasks/fetch";
import { createPatrolTask } from "./tasks/patrol";
import { STATE_VERSION, type ActionResult, type Alert, type BandMode, type CommandResult, type EngineState, type GraspStrategy, type Monitor, type PersonState, type Rules } from "./types";
import { INTENTS, isEcho, parseIntent, type Parsed } from "./voice";

export const MANUAL_EPOCH = Date.parse("2027-01-05T09:00:00+08:00");

/** 还没结束、老人仍可就其回答的健康告警: 询问中, 或已升级(不论升级后答过没有)。已升级的告警仍是同一件事:
 *  老人再说"需要 / 不舒服 / 我没事"都记在它名下, 不另起一条呼叫帮助(否则同一件事会有两条告警、两条呼叫)。 */
const openVital = (e: Engine) => Object.values(e.s.alerts).filter((a) => a.type === "vital_abnormal" && (a.state === "pending_confirm" || a.state === "escalated"));

export function initialState(run: number, mode: "realtime" | "manual", wall: number): EngineState {
  const [x, y, yaw] = waypoint("P0").pose;
  const monitor = (id: string): Monitor => ({ deviceId: id, elderId: id, state: "normal", abnormalSince: null, abnormalCount: 0, urgentSince: null, urgentCount: 0, normalCount: 0, issueCandidate: null, issueCount: 0, deviceIssue: null, lowBattery: false, activeAlertId: null, peakHr: null, minSpo2: null });
  const band = (id: string) => ({ deviceId: id, mode: "normal" as BandMode, source: "sim" as const, last: null, lastSampleAt: 0 });
  return {
    schema: STATE_VERSION, run, clock: { mode, now: mode === "manual" ? MANUAL_EPOCH : wall, wall }, rng: 20270101 + (run - 1) * 7919,
    seq: { task: 0, alert: 0, notif: 0, action: 0, call: 0 }, rules: structuredClone(DEFAULT_RULES),
    robot: { x, y, yaw, arm: "safe", holding: null, tray: null, battery: 90, estop: false, lowBatteryNotified: false, screen: { title: "待命", lines: [], alertId: null }, light: "blue", action: null, navMode: "sim" },
    bracelets: { A01: band("A01"), A02: band("A02") }, monitors: { A01: monitor("A01"), A02: monitor("A02") },
    alerts: {}, emergencyCalls: {}, tasks: {}, activeTaskId: null,
    faults: { navFail: 0, detectFail: 0, graspFail: 0, arrivalErrorM: null, arrivalErrorDeg: null, arrivalErrorTimes: 0 },
    schedules: structuredClone(DEFAULT_SCHEDULES), firedSchedules: [], deferredSchedules: [], escalatedMeds: [], person: null,
    recentNotify: {}, recentSays: [], vitalSavedAt: {}, waveGreetedAt: 0,
  };
}

/** 语音入口(规则解析)。 */
export function handleVoice(e: Engine, input: string): CommandResult {
  return handleVoicePlan(e, input, null);
}

/**
 * 引擎侧再核一遍 LLM 提议(防御性): 意图在清单内、"一致"标记必须真的一致、关键改判必须带 allowCritical、取物必须是可拿物品。
 * 任何一条不满足就退回规则解析。LLM 的任何故障都不会让这里拿到非法意图。
 */
function resolvePlan(e: Engine, rule: Parsed, plan: VoicePlan | null): Parsed & { source: VoicePlan["source"]; reason?: string } {
  if (plan) {
    const it = plan.intent === "fetch" ? item(plan.itemId ?? "") : undefined;
    const valid =
      INTENTS.includes(plan.intent) &&
      ((plan.source === "llm" || plan.source === "rule") ? plan.intent === rule.intent : true) && // "一致"/规则 路径必须真的一致
      // 改判: 规则已认出关键意图时不能被改走; 改成关键意图必须带 allowCritical
      !(plan.source === "llm_override" && (isCriticalIntent(rule.intent) || (isCriticalIntent(plan.intent) && plan.allowCritical !== true))) &&
      (plan.intent !== "fetch" || !!it?.enabled);
    if (valid) return { intent: plan.intent, itemId: it?.id ?? plan.itemId, text: rule.text, source: plan.source, reason: plan.reason };
    e.event("llm_plan_rejected", { plan: plan.intent, source: plan.source });
    return { ...rule, source: "rule", reason: "llm_plan_rejected" };
  }
  return { ...rule, source: "rule" };
}

/** 回声检查(与语音入口同一规则): 是机器人自己刚说的话就返回拒绝结果, 否则返回 null。聊天入口也用它。 */
export function voiceEchoResult(e: Engine, input: string): CommandResult | null {
  if (!isEcho(input, e.s.recentSays, e.now)) return null;
  e.event("voice_echo_ignored", { text: input });
  return { ok: false, code: "echo", message: "与机器人刚播报的内容一致, 按回声忽略" };
}

/** 语音入口: plan 是 reconcileIntent 审核过的最终意图(LLM 开启时由 HTTP 层异步算好); 为空则用规则解析。 */
export function handleVoicePlan(e: Engine, input: string, plan: VoicePlan | null): CommandResult {
  const echo = voiceEchoResult(e, input);
  if (echo) return echo;
  const p = resolvePlan(e, parseIntent(input), plan);
  // voice_in 事件: 规则路径的字段不变(text / intent); LLM 开启时无论谁胜出都附上 via / LLM 的意见 / 调和原因, 便于回放与评测
  e.event("voice_in", {
    text: p.text, intent: p.intent,
    ...(plan && { via: p.source, llmIntent: plan.llm?.intent ?? null, llmConfidence: plan.llm?.confidence ?? null, reconcile: p.reason ?? null }),
    ...(plan?.fallback && { llmFallback: plan.fallback }),
  });
  const withIntent = (r: CommandResult): CommandResult => {
    if (!r.ok) e.say(r.message);
    return { ...r, intent: p.intent };
  };
  const reply = (ok: boolean, message: string, code?: string): CommandResult => {
    e.say(message);
    return { ok, message, code, intent: p.intent };
  };
  // 询问中 / 已升级(不论升级后答过没有)的告警: 老人说"需要 / 不舒服 / 我没事"都记在它名下, 不另起一条呼叫帮助
  const open = openVital(e);
  const pending = open.filter((a) => a.state === "pending_confirm");
  const escalatedOpen = open.filter((a) => a.state === "escalated");
  // 老人还可以回答"需要/不需要"的告警(已说过不需要的也允许改口)
  const answerable = Object.values(e.s.alerts).filter((a) => a.type === "vital_abnormal" && (a.state === "pending_confirm" || a.state === "declined"));
  const active = e.activeTask();
  // 普通否定(没有健康告警待回答时): 取物确认 / 服药 / 应答
  const negation = (): CommandResult => {
    if (active?.kind === "fetch" && active.phase === "confirm") return withIntent(confirmFetch(e, false));
    return reply(true, "好嘞。");
  };
  const pickOne = (): Alert | null | "ambiguous" => (answerable.length > 1 ? "ambiguous" : (answerable[0] ?? null));

  switch (p.intent) {
    case "repeat": {
      const last = e.s.recentSays.at(-1)?.text;
      // 直接写事件, 绕过"3 秒内不重复播报"
      if (last) e.event("say", { text: last, priority: "normal", repeat: true });
      if (last) e.s.recentSays = [...e.s.recentSays.slice(-5), { text: last, at: e.now }];
      else e.say("刚才我没有说话。");
      return { ok: true, message: last ?? "刚才我没有说话。", intent: p.intent };
    }
    case "estop":
      return { ...setEstop(e, true), intent: p.intent };
    case "call_help":
      return { ...raiseHelp(e, null, "语音呼叫"), intent: p.intent };
    case "need_help": {
      // 老人回答"需要": 立即联系家属并拨 120。没有进行中的告警时等同主动呼叫(要求打 120 的也记 120 呼叫)
      const wants120 = /120|急救|救护车/.test(p.text);
      const a = pickOne();
      if (a === "ambiguous") return reply(false, "现在有两条健康提醒, 为避免弄错, 请告诉我编号或在屏幕上按。", "ambiguous");
      if (a) return withIntent(respondHelp(e, a.id, "need_help", "voice"));
      // 已升级的告警(答过"需要"或沉默超时): 仍是同一件事, 走告警的回答路径 —— 有进行中的呼叫不重复拨号, 只记时间线 + 通知;
      // 不另起一条呼叫帮助(修前不带"120"的"需要"会另起一条, 同一件事出现两条告警、两条呼叫)
      if (escalatedOpen.length > 1) return reply(false, "现在有两条健康提醒, 为避免弄错, 请告诉我编号或在屏幕上按。", "ambiguous");
      if (escalatedOpen.length === 1) return withIntent(respondHelp(e, escalatedOpen[0].id, "need_help", "voice"));
      return { ...raiseHelp(e, null, "语音: 请求帮助", wants120), intent: p.intent };
    }
    case "decline_help": {
      // 老人回答"不需要": 不联系任何人、不拨 120。没有健康告警待回答时按普通否定处理
      const a = pickOne();
      if (a === "ambiguous") return reply(false, "现在有两条健康提醒, 为避免弄错, 请告诉我编号或在屏幕上按。", "ambiguous");
      if (a) return withIntent(respondHelp(e, a.id, "decline_help", "voice"));
      return negation();
    }
    case "unwell":
      return { ...elderUnwell(e, "语音: 表示不舒服"), intent: p.intent };
    case "health_ok":
    case "yes": {
      // "嗯/好的"不足以说明身体没事: 健康告警只接受明确表述, 否则继续计时直至升级
      if (p.intent === "yes" && pending.length) return reply(false, "刚才那句我没听明白, 您现在身体感觉怎么样? 或者到屏幕上确认也行。", "ambiguous");
      const candidates = p.intent !== "health_ok" ? [] : pending.length ? pending : open;
      if (candidates.length > 1) return reply(false, "现在有两条健康提醒, 为避免确认错人, 请在屏幕上按编号确认。", "ambiguous");
      if (candidates.length === 1) return withIntent(ackAlert(e, candidates[0].id, "voice"));
      if (p.intent === "health_ok") return reply(true, "那就好。");
      if (active?.kind === "fetch" && active.phase === "confirm") return withIntent(confirmFetch(e, true));
      if (active?.kind === "med_remind" && active.phase === "waiting") return withIntent(ackMed(e, active.id, "taken", "voice"));
      return reply(true, "好嘞。");
    }
    case "no":
      if (pending.length) return reply(false, "刚才那句我没听明白, 您现在身体感觉怎么样? 或者到屏幕上确认也行。", "ambiguous");
      return negation();
    case "med_ack":
      return withIntent(ackMed(e, null, "taken", "voice"));
    case "med_refuse":
      return withIntent(ackMed(e, null, "refused", "voice"));
    case "med_not_yet":
      return e.openTasks("med_remind").length ? reply(true, "好嘞, 您慢慢来, 我等您。") : reply(false, "现在没有待确认的服药提醒。", "not_found");
    case "cancel": {
      const help = Object.values(e.s.alerts).find((a) => a.type === "call_help");
      if (help && /呼叫|不用|算了/.test(p.text)) {
        sendAlertNotice(e, help, "info", "老人取消了呼叫");
        // 关联的紧急呼叫一并取消(老人自己撤销)
        if (help.emergencyCallId && e.s.emergencyCalls[help.emergencyCallId]?.status === "triggered") resolveEmergencyCall(e, help.emergencyCallId, "cancel", "voice", "老人语音取消呼叫");
        closeAlert(e, help, "closed", "老人语音取消呼叫");
        // 播报里不用指令词("取消"/"停止呼叫"等): 麦克风回声会被解析成指令, 这句话本身就会把呼叫再取消一次
        return reply(true, "好嘞, 这次呼叫已经结束, 家属也收到通知了。");
      }
      // 语音取消只作用于取物/巡检/回位; 吃药提醒和健康告警需要明确确认
      const target = e.openTasks().filter((t) => ["fetch", "patrol", "return_home"].includes(t.kind)).sort((a, b) => Number(b.id === e.s.activeTaskId) - Number(a.id === e.s.activeTaskId) || a.priority - b.priority)[0];
      if (!target) return reply(false, "现在没有在做的任务。", "not_found");
      e.cancelTask(target, "语音取消");
      return reply(true, "好嘞, 这件事不做了。");
    }
    case "taken":
      return withIntent(itemTaken(e));
    case "fetch":
      return withIntent(createFetchTask(e, p.itemId!));
    case "fetch_unsupported":
      return reply(false, "目前只支持茶几固定位置的遥控器、小水杯和手帕纸。", "unsupported");
    case "start_patrol":
      return withIntent(createPatrolTask(e, 1));
    case "go_home":
      if (!e.openTasks("return_home").length) e.createTask("return_home", {});
      return reply(true, "好嘞, 稍后我回到起点。");
    default:
      // 播报里不念指令原文(避免回声触发), 指令提示走返回值/屏幕
      return { ...reply(false, "这句我没听懂。", "unknown_intent"), hints: ["帮我拿遥控器", "我吃了", "我没事", "不舒服", "呼叫帮助", "取消"] };
  }
}

/** 老人表示不舒服: 没有未结束告警 -> 主动呼叫(只通知家属, 不拨 120); 有 -> 询问中的立即升级, 已升级的(答过与否)再通知一次家属(宁可多通知, 不另起呼叫)。 */
function elderUnwell(e: Engine, note: string): CommandResult {
  const open = openVital(e);
  if (!open.length) return raiseHelp(e, null, note);
  for (const a of open) {
    if (a.state === "pending_confirm") escalate(e, a, "elder_unwell");
    else sendAlertNotice(e, a, "emergency", "老人表示不舒服");
  }
  return { ok: true, message: "已立即通知家属/护理端" };
}

/**
 * 陪伴对话(M3): 只有规则认不出意图、且 LLM 陪伴对话开启时才由 HTTP 层调用。对话与决策写 events 表。
 * 护栏动作(症状 -> unwell, 要人帮忙 -> call_help)走与语音相同的确定性路径; 回复先过播报安全, 不合格就换兜底文案。
 */
export function applyChat(e: Engine, input: string, out: ChatOutcome): CommandResult {
  const reply = checkSpeakable(out.reply).ok ? out.reply : CANNED.fallback;
  e.event("llm_chat", {
    text: input.slice(0, 120), reply, action: out.action, call120: out.call120, replyBy: out.replyBy, flags: out.flags, source: out.source,
    ...(out.fallback && { fallback: out.fallback }), ...(reply !== out.reply && { engineReplaced: true }),
  });
  const r = out.action === "unwell" ? elderUnwell(e, "聊天: 表示不舒服") : out.action === "call_help" ? raiseHelp(e, null, "聊天: 请求帮助", out.call120) : { ok: true, message: out.reply };
  e.say(reply);
  return { ...r, ok: true, message: reply, intent: "unknown", chat: out.flags };
}

/**
 * 把抓取策略写到取物任务上(M3): 只有 LLM 策略通过 kinematics 复核(在线 IK 无碰撞且能放上托盘)才写入, 否则保持预设。
 * robot/action 下发关节角时读取; 决策写 events。
 */
export function setGraspStrategy(e: Engine, taskId: string, s: GraspStrategy | null, note?: string): void {
  const t = e.s.tasks[taskId];
  const it = t?.kind === "fetch" ? item(t.data.itemId!) : undefined;
  if (!t || !it) return;
  const here: [number, number, number] = [e.s.robot.x, e.s.robot.y, e.s.robot.yaw];
  const target = detectedItem(it.id, t.data.detected);
  const ev = s ? evaluateStrategy(target, here, s) : { ok: false, motion: null, reason: note ?? "no_strategy" };
  if (ev.ok && s) t.data.graspStrategy = s;
  e.event("grasp_plan", { taskId, itemId: it.id, source: ev.ok ? "llm" : "preset", used: ev.ok, reason: ev.reason, strategy: s, preset: presetStrategy(target, here) });
}

export interface TaskCommand { action: "start_patrol" | "start_fetch" | "return_home" | "cancel"; item?: string; laps?: number; taskId?: string }

export function taskCommand(e: Engine, c: TaskCommand): CommandResult {
  if (c.action === "start_patrol") return createPatrolTask(e, c.laps ?? 1);
  if (c.action === "start_fetch") return createFetchTask(e, c.item ?? "remote");
  if (c.action === "return_home") {
    const dup = e.openTasks("return_home")[0];
    const t = dup ?? e.createTask("return_home", {});
    return { ok: true, message: dup ? "已在返回队列" : "返回充电位", taskId: t.id };
  }
  const t = c.taskId ? e.s.tasks[c.taskId] : (e.activeTask() ?? e.openTasks().sort((a, b) => a.priority - b.priority)[0]);
  if (!t) return { ok: false, code: "not_found", message: "没有在做的任务" };
  if (t.kind === "emergency") return { ok: false, code: "conflict", message: "这条任务对应的是告警, 请先确认或处理那条告警" };
  e.cancelTask(t, "页面/接口取消");
  return { ok: true, message: "已取消", taskId: t.id };
}

export function triggerMed(e: Engine, elderId: string, scheduleId?: string): CommandResult {
  const sch = e.s.schedules.find((s) => s.elderId === elderId && (!scheduleId || s.id === scheduleId));
  if (!sch) return { ok: false, code: "not_found", message: "没有匹配的服药计划" };
  const r = createMedTask(e, sch, "manual");
  // 手动已经把这一剂提醒到了: 它的排队项作废, 不再补发(否则同一剂药会提醒两次)
  if (r.ok) dropDeferred(e, sch.id);
  return r;
}

export function setBand(e: Engine, mode: BandMode | "recover", deviceId: string): CommandResult {
  const br = e.s.bracelets[deviceId];
  if (!br) return { ok: false, code: "not_found", message: "未知手环编号" };
  br.mode = mode === "recover" ? "normal" : mode;
  br.source = "sim";
  e.event("sim_band", { deviceId, mode: br.mode });
  return { ok: true, message: `手环 ${deviceId} 模拟状态: ${br.mode}` };
}

/** 屏幕 / 页面按钮: 老人对"要不要通知家里人 / 打 120"的回答, 与语音同等效力。 */
export function respondHealth(e: Engine, alertId: string, answer: "need_help" | "decline_help" | "ok", source: "voice" | "screen" | "page"): CommandResult {
  return respondHelp(e, alertId, answer, source);
}

export function ingestSample(e: Engine, s: { deviceId: string; hr: number | null; spo2: number | null; battery: number; link: "online" | "offline"; wearing: boolean }): CommandResult {
  const br = e.s.bracelets[s.deviceId];
  if (!br) return { ok: false, code: "not_found", message: "未知手环编号" };
  br.source = "external";
  br.lastSampleAt = e.now;
  processSample(e, { ...s, ts: e.now });
  return { ok: true, message: "已接收" };
}

export function setFaults(e: Engine, f: Partial<EngineState["faults"]>): CommandResult {
  Object.assign(e.s.faults, f);
  const injected = f.arrivalErrorM != null || f.arrivalErrorDeg != null;
  if (injected && !f.arrivalErrorTimes) e.s.faults.arrivalErrorTimes = 1;
  e.event("sim_fault", { ...e.s.faults });
  return { ok: true, message: "故障注入已设置", faults: e.s.faults };
}

export function setEstop(e: Engine, engaged: boolean): CommandResult {
  const r = e.s.robot;
  if (r.estop === engaged) return { ok: true, message: engaged ? "急停已处于按下状态" : "急停未按下" };
  r.estop = engaged;
  e.event("estop", { engaged });
  if (engaged) {
    e.schedule(); // 挂起当前任务
    e.cancelAction("estop");
    e.screen("急停", ["底盘与机械臂已停止", "解除需在屏幕/页面操作"]);
    e.say("机器已经停住, 等您在屏幕上处理。", "urgent");
    e.notify({ kind: "estop", level: "warning", audience: "caregiver", title: "机器人急停", body: "急停已触发, 健康监测与通知仍在运行。", elderId: null, deviceId: null, relatedId: "robot", fields: {} });
  } else {
    if (r.arm === "extended") e.startAction("system", "safe_pose");
    e.say("现在能继续了。");
  }
  return { ok: true, message: engaged ? "已急停" : "已解除急停" };
}

const PERSON_KEYS = ["detected", "bbox", "distanceM", "bearingDeg", "pose", "gesture", "tempTrackId"];

export function setPerson(e: Engine, p: Omit<PersonState, "ts">): CommandResult {
  const extra = Object.keys(p).filter((k) => !PERSON_KEYS.includes(k));
  if (extra.length) return { ok: false, code: "privacy", message: `隐私保护: 不接收字段 ${extra.join(", ")}` };
  e.s.person = { ...p, ts: e.now };
  if (p.detected && p.gesture === "wave" && e.now - e.s.waveGreetedAt > 30_000 && !Object.keys(e.s.alerts).length) {
    e.s.waveGreetedAt = e.now;
    e.say("我看到您在招手, 您有什么吩咐吗?");
  }
  return { ok: true, message: "已更新匿名人体状态" };
}

export function setNavMode(e: Engine, mode: "sim" | "external"): CommandResult {
  if (e.s.robot.navMode === mode) return { ok: true, message: `执行器已是 ${mode}` };
  const t = e.activeTask();
  if (t) e.suspend(t); // 下一步由调度器按断点恢复
  else e.cancelAction("nav_mode_changed");
  e.s.robot.navMode = mode;
  e.event("nav_mode", { mode });
  return { ok: true, message: `执行器切换为 ${mode}` };
}

export function actionResult(e: Engine, actionId: string, result: ActionResult & { pose?: [number, number, number]; itemPose?: [number, number, number, number] }): CommandResult {
  const r = e.s.robot;
  if (r.navMode !== "external") return { ok: false, code: "conflict", message: "当前为仿真执行器, 不接收外部结果" };
  if (!r.action || r.action.id !== actionId) return { ok: false, code: "stale", message: "动作已经失效(已结束或过期), 结果忽略" };
  const { pose, itemPose, ...rest } = result;
  // 不带实测位姿就无法做可抓性检查, 不能假定"正好到位"
  if (r.action.kind === "navigate" && result.success && !pose) return { ok: false, code: "invalid", message: "导航成功需附带实测位姿 pose=[x,y,yawDeg]" };
  if (pose) {
    [r.x, r.y, r.yaw] = pose;
    if (r.action.kind === "navigate") {
      const goal = waypoint(r.action.waypointId!).pose;
      rest.arrivalErrorM ??= Number(Math.hypot(pose[0] - goal[0], pose[1] - goal[1]).toFixed(4));
    }
  }
  const t = e.activeTask();
  if (itemPose && r.action.kind === "detect" && result.success && t?.kind === "fetch") {
    t.data.detected = itemPose;
    const g = graspable(detectedItem(t.data.itemId!, itemPose), [r.x, r.y, r.yaw]);
    if (!g.ok) {
      rest.success = false;
      rest.message = `识别到但抓不到: ${g.reason}`;
    }
  }
  e.completeAction(rest);
  return { ok: true, message: "已接收动作结果" };
}

export function setRules(e: Engine, patch: Partial<Rules>): CommandResult {
  const next: Rules = { ...e.s.rules, ...patch, mild: { ...e.s.rules.mild, ...patch.mild }, urgent: { ...e.s.rules.urgent, ...patch.urgent } };
  const bad =
    next.urgent.hrHigh <= next.mild.hrHigh || next.urgent.hrLow >= next.mild.hrLow || next.urgent.spo2Low >= next.mild.spo2Low ? "紧急阈值必须比轻微阈值更严" :
    next.mild.hrLow >= next.mild.hrHigh ? "心率上下限颠倒" :
    next.medAckTimeoutS <= next.medRemindAgainS ? "服药升级时间必须晚于再提醒时间" : null;
  if (bad) return { ok: false, code: "invalid", message: bad };
  e.s.rules = next;
  e.event("rules_changed", { patch });
  return { ok: true, message: "参数已更新(仅演示参数, 非医学标准)", rules: next };
}

export function resetRules(e: Engine): CommandResult {
  e.s.rules = structuredClone(DEFAULT_RULES);
  return { ok: true, message: "已恢复默认参数", rules: e.s.rules };
}
