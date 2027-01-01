"use client";
// /console 控制台页内共用的小件(只属于本页, 不进公共库): 数据源路径、后端字段的中文标签、时间格式、
// 卡片 / 徽标 / 提示、内联 SVG 折线, 以及"执行一个后端动作"的 hook(进行中禁用防连点, 完成后显示后端 message)。
// 紧急横幅 / 倒计时 / 屏幕镜像 / 呼叫与通知卡片 / 老人回答控制台在 /family 与 /screen 已有, 控制台不重复。
import { Component, useCallback, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { api, fmtDateTime, fmtTime, getToken, type ApiOptions, type ApiResult, type Json } from "@/app/lib/api";
import type { LiveError } from "@/app/lib/useLive";

// ---- 数据源(useLive 的键 = 路径本身) ----
/** 总览(1 s 轮询 + SSE): 老人手环 / 告警 / 机器人 / 时钟 / 紧急呼叫 */
export const STATE_PATH = "state?show_names=1" as const;
/** 原始读数: 护理及以上角色可见(caregiver), 家属 403; 每台设备是一个独立的键 */
export const VITALS = { A01: "vitals?limit=60&device_id=A01", A02: "vitals?limit=60&device_id=A02" } as const;
export const ELDERS = ["A01", "A02"] as const;
/** 列表类数据(5 s 轮询, 不每秒拉) */
export const LIST = {
  summary: "summary",
  metrics: "metrics",
  config: "config",
  medLogs: "med/logs?run=all",
  tasks: "tasks?run=all",
  reports: "patrol/reports?run=all",
  notes: "notifications?show_names=1&run=all",
  llm: "llm",
} as const;
export type ListPath = (typeof LIST)[keyof typeof LIST];

export const TABS = [
  ["overview", "总览"],
  ["meds", "服药记录"],
  ["tasks", "任务历史"],
  ["reports", "巡检报告"],
  ["notes", "通知记录"],
  ["demo", "演示控制台"],
] as const;
export type TabId = (typeof TABS)[number][0];
/** 页签 → 该页签要轮询的列表类接口(只拉当前页签用到的) */
export const TAB_PATHS: Record<TabId, readonly ListPath[]> = {
  overview: [LIST.summary, LIST.metrics],
  meds: [LIST.config, LIST.medLogs],
  tasks: [LIST.tasks],
  reports: [LIST.reports],
  notes: [LIST.notes],
  demo: [LIST.llm],
};

// ---- 中文标签(未知值原样显示) ----
export const ROLE_TEXT: Record<string, string> = { anonymous: "未登录", family: "家属", caregiver: "护理", admin: "管理员" };
export const KIND_TEXT: Record<string, string> = { emergency: "告警响应", med_remind: "服药提醒", fetch: "取物", return_home: "返回充电位", patrol: "巡检" };
export const TASK_STATUS_TEXT: Record<string, string> = { queued: "排队中", running: "进行中", suspended: "已挂起", done: "已完成", failed: "失败", cancelled: "已取消" };
export const PHASE_TEXT: Record<string, string> = { queued: "排队", nav: "导航中", waiting: "等待确认", confirm: "等待老人确认", dwell: "停留观察", arrive_check: "到位检查", handover: "递送中", securing: "收回机械臂", stow: "收纳物品" };
export const TASK_EVENT_TEXT: Record<string, string> = { created: "创建", started: "开始", resumed: "恢复", phase: "阶段切换", suspended: "挂起", reminded_again: "再次提醒", grasp_done: "抓取完成", done: "完成", failed: "失败", cancelled: "取消" };
export const MED_STATE_TEXT: Record<string, string> = { queued: "已排入", waiting: "已提醒, 待确认", confirmed: "已确认服药", escalated: "已升级(未确认)", refused: "拒服", not_delivered: "未送达", cancelled: "已取消" };
export const MED_STATE_TONE: Record<string, Tone> = { confirmed: "ok", escalated: "amber", refused: "danger", not_delivered: "danger", waiting: "info", queued: "neutral", cancelled: "neutral" };
export const ACK_SOURCE_TEXT: Record<string, string> = { voice: "语音", screen: "屏幕", page: "页面", family: "家属端", caregiver: "护理端" };
export const ALERT_STATE_TEXT: Record<string, string> = { pending_confirm: "机器人正在询问老人", confirmed: "老人说: 我没事", declined: "老人说: 不需要", escalated: "已通知家属", handled: "已处理", recovered: "已恢复", closed: "已关闭" };
export const DEVICE_ISSUE_TEXT: Record<string, string> = { offline: "手环离线", not_worn: "未佩戴", invalid_data: "读数无效" };
export const MONITOR_STATE_TEXT: Record<string, string> = { normal: "正常", warn: "读数偏离, 观察中", alert: "告警中", device: "设备问题" };
export const CALL_STATUS_TEXT: Record<string, string> = { triggered: "拨打中", cancelled: "已停止", handled: "已处理" };
export const TRIGGER_TEXT: Record<string, string> = { accepted: "老人同意", silent: "老人未回应", caregiver: "护理端代拨" };
export const NOTE_LEVEL_TEXT: Record<string, string> = { emergency: "紧急", warning: "提醒", info: "通知" };
export const NOTE_STATUS_TEXT: Record<string, string> = { sent: "未读", read: "已读", handled: "已处理" };
export const AUDIENCE_TEXT: Record<string, string> = { caregiver: "护理端", family: "家属端", both: "家属 + 护理" };
export const REPORT_STATUS_TEXT: Record<string, string> = { done: "完成", cancelled: "已取消", failed: "失败" };
export const NAV_MODE_TEXT: Record<string, string> = { sim: "仿真执行器(sim)", external: "外部执行器(external)" };
export const CLOCK_TEXT: Record<string, string> = { realtime: "实时时钟", manual: "手动时钟" };
export const ARM_TEXT: Record<string, string> = { safe: "已收起", moving: "动作中", holding_safe: "持物安全位", extended: "伸出" };
export const LIGHT_TEXT: Record<string, string> = { blue: "蓝灯(待命)", green: "绿灯(正常)", amber: "黄灯(提醒)", red: "红灯(告警)" };
export const BAND_MODES: readonly (readonly [string, string])[] = [
  ["normal", "正常"], ["mild", "轻度异常"], ["urgent", "紧急"], ["brady", "心动过缓"], ["low_spo2", "血氧偏低"], ["critical_spo2", "血氧危险"],
  ["offline", "离线"], ["off_wrist", "未佩戴"], ["low_battery", "低电量"], ["invalid", "无效数据"], ["recover", "恢复正常"],
];
export const LLM_MODE_TEXT: Record<string, string> = { off: "关闭(off)", env: "env(读 .env 密钥)", mock: "mock(内置假模型)" };
/** state 里只有编号; 称呼在后端 core/layout(服务端模块, 页面不引入), 这里放一份看得懂的名字, 新增物品时按编号回退 */
export const ITEM_NAMES: Record<string, string> = { remote: "遥控器", cup: "小水杯", tissue_pack: "手帕纸" };
/** 服药计划可选的递送位(server/api/routes.ts: waypoint_id 只收 P2 / P3) */
export const MED_WAYPOINTS: readonly (readonly [string, string])[] = [["P2", "P2 沙发旁递送位"], ["P3", "P3 卧室服药提醒位"]];

// ---- 视图类型(只写用到的字段; 全部可选: 后端缺字段时按"没有"处理) ----
export interface Whoami { ok?: boolean; enforced?: boolean; role?: string; level?: number; capabilities?: Record<string, boolean | undefined> }
export interface TaskBrief { taskId: string; kind: string; status?: string; phase: string; elderId?: string | null; item?: string | null }
export interface ElderView {
  elderId: string; deviceId?: string; name?: string | null;
  bracelet?: { online?: boolean; wearing?: boolean | null; batteryPct?: number | null; hr?: number | null; spo2?: number | null; source?: string };
  health?: { state?: string; deviceIssue?: string | null; alertId?: string | null };
}
export interface AlertView { alertId: string; elderId: string | null; type: string; severity?: string; state: string; items?: string[]; hr?: number | null; spo2?: number | null; helpPhase?: string | null }
export interface CallView { callId: string; alertId: string | null; elderId: string | null; trigger: string; channels?: string[]; status: string; createdAt?: string }
export interface StateView {
  run?: number;
  clock?: { mode?: string; now?: string };
  robot?: {
    location?: string; pose?: { x?: number; y?: number; yawDeg?: number };
    arm?: string; holding?: string | null; tray?: string | null; batteryPct?: number | null; estop?: boolean; light?: string; navMode?: string;
    action?: { kind?: string; waypointId?: string | null; itemId?: string | null } | null;
  };
  activeTask?: TaskBrief | null;
  queue?: TaskBrief[];
  elders?: ElderView[];
  alerts?: AlertView[];
  emergencyCalls?: CallView[];
  medPending?: { taskId: string; elderId?: string; medName?: string; slot?: string; phase?: string }[];
  disclaimer?: string | null;
}
export interface VitalPoint { ts?: string; hr?: number | null; spo2?: number | null; battery?: number | null; linkState?: string; wearing?: boolean; level?: string }
export interface VitalsResp { ok?: boolean; items?: VitalPoint[] }

// ---- 小工具 ----
/** 不是数组的一律当空数组: 后端数据异常也只是一片空白分组, 不白屏 */
export function list<T>(v: T[] | null | undefined): T[] { return Array.isArray(v) ? v : []; }
/** 列表行: 再丢掉 null / 空值, 渲染每行时取字段才不会抛错 */
export function rows<T>(v: T[] | null | undefined): T[] { return list(v).filter((x): x is T => !!x); }
export const label = (map: Readonly<Record<string, string>>, key: unknown): string => (typeof key === "string" && (map[key] || key)) || "-";
export const itemName = (id: unknown): string => (typeof id === "string" && (ITEM_NAMES[id] || id)) || "-";
/** 后端时间有的给 ISO 字符串, 巡检报告里给毫秒数: 统一成 ISO 再交给公共库的 fmtTime / fmtDateTime */
export function toIso(v: unknown): string | null {
  if (typeof v === "number") return Number.isFinite(v) ? new Date(v).toISOString() : null;
  if (typeof v !== "string" || !v) return null;
  return /^\d+$/.test(v) ? new Date(Number(v)).toISOString() : v;
}
export const when = (v: unknown): string => fmtDateTime(toIso(v));
export const clock = (v: unknown): string => fmtTime(toIso(v));
// 401 / 403 既看业务 code, 也看 HTTP 状态(非 JSON 的 401 没有 code)
export const isDeniedCode = (code: string | undefined, status?: number): boolean => code === "unauthorized" || code === "forbidden" || status === 401 || status === 403;
/** n 为 null / undefined 时给 "-" */
export const num = (v: number | null | undefined, digits = 0): string => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "-");

export interface Slot<T> { item: T | null; note: { kind: "loading" | "blocked" | "error"; text: string } | null }
/** 把 useLive 里某一路径的数据与错误合成一个"槽位": 有数据 → item; 该路径出错 → 原因(401 / 403 记为 blocked); 都没有 → 加载中 */
export function slot<T>(resp: Json | undefined, error: LiveError | null, path: string): Slot<T> {
  if (resp && resp.ok) return { item: resp as T, note: null };
  if (error && error.path === path) {
    const reason = error.message ?? "没有收到有效回复";
    return { item: null, note: { kind: isDeniedCode(error.code, error.status) ? "blocked" : "error", text: reason } };
  }
  return { item: null, note: { kind: "loading", text: "正在加载…" } };
}

/** 公共库 api() 把非 JSON 响应截到 300 字; 取巡检报告 Markdown 这类整段文本时在这里自己带令牌取全文 */
export async function fetchText(path: string): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  let res: Response;
  try {
    const token = getToken();
    res = await fetch(`/api/${path}`, { headers: token ? { "x-api-key": token } : {}, cache: "no-store" });
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  if (!res.ok) {
    if ((res.headers.get("content-type") ?? "").includes("application/json")) {
      const j = (await res.json()) as Json;
      return { ok: false, message: String(j.message ?? `HTTP ${res.status}`) };
    }
    return { ok: false, message: (await res.text()).slice(0, 200) || `HTTP ${res.status}` };
  }
  return { ok: true, text: await res.text() };
}

// ---- 样式 ----
export const BTN = "inline-block rounded-lg border border-slate-400 bg-white px-3 py-1.5 text-base font-semibold text-slate-900 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400 disabled:cursor-not-allowed disabled:opacity-50";
export const BTN_PRIMARY = "inline-block rounded-lg bg-blue-700 px-4 py-1.5 text-base font-semibold text-white hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-300 disabled:cursor-not-allowed disabled:opacity-50";
export const BTN_DANGER = "inline-block rounded-lg bg-red-600 px-4 py-1.5 text-base font-semibold text-white hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-300 disabled:cursor-not-allowed disabled:opacity-50";
export const FIELD = "rounded-lg border border-slate-400 bg-white px-2 py-1 text-base text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400";
export const TABLE = "w-full border-collapse text-left text-base";
export const TH = "whitespace-nowrap border-b-2 border-slate-300 px-2 py-1.5 font-bold text-slate-700";
export const TD = "border-b border-slate-200 px-2 py-1.5 align-top";

export type Tone = "neutral" | "ok" | "amber" | "danger" | "info";
const PILL: Record<Tone, string> = {
  neutral: "bg-slate-200 text-slate-700", ok: "bg-green-100 text-green-800", amber: "bg-amber-100 text-amber-800",
  danger: "bg-red-100 text-red-700", info: "bg-blue-100 text-blue-800",
};
export function Pill({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-sm font-semibold ${PILL[tone]}`}>{children}</span>;
}

export function Card({ title, subtitle, children, className }: { title: string; subtitle?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-2xl border-2 border-slate-200 bg-white p-5 ${className ?? ""}`}>
      <h2 className="text-lg font-bold text-slate-800">{title}</h2>
      {subtitle && <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** 请求失败的原因(不白屏) */
export function Problem({ text }: { text: string }) {
  return <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900">{text}</p>;
}
export function Loading({ text = "正在加载…" }: { text?: string }) {
  return <p className="text-slate-500">{text}</p>;
}
export function Empty({ text = "暂无记录" }: { text?: string }) {
  return <p className="text-slate-400">{text}</p>;
}

// ---- 执行一个会改动后端的动作: 进行中禁用防连点, 成功 / 失败都记后端 message(最近 8 条, 新的在前) ----
export interface ActionOutcome { at: string; ok: boolean; label: string; text: string; extra?: string }
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<ActionOutcome[]>([]);
  const lock = useRef(false); // 事件回调里用: disabled 渲染出来之前的那一拍也挡住连点
  /** 返回后端响应(被连点挡掉时为 null)。api() 自己不抛错(网络错误也返回 ok: false), 这里再兜一层(响应不是合法 JSON 等); pick 从响应里摘一句补充说明 */
  const run = useCallback(async (label: string, path: string, body: unknown, okText: string, opts: ApiOptions = {}, pick?: (r: ApiResult) => string): Promise<ApiResult | null> => {
    if (lock.current) return null;
    lock.current = true;
    setBusy(true);
    let r: ApiResult;
    try { r = await api(path, body, opts); } catch (err) { r = { ok: false, code: "network_error", message: (err as Error).message }; }
    lock.current = false;
    setBusy(false);
    const outcome: ActionOutcome = {
      at: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      ok: !!r.ok, label,
      text: r.ok ? String(r.message ?? okText) : `失败: ${String(r.message ?? r.code ?? "后端没有说明原因")}`,
    };
    if (pick) outcome.extra = pick(r);
    setHistory((prev) => [outcome, ...prev].slice(0, 8));
    return r;
  }, []);
  return { busy, history, run, clear: () => setHistory([]) };
}

/** 最近一次动作的后端 message(成功绿 / 失败红) */
export function OutcomeView({ history }: { history: ActionOutcome[] }) {
  const last = history[0];
  if (!last) return null;
  return <p role={last.ok ? "status" : "alert"} className={`mt-3 rounded-lg px-3 py-2 ${last.ok ? "bg-green-100 text-green-900" : "bg-red-100 text-red-800"}`}>{last.label}: {last.text}{last.extra ? ` · ${last.extra}` : ""}</p>;
}

// ---- 内联 SVG 折线(不引入图表库) ----
export interface Point { t: number; v: number | null }
/** vitals 接口按 id 降序(最新在前), 折线要按时间正序; 时间解析不了就按序号排。读数 0 / null 当作缺测(断线) */
export function toSeries(items: VitalPoint[] | null | undefined, field: "hr" | "spo2"): Point[] {
  const rows = list(items).map((p, i) => {
    const t = p.ts == null ? NaN : Date.parse(String(p.ts));
    return { t: Number.isFinite(t) ? t : i, v: typeof p[field] === "number" && (p[field] as number) > 0 ? (p[field] as number) : null };
  });
  return rows.sort((a, b) => a.t - b.t);
}
const SW = 300, SH = 56, SPAD = 3;
/** domain: [下限, 上限] 的硬边界(心率 30–200, 血氧 70–100), 实际范围按数据收紧 */
export function Sparkline({ series, stroke, margin, cap }: { series: Point[]; stroke: string; margin: number; cap: [number, number] }) {
  const vs = series.filter((p): p is { t: number; v: number } => p.v != null);
  if (!vs.length) return <div className="flex h-14 items-center justify-center text-sm text-slate-400">这段时间没有读数</div>;
  const lo0 = Math.max(cap[0], Math.min(...vs.map((p) => p.v)) - margin);
  const hi0 = Math.min(cap[1], Math.max(...vs.map((p) => p.v)) + margin);
  const mid = (lo0 + hi0) / 2;
  const lo = hi0 - lo0 < 10 ? mid - 5 : lo0;
  const hi = hi0 - lo0 < 10 ? mid + 5 : hi0;
  const span = hi - lo;
  const t0 = series[0].t, t1 = series[series.length - 1].t;
  let d = "", pen = false;
  for (const p of series) {
    if (p.v == null) { pen = false; continue; }
    const x = t1 > t0 ? ((p.t - t0) / (t1 - t0)) * SW : SW / 2;
    const y = SH - SPAD - ((p.v - lo) / span) * (SH - 2 * SPAD);
    d += `${pen ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)} `;
    pen = true;
  }
  return (
    <svg viewBox={`0 0 ${SW} ${SH}`} preserveAspectRatio="none" className="h-14 w-full" role="img" aria-label="最近读数折线">
      <line x1={0} y1={SH - SPAD} x2={SW} y2={SH - SPAD} stroke="#e2e8f0" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      <path d={d.trim()} fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** 兜底: 渲染出错也不白屏 */
export class ConsoleBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="mt-6 rounded-2xl border-2 border-amber-400 bg-amber-50 p-6">
        <h2 className="text-xl font-bold text-amber-900">页面出了一点问题</h2>
        <p className="mt-1">控制台显示出错，机器人本身不受影响。请重新加载这一页。</p>
        <button type="button" className={`${BTN_PRIMARY} mt-4`} onClick={() => window.location.reload()}>重新加载</button>
      </div>
    );
  }
}

/** 401 / 403: 未登录或角色不足 → 去 /login, 登录后回到 /console */
export function LoginNeeded({ reason }: { reason?: string | null }) {
  return (
    <div className="mt-6 rounded-2xl border-2 border-slate-300 bg-white p-8 text-center">
      <h2 className="text-2xl font-bold">未登录或权限不足</h2>
      <p className="mt-2">控制台要用家属或更高角色的口令，登录后会自动回到这一页。</p>
      {reason && <p className="mt-1 text-slate-500">后端说明：{reason}</p>}
      <Link href="/login?next=/console" className={`${BTN_PRIMARY} mt-5`}>去登录</Link>
    </div>
  );
}
