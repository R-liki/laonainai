"use client";
// 家属端 / 护理端页面(M6 P0 部分): 紧急联系横幅、tel:120 一键拨打、停止呼叫 / 已处理、老人手环读数、机器人屏幕镜像。
// 数据: /api/state 每 1 s 轮询 + /api/events/stream (SSE) 事件到达立即刷新 → 告警到弹窗 ≤ 1 s。
// 口令: 局域网访问时在输入框填访问令牌(HOME_CARE_TOKEN_FAMILY / _CAREGIVER / _ADMIN, 见 docs/privacy.md), 回车 / 失焦时存进浏览器 localStorage 并重建 SSE;
// 强制模式下未登录(401 / 403)时显示"请先登录", 不让页面看起来像"没有通知"。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openEventStream } from "../lib/useLive";

type Json = Record<string, any>;
const API = "/api";

async function api(path: string, body?: unknown, token?: string | null): Promise<Json> {
  const res = await fetch(`${API}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(body !== undefined && { "content-type": "application/json" }), ...(token && { "x-api-key": token }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const type = res.headers.get("content-type") ?? "";
  return type.includes("application/json") ? res.json() : { ok: res.ok, message: await res.text() };
}

const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString("zh-CN", { hour12: false }) : "-");
const STATE_TEXT: Record<string, string> = { pending_confirm: "机器人正在询问老人", confirmed: "老人说: 我没事", declined: "老人说: 不需要", escalated: "已通知家属", handled: "已处理", recovered: "已恢复", closed: "已关闭" };
const TRIGGER_TEXT: Record<string, string> = { accepted: "老人同意", silent: "老人未回应", caregiver: "护理端代拨" };
const CALL_STATUS: Record<string, string> = { triggered: "拨打中", cancelled: "已停止", handled: "已处理" };

export default function FamilyPage() {
  const [token, setToken] = useState<string | null>(null); // 已提交的令牌(回车 / 失焦才提交); null = 本页还没提交过, 沿用 localStorage 里的
  const [state, setState] = useState<Json | null>(null);
  const [calls, setCalls] = useState<Json[]>([]);
  const [notes, setNotes] = useState<Json[]>([]);
  const [connected, setConnected] = useState(false);
  const [message, setMessage] = useState("");
  const [msgTimer, setMsgTimer] = useState<ReturnType<typeof setTimeout> | null>(null);
  const [showConsole, setShowConsole] = useState(false);
  const [denied, setDenied] = useState(false); // 强制模式下未登录或角色不足
  const [locked, setLocked] = useState(false); // 服务端登录失败限速中(同一地址 60 s 内 20 次口令错 → 带口令的请求一律 429)
  const focusValue = useRef(""); // 口令输入框获得焦点时的值: 失焦时只有改过才提交
  const lock = useRef(false); // 事件回调里用: disabled 渲染出来之前的那一拍也挡住连点

  const refresh = useCallback(async () => {
    const t = localStorage.getItem("home_care_token") || null;
    const [s, c, n] = await Promise.all([api("state?show_names=1", undefined, t), api("emergency", undefined, t), api("notifications?show_names=1", undefined, t)]);
    if (s.ok) setState(s);
    if (c.ok) setCalls(c.items);
    if (n.ok) setNotes(n.items);
    setDenied([s, c, n].every((r) => !r.ok && (r.code === "unauthorized" || r.code === "forbidden")));
    // 限速中的 429 既不是 401 也不是 403: 不单独记一笔的话横幅会消失、数据停在旧的那一刻, 页面看起来就像"没有通知"
    setLocked([s, c, n].some((r) => r.code === "too_many_attempts"));
  }, []);

  // 令牌只在回车 / 失焦(且改过)时提交: 边敲边存的话, 半截令牌会随每秒轮询发出去, 强制模式下几秒就凑满服务端的失败限速(60 s 内 20 次)
  const commitToken = (value: string) => {
    const t = value.trim();
    localStorage.setItem("home_care_token", t);
    setToken(t || null); // SSE 据此重建
    void refresh();
  };

  // 1 s 轮询(兜底)
  useEffect(() => {
    const first = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), 1000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [refresh]);

  // SSE(即时): 令牌提交后关掉旧的重建。配置了访问令牌时 SSE 带不了请求头, 用查询参数带上(服务端只对 events/stream 认它)。
  // 被非 200 拒绝(令牌错 401 / 限速 429 / 服务没起)后浏览器不会自己重连: 与 useLive 共用 openEventStream, 30 s 后再试一次(重试时重新取令牌); 轮询兜底不受影响
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const disconnect = openEventStream({
      create: () => {
        const t = token ?? localStorage.getItem("home_care_token");
        return new EventSource(`${API}/events/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`);
      },
      types: ["alert", "emergency_call", "notification"],
      onMessage: () => void refresh(),
      onUp: setConnected,
    });
    return () => { disconnect(); setConnected(false); };
  }, [token, refresh]);

  const elders: Json[] = state?.elders ?? [];
  const alerts: Json[] = state?.alerts ?? [];
  const activeCalls = useMemo(() => calls.filter((c) => c.status === "triggered"), [calls]);
  const asking = alerts.filter((a) => a.state === "pending_confirm");
  const act = async (path: string, body: unknown, okText: string) => {
    if (lock.current) return; // 防连点: 第二次点击会得到"已取消 / 已处理"的冲突, 把成功提示盖掉
    lock.current = true;
    try {
      const r = await api(path, body, localStorage.getItem("home_care_token") || null);
      setMessage(r.ok ? okText : `失败: ${r.message ?? ""}`);
      if (msgTimer) clearTimeout(msgTimer);
      setMsgTimer(setTimeout(() => setMessage(""), 6000));
      await refresh();
    } finally {
      lock.current = false;
    }
  };

  return (
    <main className="mx-auto max-w-5xl px-4 py-6 text-slate-900">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-300 pb-4">
        <div>
          <h1 className="text-3xl font-bold">颐护智伴 · 家属端</h1>
          <p className="text-slate-600">只做提醒、确认与通知，不构成医疗诊断；阈值为演示参数。</p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <span className={`rounded-full px-3 py-1 ${connected ? "bg-green-100 text-green-800" : "bg-amber-100 text-amber-800"}`}>{connected ? "实时推送已连接" : "实时推送未连接（轮询中）"}</span>
          <input className="w-48 rounded border border-slate-300 px-2 py-1" placeholder="访问令牌（可选，回车应用）" defaultValue={token ?? ""}
            onFocus={(e) => { focusValue.current = e.target.value; }} onKeyDown={(e) => { if (e.key === "Enter") commitToken(e.currentTarget.value); }} onBlur={(e) => { if (e.target.value !== focusValue.current) commitToken(e.target.value); }} />
        </div>
      </header>

      {message && <div className="mt-4 rounded-lg bg-slate-100 px-4 py-2 text-sm">{message}</div>}

      {/* 限速中的横幅优先: 它的请求是 429(不是 401 / 403), 提示里写明怎么办 */}
      {locked ? (
        <div role="alert" className="mt-4 rounded-xl border-2 border-amber-500 bg-amber-50 p-4 text-lg">
          口令尝试次数过多：一分钟内服务端拒绝所有带口令的请求（口令正确也会被拒），请一分钟后再试。
          若浏览器里存着错误的口令，请先把它清空（上面的口令输入框，回车应用）。
        </div>
      ) : denied && (
        <div role="alert" className="mt-4 rounded-xl border-2 border-amber-500 bg-amber-50 p-4 text-lg">
          请先登录：配置了访问口令后，家属端要用家属或更高角色的口令才能查看。
          <a href="/login?next=/family" className="ml-4 rounded-lg bg-blue-700 px-4 py-2 font-bold text-white hover:bg-blue-800">去登录</a>
        </div>
      )}

      {/* 紧急横幅: 有拨号中的呼叫 */}
      {activeCalls.length > 0 && (
        <section className="mt-6 rounded-2xl border-4 border-red-600 bg-red-50 p-6" role="alert">
          <h2 className="text-2xl font-bold text-red-700">紧急呼叫进行中</h2>
          {activeCalls.map((c) => {
            const a = alerts.find((x) => x.alertId === c.alertId);
            const elder = elders.find((x) => x.elderId === c.elderId);
            return (
              <div key={c.callId} className="mt-4 rounded-xl bg-white p-4">
                <div className="text-xl font-semibold">{elder?.name ?? c.elderId} <span className="text-base font-normal text-slate-600">({c.elderId})</span></div>
                <div className="mt-1 text-lg">
                  {a ? `${(a.items ?? []).join("、")} · 心率 ${a.hr ?? "-"} · 血氧 ${a.spo2 ?? "-"}%` : "呼叫帮助"}
                  <span className="ml-3 rounded bg-slate-200 px-2 py-0.5 text-base">{TRIGGER_TEXT[c.trigger] ?? c.trigger}</span>
                </div>
                <div className="mt-4 flex flex-wrap gap-3">
                  <a href="tel:120" className="rounded-xl bg-red-600 px-6 py-3 text-xl font-bold text-white hover:bg-red-700">拨打 120</a>
                  <button className="rounded-xl border-2 border-slate-400 px-6 py-3 text-xl" onClick={() => act(`emergency/${c.callId}/ack`, { action: "cancel", source: "family" }, "已停止呼叫")}>停止呼叫</button>
                  <button className="rounded-xl bg-slate-800 px-6 py-3 text-xl font-bold text-white" onClick={() => act(`emergency/${c.callId}/ack`, { action: "handled", source: "family" }, "已标记处理完毕")}>我已处理</button>
                </div>
                <div className="mt-2 text-sm text-slate-500">呼叫时间 {fmtTime(c.createdAt)} · 演示环境：点击“拨打 120”由手机浏览器发起呼叫</div>
              </div>
            );
          })}
        </section>
      )}

      {/* 询问中横幅: 机器人正在问老人 */}
      {asking.length > 0 && activeCalls.length === 0 && (
        <section className="mt-6 rounded-2xl border-4 border-amber-500 bg-amber-50 p-6">
          <h2 className="text-2xl font-bold text-amber-800">机器人正在询问老人是否需要联系家属</h2>
          <p className="mt-1 text-lg">老人说“不需要”则不联系、不拨 120；沉默超过询问时间才联系家属。</p>
          <div className="mt-3 flex flex-wrap gap-3">
            {asking.map((a) => (
              <div key={a.alertId} className="rounded-xl bg-white px-4 py-2 text-lg">
                {elders.find((x) => x.elderId === a.elderId)?.name ?? a.elderId}：{(a.items ?? []).join("、")}
                <Countdown key={a.alertId + a.helpPhase} endsAt={a.countdownEndsAt} phase={a.helpPhase} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 老人卡片 */}
      <section className="mt-6 grid gap-4 sm:grid-cols-2">
        {elders.map((x) => {
          const a = alerts.find((al) => al.elderId === x.elderId);
          const call = calls.find((c) => c.alertId === a?.alertId);
          return (
            <div key={x.elderId} className={`rounded-2xl border-2 p-5 ${a ? (a.state === "declined" || a.state === "confirmed" ? "border-blue-400 bg-blue-50" : "border-red-400 bg-red-50") : "border-slate-200 bg-white"}`}>
              <div className="flex items-baseline justify-between">
                <div className="text-2xl font-bold">{x.name ?? x.elderId} <span className="text-base font-normal text-slate-500">({x.elderId})</span></div>
                <div className={`rounded-full px-3 py-1 text-sm ${x.bracelet.online ? "bg-green-100 text-green-800" : "bg-slate-200 text-slate-700"}`}>{x.bracelet.online ? "手环在线" : "手环离线"} {x.bracelet.batteryPct != null ? `${x.bracelet.batteryPct}%` : ""}</div>
              </div>
              <div className="mt-3 flex gap-8 text-3xl font-semibold">
                <div>心率 <span className="text-red-600">{x.bracelet.hr ?? "-"}</span><span className="text-base font-normal text-slate-500"> 次/分</span></div>
                <div>血氧 <span className="text-blue-700">{x.bracelet.spo2 ?? "-"}</span><span className="text-base font-normal text-slate-500"> %</span></div>
              </div>
              <div className="mt-3 text-lg">
                状态：{a ? `${STATE_TEXT[a.state] ?? a.state}${a.helpPhase === "countdown" ? "（拨号倒计时）" : ""}` : "正常"}
                {call && <span className="ml-2 rounded bg-slate-200 px-2 py-0.5 text-base">紧急呼叫：{CALL_STATUS[call.status] ?? call.status}</span>}
                {a?.state === "escalated" && !activeCalls.some((c) => c.alertId === a.alertId) && (
                  <button className="ml-3 rounded-lg bg-slate-800 px-3 py-1 text-base text-white" onClick={() => act("health/ack", { alert_id: a.alertId, source: "family" }, "已标记处理完毕")}>标记已处理</button>
                )}
              </div>
            </div>
          );
        })}
      </section>

      {/* 机器人屏幕镜像 */}
      <section className="mt-6 grid gap-4 lg:grid-cols-2">
        <div className="rounded-2xl bg-slate-900 p-6 text-white">
          <div className="text-sm text-slate-400">机器人头部屏幕（镜像）</div>
          <div className="mt-2 text-3xl font-bold">{state?.screen?.title ?? "-"}</div>
          <ul className="mt-2 space-y-1 text-xl">{(state?.screen?.lines ?? []).map((l: string, i: number) => <li key={i}>{l}</li>)}</ul>
          <div className="mt-4 text-lg text-slate-300">刚才说：{state?.lastSay ?? "-"}</div>
        </div>
        <div className="rounded-2xl border border-slate-200 p-6">
          <div className="text-sm text-slate-500">机器人</div>
          <div className="mt-1 text-xl">位置：{state?.robot?.location ?? "-"} · 电量 {state?.robot?.batteryPct ?? "-"}% · {state?.robot?.estop ? "急停中" : "正常"}</div>
          <div className="mt-1 text-lg">当前任务：{state?.activeTask ? `${state.activeTask.kind} (${state.activeTask.phase})` : "无"}</div>
          <div className="mt-4 text-sm text-slate-500">紧急呼叫记录（本轮）</div>
          <ul className="mt-1 space-y-1 text-base">
            {calls.length === 0 && <li className="text-slate-400">无</li>}
            {calls.slice(0, 6).map((c) => (
              <li key={c.callId}>{fmtTime(c.createdAt)} · {c.elderId} · {TRIGGER_TEXT[c.trigger] ?? c.trigger} · {c.channels.includes("120") ? "家属 + 120" : "仅家属"} · <b>{CALL_STATUS[c.status] ?? c.status}</b></li>
            ))}
          </ul>
        </div>
      </section>

      {/* 演示控制台（模拟老人回答 / 触发手环异常） */}
      <section className="mt-6 rounded-2xl border border-slate-300 p-4">
        <button className="text-lg font-semibold text-blue-700" onClick={() => setShowConsole((v) => !v)}>{showConsole ? "隐藏" : "展开"}演示控制台（模拟手环异常与老人回答）</button>
        {showConsole && (
          <div className="mt-3 space-y-3 text-lg">
            <div className="flex flex-wrap gap-2">
              <span className="text-slate-600">A01 手环模拟：</span>
              {["normal", "mild", "urgent", "low_spo2", "offline"].map((m) => (
                <button key={m} className="rounded-lg border border-slate-400 px-3 py-1 hover:bg-slate-100" onClick={() => act("sim/band", { mode: m, device_id: "A01" }, `手环 A01 → ${m}`)}>{m}</button>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <span className="text-slate-600">老人回答（对当前询问）：</span>
              {(["need_help", "decline_help", "ok"] as const).map((ans) => {
                const label = { need_help: "需要", decline_help: "不需要", ok: "我没事" }[ans];
                return (
                  <button key={ans} className="rounded-lg border border-slate-400 px-3 py-1 hover:bg-slate-100" disabled={asking.length !== 1}
                    onClick={() => act("health/respond", { alert_id: asking[0].alertId, answer: ans, source: "page" }, `已回答: ${label}`)}>{label}</button>
                );
              })}
              <span className="text-sm text-slate-500">{asking.length === 1 ? "" : "（需要有且只有一条询问中的告警）"}</span>
            </div>
          </div>
        )}
      </section>

      {/* 通知记录 */}
      <section className="mt-6">
        <h2 className="text-xl font-bold">通知记录</h2>
        <ul className="mt-2 space-y-2">
          {notes.slice(0, 10).map((n) => (
            <li key={n.id} className={`rounded-xl border p-3 ${n.level === "emergency" ? "border-red-400 bg-red-50" : n.level === "warning" ? "border-amber-300 bg-amber-50" : "border-slate-200 bg-white"}`}>
              <div className="text-base"><span className="text-slate-500">{fmtTime(n.ts)}</span> · <b>{n.title}</b>{n.elderName ? ` (${n.elderName})` : ""}</div>
              <div className="text-slate-700">{n.body}</div>
            </li>
          ))}
          {notes.length === 0 && <li className="text-slate-400">暂无通知</li>}
        </ul>
      </section>
    </main>
  );
}

/** 拨号倒计时(秒), 按 endsAt 本地计时; 父组件用 key 让阶段变化时重新挂载, 初始值走 useState 初始化器 */
function Countdown({ endsAt, phase }: { endsAt: string | null; phase: string | null }) {
  const secondsLeft = useCallback(() => (endsAt ? Math.max(0, Math.ceil((new Date(endsAt).getTime() - Date.now()) / 1000)) : null), [endsAt]);
  const [left, setLeft] = useState<number | null>(() => (phase === "countdown" ? secondsLeft() : null));
  useEffect(() => {
    if (phase !== "countdown" || !endsAt) return;
    const t = setInterval(() => setLeft(secondsLeft()), 250);
    return () => clearInterval(t);
  }, [endsAt, phase, secondsLeft]);
  return left == null ? null : <span className="ml-3 rounded bg-red-600 px-2 py-0.5 text-xl font-bold text-white">{left} s 后拨号</span>;
}
