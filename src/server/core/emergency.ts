// 紧急呼叫记录。第一版为仿真: 生成记录 = 视为"已拨出"(家属端页面显示 tel:120 一键拨打 + 倒计时 + 取消/已处理)。
// 真实电话线路(4G 模块 / 云语音网关)留 EmergencyCallProvider 接口, 默认模拟实现, 真实接入需服务账号(P2)。
import type { Engine } from "./engine";
import type { AckSource, Alert, CommandResult, EmergencyCall } from "./types";

export interface EmergencyCallProvider {
  readonly name: string;
  /** 仿真实现只返回成功; 真实实现在这里调用语音网关。 */
  place(call: EmergencyCall, elderLabel: string): Promise<{ ok: boolean; message?: string }>;
}

const simulated: EmergencyCallProvider = {
  name: "simulated",
  place: async (call) => ({ ok: true, message: call.channels.includes("120") ? "仿真: 已记录拨打 120" : "仿真: 已记录通知家属" }),
};

export const emergencyCallProvider: EmergencyCallProvider = simulated;

/** 触发紧急呼叫(记录 + 事件)。调用方已确定老人意愿(需要)或沉默超时。 */
export function triggerEmergencyCall(e: Engine, a: Alert, trigger: EmergencyCall["trigger"], channels: EmergencyCall["channels"], note = ""): EmergencyCall {
  const call: EmergencyCall = {
    id: e.nextId("call"), alertId: a.id, elderId: a.elderId, deviceId: a.deviceId, trigger, channels,
    status: "triggered", createdAt: e.now, resolvedAt: null, resolvedBy: null, note,
  };
  e.s.emergencyCalls[call.id] = call;
  a.emergencyCallId = call.id;
  e.fx.push({ t: "emergencyCall", call: structuredClone(call) });
  // 真实拨号由 store.ts 提交状态后经 EmergencyCallProvider.place() 执行; 这里只发出"需要拨打"的效果。
  e.fx.push({ t: "emergencyCallPlace", callId: call.id, trigger: call.trigger, channels: [...call.channels] });
  e.event("emergency_call", { callId: call.id, alertId: a.id, elderId: a.elderId, trigger, channels, status: call.status, provider: emergencyCallProvider.name });
  return call;
}

/** 家属/护理端处理呼叫: cancel = 取消(停止拨号), handled = 已处理(同时把关联告警标为已处理)。 */
export function resolveEmergencyCall(e: Engine, callId: string, action: "cancel" | "handled", source: AckSource, note = ""): CommandResult {
  const call = e.s.emergencyCalls[callId];
  if (!call) return { ok: false, code: "not_found", message: "没有这条紧急呼叫记录" };
  if (call.status !== "triggered") return { ok: false, code: "conflict", message: `该呼叫已是 ${call.status}` };
  // 家属/护理端可处理任何呼叫; 老人自己只能撤销"自己要求的"呼叫(沉默触发的拨号一旦发出, 需家属确认)
  const elderCancelOwn = action === "cancel" && call.trigger === "accepted" && ["voice", "screen", "page"].includes(source);
  if (source !== "family" && source !== "caregiver" && !elderCancelOwn) return { ok: false, code: "invalid", message: "只有家属/护理端可以处理呼叫" };
  call.status = action === "cancel" ? "cancelled" : "handled";
  call.resolvedAt = e.now;
  call.resolvedBy = source;
  call.note = note;
  e.fx.push({ t: "emergencyCall", call: structuredClone(call) });
  e.event("emergency_call", { callId: call.id, alertId: call.alertId, elderId: call.elderId, trigger: call.trigger, channels: call.channels, status: call.status, by: source });
  const a = call.alertId ? e.s.alerts[call.alertId] : undefined;
  if (a) {
    if (action === "handled") {
      // 已处理: 关联告警一并标为处理完毕
      if (a.state !== "handled") {
        a.state = "handled";
        a.ackedAt ??= e.now;
        a.ackSource = source;
        e.alertChanged(a, "handled_by_caregiver", { source, via: "emergency_call" });
        emitNotificationStatus(e, a);
      }
    } else {
      e.alertChanged(a, "emergency_call_cancelled", { source, callId });
    }
  }
  // 播报里不用"取消"(会被解析成取消任务的指令), 用"停止"
  e.say(action === "cancel" ? `${call.elderId ?? ""} 的紧急呼叫已由家属停止。` : `${call.elderId ?? ""} 的紧急呼叫已标记为处理完毕。`);
  return { ok: true, message: action === "cancel" ? "已取消呼叫" : "已标记处理完毕", callId, status: call.status, alertId: call.alertId, alertState: a?.state ?? null };
}

/** 通知/呼叫渠道的用户可见文案。spoken = 机器人播报用(避开会被语音意图解析成"打 120"的说法)。 */
export const describeChannels = (channels: EmergencyCall["channels"], spoken = false) => {
  if (channels.includes("120")) return spoken ? "通知家属并拨打急救电话" : "通知家属 + 拨打 120";
  return "通知家属";
};

// 发给某条告警的通知记录(id + kind), 随告警对象保存在引擎状态里; 处理告警时据此按 notificationId 更新通知状态。
type NotifyRef = { id: string; kind: string };
type TrackedAlert = Alert & { notifyRefs?: NotifyRef[] };

/** 记录一条实际创建的通知(health.ts 在 notify 之后调用)。 */
export function trackAlertNotification(a: Alert, kind: string, notificationId: string) {
  const t = a as TrackedAlert;
  (t.notifyRefs ??= []).push({ id: notificationId, kind });
}

/**
 * 通知状态变更效果。携带 notificationId(有记录时) + kind + alertId + relatedId。
 * 没有记录(升级前产生的旧告警状态)时退化为 relatedId/alertId, 由 store.ts 在当前 run 内按 related_id + status='sent' 更新。
 */
export function emitNotificationStatus(e: Engine, a: Alert, status: "handled" = "handled") {
  const refs = (a as TrackedAlert).notifyRefs ?? [];
  if (!refs.length) {
    e.fx.push({ t: "notificationStatus", relatedId: a.id, alertId: a.id, status });
    return;
  }
  for (const ref of refs) e.fx.push({ t: "notificationStatus", relatedId: a.id, alertId: a.id, kind: ref.kind, notificationId: ref.id, status });
}
