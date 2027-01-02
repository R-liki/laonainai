// 手环健康告警状态机。状态(normal/warn/alert/device)与严重度(mild/urgent)是两个独立维度。
// 紧急联系"先问老人"(docs/项目计划.md §4): 告警 → 询问"要不要通知家里人/打 120"
//   需要 → 立即通知 + 呼叫; 不需要 → declined(不联系, 机器人继续任务); 我没事 → confirmed;
//   沉默 → ackTimeoutS 后进入拨号倒计时(helpCountdownS), 仍无回应 → 通知家属 + 拨打 120。
import type { Engine } from "./engine";
import { describeChannels, resolveEmergencyCall, triggerEmergencyCall } from "./emergency";
import { describeLocation } from "./layout";
import type { AckSource, Alert, CommandResult, DeviceIssue, Monitor, Sample, Severity } from "./types";

const ISSUE_TEXT: Record<DeviceIssue, string> = { offline: "手环离线", not_worn: "手环未佩戴", invalid_data: "手环数据无效" };
export const ELDER_SOURCES: AckSource[] = ["voice", "screen", "page"];
// 机器人可以继续任务的状态: declined 与 confirmed 一样, 老人已明确表示不需要打扰
const CLOSED_FOR_ROBOT = ["confirmed", "declined", "handled", "recovered", "closed"];

export function classify(e: Engine, s: Sample): "normal" | Severity {
  const { mild, urgent } = e.s.rules;
  const hr = s.hr!;
  const spo2 = s.spo2!;
  if (hr > urgent.hrHigh || hr < urgent.hrLow || spo2 < urgent.spo2Low) return "urgent";
  if (hr > mild.hrHigh || hr < mild.hrLow || spo2 < mild.spo2Low) return "mild";
  return "normal";
}

function deviceIssueOf(e: Engine, s: Sample): DeviceIssue | null {
  const { hrValid, spo2Valid } = e.s.rules;
  if (s.link === "offline") return "offline";
  if (!s.wearing) return "not_worn";
  if (s.hr == null || s.spo2 == null || s.hr < hrValid[0] || s.hr > hrValid[1] || s.spo2 < spo2Valid[0] || s.spo2 > spo2Valid[1]) return "invalid_data";
  return null;
}

function resetStreak(m: Monitor) {
  m.abnormalSince = null;
  m.abnormalCount = 0;
  m.urgentSince = null;
  m.urgentCount = 0;
}

function persistVital(e: Engine, sample: Sample, level: string) {
  // 最小必要保存: 正常读数 10 s 存一条, 异常/设备问题逐条保存。
  const last = e.s.vitalSavedAt[sample.deviceId] ?? 0;
  if ((level === "normal" || level === "device") && sample.ts - last < 10_000) return;
  e.s.vitalSavedAt[sample.deviceId] = sample.ts;
  e.fx.push({ t: "vital", sample, level });
}

export function processSample(e: Engine, sample: Sample) {
  const m = e.s.monitors[sample.deviceId];
  const br = e.s.bracelets[sample.deviceId];
  const rules = e.s.rules;
  br.last = sample;

  // 低电量单独提醒, 但不停止生命体征判断(否则低电量时的高心率会被漏掉)。
  if (sample.link === "online" && sample.battery < rules.lowBatteryPct && !m.lowBattery) {
    m.lowBattery = true;
    e.notify({ kind: "device_low_battery", level: "warning", audience: "caregiver", title: `手环电量低 ${m.elderId}`, body: `设备 ${m.deviceId} 电量 ${sample.battery}%, 请充电。`, elderId: m.elderId, deviceId: m.deviceId, relatedId: m.deviceId, fields: { battery: sample.battery } });
  } else if (sample.battery >= rules.lowBatteryPct + 5) m.lowBattery = false;

  const issue = deviceIssueOf(e, sample);
  if (issue) {
    m.issueCount = m.issueCandidate === issue ? m.issueCount + 1 : 1;
    m.issueCandidate = issue;
    persistVital(e, sample, "device");
    if (m.issueCount >= rules.deviceDebounceSamples && m.deviceIssue !== issue) {
      m.deviceIssue = issue;
      m.state = "device";
      m.normalCount = 0;
      resetStreak(m);
      const alert = m.activeAlertId ? e.s.alerts[m.activeAlertId] : null;
      if (alert && !alert.signalLost) {
        alert.signalLost = true; // 告警保持打开, 不能因为掉线就当作恢复
        e.alertChanged(alert, "signal_lost", { issue });
      }
      e.event("device_issue", { deviceId: m.deviceId, elderId: m.elderId, issue });
      e.notify({ kind: `device_${issue}`, level: "warning", audience: "caregiver", title: `${ISSUE_TEXT[issue]} ${m.elderId}`, body: `设备 ${m.deviceId}: ${ISSUE_TEXT[issue]}。这是设备问题, 不代表发病。`, elderId: m.elderId, deviceId: m.deviceId, relatedId: m.deviceId, fields: { issue } });
    }
    return;
  }
  m.issueCandidate = null;
  m.issueCount = 0;
  if (m.deviceIssue) {
    e.event("device_recovered", { deviceId: m.deviceId, issue: m.deviceIssue });
    m.deviceIssue = null;
    m.state = m.activeAlertId ? "alert" : "normal";
  }

  const level = classify(e, sample);
  persistVital(e, sample, level);
  const alert = m.activeAlertId ? e.s.alerts[m.activeAlertId] : null;

  if (level === "normal") {
    resetStreak(m);
    m.normalCount++;
    if (!alert) {
      m.state = "normal";
      m.peakHr = null;
      m.minSpo2 = null;
    } else if (m.normalCount >= rules.recoverySamples) closeAlert(e, alert, "recovered");
    return;
  }

  m.normalCount = 0;
  if (m.abnormalSince == null) {
    m.abnormalSince = sample.ts;
    if (!alert) e.event("health_warn", { deviceId: m.deviceId, elderId: m.elderId, hr: sample.hr, spo2: sample.spo2 });
  }
  m.abnormalCount++;
  if (level === "urgent") {
    m.urgentSince ??= sample.ts;
    m.urgentCount++;
  } else {
    m.urgentSince = null;
    m.urgentCount = 0;
  }
  m.peakHr = Math.max(m.peakHr ?? sample.hr!, sample.hr!);
  m.minSpo2 = Math.min(m.minSpo2 ?? sample.spo2!, sample.spo2!);

  const enough = (count: number, since: number | null) => since != null && count >= rules.consecutiveSamples && sample.ts - since >= rules.minDurationS * 1000;
  const sustained = enough(m.abnormalCount, m.abnormalSince);
  const sustainedUrgent = enough(m.urgentCount, m.urgentSince);

  if (!alert) {
    if (sustained) createVitalAlert(e, m, sample, sustainedUrgent ? "urgent" : "mild");
    else m.state = "warn";
    return;
  }

  alert.values = { ...alert.values, items: abnormalItems(e, sample), hr: sample.hr, spo2: sample.spo2, peakHr: m.peakHr, minSpo2: m.minSpo2, durationS: Math.round((sample.ts - alert.startedAt) / 1000) };

  if (alert.signalLost && sustained) {
    alert.signalLost = false;
    if (alert.state === "handled" || alert.state === "escalated") {
      // 已处理 / 已升级(家属已收到通知, 可能已呼叫): 掉线恢复后只补一条提示, 绝不重新询问 ——
      // 已升级的告警若再走一遍"询问 → 没人回答 → 倒计时 → 拨号", 会建第二条呼叫、再拨一次 120
      e.alertChanged(alert, "signal_restored_still_abnormal", {});
      sendAlertNotice(e, alert, "warning", "手环恢复在线, 读数仍异常");
    } else if (alert.state === "declined") softReask(e, alert, "signal_restored_still_abnormal");
    else reprompt(e, alert, "signal_restored_still_abnormal");
  }
  if (sustainedUrgent && alert.severity === "mild") {
    alert.severity = "urgent";
    e.alertChanged(alert, "severity_upgraded", { hr: sample.hr, spo2: sample.spo2 });
    if (alert.state === "confirmed") reprompt(e, alert, "severity_upgraded");
    else if (alert.state === "declined") softReask(e, alert, "severity_upgraded");
    else if (alert.state === "pending_confirm") prompt(e, alert);
    else sendAlertNotice(e, alert, "emergency", "异常加重为紧急级别");
  }
  // 确认 ≠ 已恢复: 按"连续异常累计时长"计算, 而不是从确认时刻算。
  if (alert.state === "confirmed" && !alert.renotified && m.abnormalSince != null && sample.ts - m.abnormalSince >= rules.renotifyAfterConfirmS * 1000) {
    alert.renotified = true;
    escalate(e, alert, "still_abnormal_after_confirm");
  }
}

function abnormalItems(e: Engine, s: Sample): string[] {
  const { mild } = e.s.rules;
  const items: string[] = [];
  if (s.hr! > mild.hrHigh) items.push("心率偏快");
  if (s.hr! < mild.hrLow) items.push("心率偏慢");
  if (s.spo2! < mild.spo2Low) items.push("血氧偏低");
  return items;
}

function createVitalAlert(e: Engine, m: Monitor, s: Sample, severity: Severity) {
  const alert: Alert = {
    id: e.nextId("alert"), elderId: m.elderId, deviceId: m.deviceId, type: "vital_abnormal", severity, state: "pending_confirm",
    startedAt: m.abnormalSince!, promptedAt: e.now, ackedAt: null, ackSource: null, escalatedAt: null, resolvedAt: null,
    renotified: false, nudged: false, signalLost: false, elderResponded: false, location: describeLocation(e.s.robot.x, e.s.robot.y),
    values: { items: abnormalItems(e, s), hr: s.hr, spo2: s.spo2, peakHr: m.peakHr, minSpo2: m.minSpo2, durationS: Math.round((e.now - m.abnormalSince!) / 1000) },
    helpPhase: "ask", countdownEndsAt: null, declines: 0, reasks: 0, emergencyCallId: null,
  };
  e.s.alerts[alert.id] = alert;
  m.activeAlertId = alert.id;
  m.state = "alert";
  e.alertChanged(alert, "created", { severity, ...alert.values });
  prompt(e, alert);
  ensureEmergencyTask(e, alert);
}

// 询问话术里刻意不出现触发词(需要/不需要/通知家里人/联系家里人/还好/120 前的"打"), 否则麦克风会把机器人自己的话
// 识别成老人的回答(tests: "所有播报都不会被解析成关键指令")。回答提示走屏幕(屏幕不发声, 不会被当成回声)。
function prompt(e: Engine, a: Alert) {
  const what = a.values.items.join("、") || "读数异常";
  const spoken = a.values.items.includes("心率偏快") ? "您的心率有点快" : a.values.items.includes("心率偏慢") ? "您的心率有点慢" : "您的血氧有点低";
  e.say(`${a.elderId} 您好, ${spoken}。要不要我帮您给家里人打电话, 或者打急救电话?`, "urgent");
  e.screen(`健康提醒 ${a.elderId}`, [what, `心率 ${a.values.hr ?? "-"} 次/分 · 血氧 ${a.values.spo2 ?? "-"}%`, "请回答: 需要 / 不需要 / 我没事"], a.id);
  e.alertChanged(a, "reminded", {});
}

function reprompt(e: Engine, a: Alert, reason: string) {
  a.state = "pending_confirm";
  a.promptedAt = e.now;
  a.ackedAt = null;
  a.ackSource = null;
  a.renotified = false;
  a.nudged = false;
  a.elderResponded = false;
  a.helpPhase = "ask";
  a.countdownEndsAt = null;
  e.alertChanged(a, "reprompted", { reason });
  prompt(e, a);
  ensureEmergencyTask(e, a);
}

/** 沉默满 ackTimeoutS: 先倒计时 helpCountdownS 再拨号, 倒计时期间说"不需要"仍可取消。 */
function startCountdown(e: Engine, a: Alert) {
  const r = e.s.rules;
  a.helpPhase = "countdown";
  a.countdownEndsAt = e.now + r.helpCountdownS * 1000;
  e.alertChanged(a, "countdown_started", { seconds: r.helpCountdownS, call120: r.call120OnSilence });
  e.say(`我没有听到您的回答。${r.helpCountdownS} 秒后, 我将为您呼叫家里人${r.call120OnSilence ? "并拨打急救电话" : ""}。您能听见吗?`, "urgent");
  e.screen(`即将联系家里人 ${a.elderId}`, [a.values.items.join("、"), `${r.helpCountdownS} 秒后${r.call120OnSilence ? "拨打 120" : "通知家属"}`, "说\"不需要\"或按【不需要】可取消"], a.id);
}

export function ensureEmergencyTask(e: Engine, a: Alert) {
  if (!Object.values(e.s.tasks).some((t) => t.kind === "emergency" && t.data.alertId === a.id)) e.createTask("emergency", { alertId: a.id });
}

export function sendAlertNotice(e: Engine, a: Alert, level: "info" | "warning" | "emergency", title: string, extra: Record<string, unknown> = {}) {
  const help = a.type === "call_help";
  const who = a.elderId ?? "未指定";
  e.notify({
    kind: `alert_${title}`, level, audience: "both", title: `${title} · ${who}`,
    body: help ? `收到呼叫帮助, 机器人位置 ${a.location}。机器人只通知, 不会前往处理。` : `${a.values.items.join("、")}; 心率 ${a.values.hr}, 血氧 ${a.values.spo2}%; 持续约 ${a.values.durationS} s。`,
    elderId: a.elderId, deviceId: a.deviceId, relatedId: a.id,
    fields: {
      elderId: a.elderId, deviceId: a.deviceId, abnormalItems: help ? ["呼叫帮助"] : a.values.items,
      currentValue: help ? null : { hr: a.values.hr, spo2: a.values.spo2 }, durationS: a.values.durationS,
      occurredAt: new Date(a.startedAt).toISOString(), robotLocation: a.location,
      confirmStatus: a.ackedAt ? "confirmed" : "unconfirmed", processing: a.state, severity: a.severity,
      ...extra,
    },
  });
}

export function escalate(e: Engine, a: Alert, reason: string) {
  a.state = "escalated";
  a.escalatedAt = e.now;
  a.helpPhase = null;
  a.countdownEndsAt = null;
  a.values.durationS = Math.round((e.now - a.startedAt) / 1000);
  e.alertChanged(a, "escalated", { reason });
  // 紧急呼叫只在"老人明确需要"或"沉默超时(且开启了拨号)"时触发; 老人表示不舒服 / 确认后仍异常只通知家属
  let call: ReturnType<typeof triggerEmergencyCall> | null = null;
  if (reason === "elder_requested") call = triggerEmergencyCall(e, a, "accepted", ["family", "120"], "老人回答: 需要");
  else if (reason === "no_response" && e.s.rules.call120OnSilence && a.type === "vital_abnormal") call = triggerEmergencyCall(e, a, "silent", ["family", "120"], "老人未回应");
  sendAlertNotice(e, a, "emergency", reason === "still_abnormal_after_confirm" ? "确认后仍持续异常" : reason === "elder_unwell" ? "老人表示不舒服" : reason === "elder_requested" ? "老人要求联系家属并拨打 120" : "健康异常未确认", call ? { emergencyCallId: call.id, channels: call.channels, callTrigger: call.trigger } : {});
  if (call) {
    e.screen(`已通知家里人 · 正在拨打 120`, [`${a.elderId}: ${a.values.items.join("、")}`, "家属端可取消呼叫或标记已处理"], a.id);
    e.say(call.trigger === "accepted" ? "好嘞, 正在为您呼叫家里人和拨打急救电话。" : "已为您呼叫家里人, 正在为您拨打急救电话。", "urgent");
  } else e.say("我已经通知家属和护理端。", "urgent");
}

export function closeAlert(e: Engine, a: Alert, how: "recovered" | "closed", note = "") {
  const before = a.state;
  a.state = how;
  a.resolvedAt = e.now;
  a.values.durationS = Math.round((e.now - a.startedAt) / 1000);
  delete e.s.alerts[a.id];
  const m = a.deviceId && a.type === "vital_abnormal" ? e.s.monitors[a.deviceId] : null;
  if (m && m.activeAlertId === a.id) {
    m.activeAlertId = null;
    m.state = "normal";
    m.peakHr = null;
    m.minSpo2 = null;
  }
  e.alertChanged(a, how, { previousState: before, note });
  if (how === "recovered" && before === "pending_confirm") sendAlertNotice(e, a, "info", "异常已自行恢复(老人未确认)");
  else if (how === "recovered" && before === "escalated") sendAlertNotice(e, a, "info", "读数已恢复");
  if (how === "recovered") e.say(`${a.elderId} 的读数已经恢复正常。`);
}

/** 健康确认。elder 来源 = 确认; caregiver/family = 处理完毕。 */
export function ackAlert(e: Engine, alertId: string, source: AckSource, then: "resume" | "cancel" = "resume"): CommandResult {
  const a = e.s.alerts[alertId];
  if (!a) return { ok: false, code: "not_found", message: "没有这条未结束的告警" };
  if (ELDER_SOURCES.includes(source)) {
    if (a.type === "call_help") return { ok: false, code: "conflict", message: "这条求助已通知家属, 需护理端处理; 老人想撤销请到屏幕上按, 或找家属。" };
    if (a.state === "pending_confirm" || a.state === "declined") {
      a.state = "confirmed";
      a.helpPhase = null;
      a.countdownEndsAt = null;
      a.ackedAt = e.now;
      a.ackSource = source;
      e.alertChanged(a, "confirmed", { source });
      e.say("好嘞, 我记下了, 会继续留意读数。");
    } else if (a.state === "escalated") {
      // 老人升级后才回应(不管升级后是否答过"需要"): 记时间线 + 通知家属; 呼叫不因此撤销
      const first = !a.elderResponded;
      a.elderResponded = true;
      a.ackedAt ??= e.now;
      a.ackSource = source;
      e.alertChanged(a, "elder_responded_after_escalation", { source, again: !first });
      sendAlertNotice(e, a, "info", "老人已回应");
    } else return { ok: false, code: "conflict", message: `告警当前状态为 ${a.state}, 无需重复确认` };
  } else {
    if (a.state === "handled") return { ok: false, code: "conflict", message: "该告警已处理" };
    const call = a.emergencyCallId ? e.s.emergencyCalls[a.emergencyCallId] : undefined;
    if (call?.status === "triggered") {
      // 关联呼叫还在拨号: "标记已处理"与家属点"我已处理"是同一件事 —— 呼叫与告警一起收尾, 不留一条仍在拨号的记录
      // (通知状态由 resolveEmergencyCall 写一次, 这里不再重复)
      const r = resolveEmergencyCall(e, call.id, "handled", source, "告警标记已处理");
      if (a.type === "call_help") closeAlert(e, a, "closed", "护理端已处理");
      if (then === "cancel") e.cancelNonEmergency("告警处理后按要求取消");
      return { ...r, message: "已记录", alertId, state: a.state, callId: call.id };
    }
    a.state = "handled";
    a.ackedAt ??= e.now;
    a.ackSource = source;
    e.alertChanged(a, "handled_by_caregiver", { source });
    e.fx.push({ t: "notificationStatus", relatedId: a.id, status: "handled" });
    if (a.type === "call_help") closeAlert(e, a, "closed", "护理端已处理");
  }
  if (then === "cancel") e.cancelNonEmergency("告警处理后按要求取消");
  return { ok: true, message: "已记录", alertId, state: a.state };
}

export function raiseHelp(e: Engine, elderId: string | null, note: string, call120 = false): CommandResult {
  // 已处理的呼叫帮助不算"未处理"(它由下一步的 tickAlerts 收尾移除; 手动时钟下可能还挂在列表里)
  const open = Object.values(e.s.alerts).find((a) => a.type === "call_help" && a.elderId === elderId && a.state !== "handled");
  if (open) {
    e.say("已经通知过家属和护理端了。", "urgent");
    return { ok: true, message: "已有未处理的呼叫, 未重复通知", alertId: open.id };
  }
  const a: Alert = {
    id: e.nextId("alert"), elderId, deviceId: elderId, type: "call_help", severity: "urgent", state: "escalated",
    startedAt: e.now, promptedAt: e.now, ackedAt: null, ackSource: null, escalatedAt: e.now, resolvedAt: null,
    renotified: false, nudged: false, signalLost: false, elderResponded: false, location: describeLocation(e.s.robot.x, e.s.robot.y),
    values: { items: ["呼叫帮助"], hr: null, spo2: null, peakHr: null, minSpo2: null, durationS: 0 },
    helpPhase: null, countdownEndsAt: null, declines: 0, reasks: 0, emergencyCallId: null,
  };
  e.s.alerts[a.id] = a;
  e.alertChanged(a, "created", { note });
  sendAlertNotice(e, a, "emergency", "呼叫帮助");
  // 老人主动呼叫 = 明确需要帮助: 记一条呼叫记录(默认只通知家属; 明确要求打 120 的才含 120)
  triggerEmergencyCall(e, a, "accepted", call120 ? ["family", "120"] : ["family"], note);
  e.say("好嘞, 已经帮您通知家属和护理端。", "urgent");
  ensureEmergencyTask(e, a);
  return { ok: true, message: "已通知家属/护理端", alertId: a.id };
}

/** 老人对"要不要通知家里人 / 打急救电话"的回答。语音、屏幕、页面按钮同等效力。 */
export function respondHelp(e: Engine, alertId: string, answer: "need_help" | "decline_help" | "ok", source: AckSource): CommandResult {
  const a = e.s.alerts[alertId];
  if (!a) return { ok: false, code: "not_found", message: "没有这条未结束的告警" };
  if (a.type === "call_help") return { ok: false, code: "conflict", message: "这条求助已通知家属; 想撤销请到屏幕上按, 或由家属处理。" };
  if (answer === "ok") return ackAlert(e, alertId, source);
  if (answer === "need_help") {
    if (a.state === "escalated") {
      // 老人再次回答"需要": 记时间线 + 通知; 没有进行中的呼叫才新建(有的话不重复拨号)
      const live = a.emergencyCallId ? e.s.emergencyCalls[a.emergencyCallId] : undefined;
      const liveOn = live?.status === "triggered";
      a.elderResponded = true;
      a.ackedAt ??= e.now;
      a.ackSource = source;
      if (!liveOn) {
        const call = triggerEmergencyCall(e, a, "accepted", ["family", "120"], "老人回答: 需要");
        e.alertChanged(a, "elder_reiterated_need", { source, callId: call.id });
        sendAlertNotice(e, a, "emergency", "老人再次要求联系家属并拨打 120", { emergencyCallId: call.id, channels: call.channels, callTrigger: call.trigger });
        e.screen(`已通知家里人 · 正在拨打 120`, [`${a.elderId}: ${a.values.items.join("、")}`, "家属端可取消呼叫或标记已处理"], a.id);
        e.say("好嘞, 正在为您呼叫家里人和拨打急救电话。", "urgent");
        return { ok: true, message: "已联系家属并拨打 120", alertId, state: a.state, callId: call.id };
      }
      e.alertChanged(a, "elder_reiterated_need", { source, callId: live!.id });
      sendAlertNotice(e, a, "emergency", "老人再次表示需要帮助", { emergencyCallId: live!.id, channels: live!.channels, callTrigger: live!.trigger, existingCall: true });
      e.say("已经在联系了, 请稍等。", "urgent");
      return { ok: true, message: "已联系家属并拨打 120", alertId, state: a.state, callId: live!.id };
    }
    if (a.state !== "pending_confirm" && a.state !== "declined") return { ok: false, code: "conflict", message: `告警当前状态为 ${a.state}, 不能再回答` };
    a.elderResponded = true;
    a.ackedAt = e.now;
    a.ackSource = source;
    escalate(e, a, "elder_requested");
    return { ok: true, message: "已联系家属并拨打 120", alertId, state: a.state, callId: a.emergencyCallId };
  }
  // decline_help: 老人说"不需要" —— 不联系任何人, 不拨 120, 机器人继续任务
  if (a.state !== "pending_confirm") return { ok: false, code: "conflict", message: a.state === "declined" ? "这条提醒已经记下: 暂不打扰" : `这条提醒已经通知过家属(${a.state}), 想改动请找家属。` };
  const wasCountdown = a.helpPhase === "countdown";
  a.state = "declined";
  a.helpPhase = null;
  a.countdownEndsAt = null;
  a.declines++;
  a.ackedAt = e.now;
  a.ackSource = source;
  a.elderResponded = true;
  e.alertChanged(a, "declined", { source, declines: a.declines, cancelledCountdown: wasCountdown });
  e.say("好嘞, 我不会通知任何人, 会继续留意您的读数。有情况随时告诉我。");
  e.screen(`已记录: ${a.elderId} 暂不需要帮助`, [a.values.items.join("、"), "我会继续留意读数"], a.id);
  return { ok: true, message: "已记录: 不需要, 未联系家属, 未拨 120", alertId, state: a.state, declines: a.declines, cancelledCountdown: wasCountdown };
}

/** 再问一次(老人说过不需要之后读数仍异常)。再问是"软"的: 不回应就回到 declined, 绝不联系。 */
function softReask(e: Engine, a: Alert, reason: string) {
  a.reasks++;
  reprompt(e, a, reason);
  e.alertChanged(a, "soft_reask", { reason, declines: a.declines, reasks: a.reasks });
}

export const robotCanContinue = (a: Alert | undefined) => !a || a.elderResponded || CLOSED_FOR_ROBOT.includes(a.state);

/** 未确认超时升级(每个时间步检查, 不依赖新样本, 掉线时也生效)。 */
export function tickAlerts(e: Engine) {
  for (const a of Object.values(e.s.alerts)) {
    const r = e.s.rules;
    // 呼叫帮助已被家属 / 护理经呼叫记录那条路"已处理"(resolveEmergencyCall 只把告警标为 handled): 下一步就收尾移出未结束列表。
    // 呼叫帮助没有"读数恢复"这条收尾路径, 不处理的话会永远挂着: 红灯不灭, 老人此后再也呼不出新的帮助
    if (a.type === "call_help" && a.state === "handled") {
      closeAlert(e, a, "closed", "呼叫已处理");
      continue;
    }
    if (a.state === "pending_confirm") {
      const waited = e.now - a.promptedAt;
      if (a.helpPhase === "countdown") {
        // 拨号倒计时: 到点仍无回应 -> 通知家属 + 拨 120(或仅通知家属)
        if (a.countdownEndsAt != null && e.now >= a.countdownEndsAt) escalate(e, a, "no_response");
        continue;
      }
      if (waited >= r.ackTimeoutS * 1000) {
        if (a.declines > 0) {
          // 老人之前已说"不需要": 再问不回应就回到 declined, 不联系(以此刻起算下次再问间隔)
          a.state = "declined";
          a.helpPhase = null;
          a.countdownEndsAt = null;
          a.ackedAt = e.now;
          e.alertChanged(a, "declined", { reason: "no_response_to_reask", declines: a.declines });
        } else if (r.call120OnSilence && a.type === "vital_abnormal") startCountdown(e, a);
        else escalate(e, a, "no_response");
      } else if (!a.nudged && waited >= (r.ackTimeoutS * 1000) / 2) {
        a.nudged = true; // 可能只是没听见: 超时过半再问一次, 不改变升级时间
        e.say(`${a.elderId} 您能听见吗? 请告诉我您现在的感觉。`, "urgent");
        e.alertChanged(a, "reminded", { nudge: true });
      }
    } else if (a.state === "declined" && a.type === "vital_abnormal") {
      // 说"不需要"之后读数仍异常: 隔一段时间再问一次(最多 helpMaxReasks 次); 再问仍不回应/仍不需要 -> 不联系
      const m = a.deviceId ? e.s.monitors[a.deviceId] : null;
      const stillAbnormal = !!m && m.abnormalCount > 0 && m.deviceIssue == null;
      if (stillAbnormal && a.reasks < r.helpMaxReasks && e.now - (a.ackedAt ?? 0) >= r.helpReaskAfterDeclineS * 1000) softReask(e, a, "still_abnormal_after_decline");
    }
  }
}
