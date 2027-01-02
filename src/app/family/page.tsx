"use client";
// 家属端 / 护理端页面(M6 P0 部分): 紧急联系横幅、tel:120 一键拨打、停止呼叫 / 已处理、老人手环读数、机器人屏幕镜像。
// 数据: /api/state 每 1 s 轮询 + /api/events/stream (SSE) 事件到达立即刷新 → 告警到弹窗 ≤ 1 s。
// 口令: 局域网访问时在输入框填 HOME_CARE_API_TOKEN, 经 POST /api/auth 换取 HttpOnly cookie,
//       同源 fetch 与 EventSource 自动携带, 不再存 localStorage。
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

type Json = Record<string, any>;
const API = "/api";

async function api(path: string, body?: unknown): Promise<Json> {
  const res = await fetch(`${API}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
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
  const [token, setToken] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  // authState: 是否已通过鉴权; token 模式下未授权时不发起 SSE, 避免 EventSource 401 进入 CLOSED 后永不重连
  const [authState, setAuthState] = useState<"unknown" | "ok" | "unauthorized">("unknown");
  // authEpoch: 每次 /api/auth 成功递增, 驱动 SSE effect 重建连接(携带新 cookie)
  const [authEpoch, setAuthEpoch] = useState(0);
  const [state, setState] = useState<Json | null>(null);
  const [clockNow, setClockNow] = useState<string | null>(null);
  const [calls, setCalls] = useState<Json[]>([]);
  const [notes, setNotes] = useState<Json[]>([]);
  const [connected, setConnected] = useState(false);
  const [message, setMessage] = useState("");
  const msgTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshSeq = useRef(0);
  const actSeq = useRef(0);
  const mounted = useRef(true);
  const [showConsole, setShowConsole] = useState(false);

  const flash = useCallback((text: string) => {
    setMessage(text);
    if (msgTimer.current) clearTimeout(msgTimer.current);
    msgTimer.current = setTimeout(() => setMessage(""), 6000);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (msgTimer.current) clearTimeout(msgTimer.current);
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    try {
      const [s, c, n] = await Promise.all([api("state?show_names=1"), api("emergency"), api("notifications?show_names=1")]);
      if (seq !== refreshSeq.current || !mounted.current) return; // 丢弃过期响应, 避免轮询与 SSE 乱序覆盖
      if (s.ok) {
        setAuthState((prev) => (prev === "ok" ? prev : "ok"));
        setState(s);
        if (typeof s.clock?.now === "string" && !Number.isNaN(Date.parse(s.clock.now))) setClockNow(s.clock.now);
      } else if (s.code === "unauthorized") {
        setAuthState((prev) => (prev === "unauthorized" ? prev : "unauthorized"));
      }
      if (c.ok) setCalls(c.items);
      if (n.ok) setNotes(n.items);
    } catch { /* 断网时保留上次数据, 下轮继续重试 */ }
  }, []);

  // 1 s 轮询(兜底) + SSE(即时)
  // 依赖 authState / authEpoch: 未授权时只轮询; 授权成功或重新授权后重建 EventSource(旧连接在 cleanup 关闭)
  useEffect(() => {
    const first = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), 1000);
    let es: EventSource | null = null;
    let active = true;
    const cleanupPolling = () => {
      clearTimeout(first);
      clearInterval(timer);
    };
    if (authState !== "ok") return cleanupPolling;
    const onEvent = (ev: Event) => {
      if (!active) return;
      try {
        const raw = "data" in ev && typeof ev.data === "string" ? ev.data : null;
        const data = raw ? JSON.parse(raw) : null;
        // SSE 载荷 ts 是事件创建时刻(ev.ts), 不是当前引擎时钟; 仅单调更新兜底,
        // 倒计时以 /api/state 的 clock.now 为准, 重放历史事件不会把 clockNow 回拨
        const ts = typeof data?.ts === "string" ? Date.parse(data.ts) : NaN;
        if (!Number.isNaN(ts)) {
          setClockNow((prev) => {
            const prevMs = prev ? Date.parse(prev) : NaN;
            return Number.isNaN(prevMs) || ts > prevMs ? new Date(ts).toISOString() : prev;
          });
        }
      } catch { /* 忽略非法事件数据 */ }
      void refresh();
    };
    try {
      es = new EventSource(`${API}/events/stream`);
      es.onopen = () => { if (active) setConnected(true); };
      es.onerror = () => { if (active) setConnected(false); };
      es.onmessage = onEvent;
      for (const t of ["alert", "emergency_call", "notification"]) es.addEventListener(t, onEvent);
    } catch { /* 浏览器不支持 SSE 时只靠轮询 */ }
    return () => {
      active = false;
      cleanupPolling();
      if (mounted.current) setConnected(false);
      for (const t of ["alert", "emergency_call", "notification"]) es?.removeEventListener(t, onEvent);
      es?.close();
    };
  }, [refresh, authState, authEpoch]);

  const elders: Json[] = state?.elders ?? [];
  const alerts: Json[] = state?.alerts ?? [];
  const activeCalls = useMemo(() => calls.filter((c) => c.status === "triggered"), [calls]);
  const asking = alerts.filter((a) => a.state === "pending_confirm");

  const act = useCallback(async (path: string, body: unknown, okText: string) => {
    const seq = ++actSeq.current;
    try {
      const r = await api(path, body);
      if (seq !== actSeq.current || !mounted.current) return;
      flash(r.ok ? okText : `失败: ${r.message ?? ""}`);
      await refresh();
    } catch (err) {
      if (seq !== actSeq.current || !mounted.current) return;
      flash(`失败: ${err instanceof Error ? err.message : "网络错误"}`);
    }
  }, [flash, refresh]);

  const submitToken = async (e: FormEvent) => {
    e.preventDefault();
    const seq = ++actSeq.current;
    setAuthBusy(true);
    try {
      const r = await api("auth", { token });
      if (seq !== actSeq.current || !mounted.current) return;
      flash(r.ok ? "已授权" : `失败: ${r.message ?? ""}`);
      if (r.ok) {
        setToken("");
        setAuthState("ok");
        setAuthEpoch((n) => n + 1); // 重建 SSE: 401 后 EventSource 已 CLOSED, 必须新建才能恢复实时推送
        await refresh();
      }
    } catch (err) {
      if (seq !== actSeq.current || !mounted.current) return;
      flash(`失败: ${err instanceof Error ? err.message : "网络错误"}`);
    } finally {
      if (mounted.current) setAuthBusy(false);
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
          <form className="flex items-center gap-1" onSubmit={submitToken}>
            <input className="w-48 rounded border border-slate-300 px-2 py-1" placeholder="访问令牌（可选）" value={token}
              onChange={(e) => setToken(e.target.value)} />
            <button type="submit" disabled={authBusy} className="rounded border border-slate-400 px-2 py-1 hover:bg-slate-100">{authBusy ? "授权中" : "授权"}</button>
          </form>
        </div>
      </header>

      {message && <div className="mt-4 rounded-lg bg-slate-100 px-4 py-2 text-sm">{message}</div>}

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
                <Countdown key={a.alertId + a.helpPhase} endsAt={a.countdownEndsAt} phase={a.helpPhase} now={clockNow} />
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

/** 拨号倒计时(秒): 一律按服务端时钟 now 与 countdownEndsAt 计算, 手动时钟下不会显示数天 */
function Countdown({ endsAt, phase, now }: { endsAt: string | null; phase: string | null; now: string | null }) {
  if (phase !== "countdown" || !endsAt || !now) return null;
  const left = Math.max(0, Math.ceil((new Date(endsAt).getTime() - new Date(now).getTime()) / 1000));
  return <span className="ml-3 rounded bg-red-600 px-2 py-0.5 text-xl font-bold text-white">{left} s 后拨号</span>;
}
