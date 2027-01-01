"use client";
// 总览页签: 两位老人的实时心率 / 血氧(来自 /api/state, 1 s) + 最近 60 个原始读数的两条折线(/api/vitals, 1 s; 家属 403 → 提示需要护理权限)、
// 机器人卡片、紧急呼叫摘要行(横幅与处理按钮在 /family, 这里只给一行 + 链接)、当日摘要(/api/summary)与本轮实测指标(/api/metrics), 5 s 轮询。
import Link from "next/link";
import type { ReactNode } from "react";
import {
  ALERT_STATE_TEXT, ARM_TEXT, CALL_STATUS_TEXT, CLOCK_TEXT, DEVICE_ISSUE_TEXT, ELDERS, KIND_TEXT, LIGHT_TEXT, MONITOR_STATE_TEXT, NAV_MODE_TEXT, PHASE_TEXT,
  TASK_STATUS_TEXT, TRIGGER_TEXT, Card, Loading, Pill, Problem, Sparkline, itemName, label, list, rows, toSeries, when,
} from "./shared";
import type { AlertView, CallView, ElderView, Slot, StateView, TaskBrief, Tone, VitalsResp } from "./shared";

const DISCLAIMER = "仅提醒、确认与通知, 不构成医疗诊断; 阈值为演示参数。";

export interface SummaryElder { elderId: string; medReminders?: number; medConfirmed?: number; medNeedFollowUp?: number; vitalAlerts?: number; openAlerts?: number; text?: string }
/** GET /api/summary: 只汇总本轮数据库记录 */
export interface Summary { run?: number; text?: string; elders?: SummaryElder[]; helpCalls?: number; unreadNotifications?: number; patrols?: number; fetches?: number }
/** 实测指标(GET /api/metrics): 没有样本时 value 是字符串"待测", 有样本时是数字 */
export interface Metric { value: number | string; ok?: number; n?: number }
export interface Metrics {
  scope?: string; source?: string;
  patrolReachRate?: Metric; patrolAvgArrivalErrorM?: Metric; fetchDeliverRate?: Metric; emergencyStopLatencyMsMax?: Metric;
  alerts?: { total?: number; confirmed?: number; escalated?: number; helpCalls?: number };
  med?: Record<string, number>; suspensions?: number;
}

interface Props {
  state: StateView | undefined;
  /** 每台手环的原始读数(按设备编号) */
  vitals: Record<string, Slot<VitalsResp> | undefined>;
  summary: Slot<Summary>;
  metrics: Slot<Metrics>;
}

type NameOf = (id: string | null | undefined) => string;

/** 当前告警状态文字: 有未结束的健康告警 → 告警内容与阶段; 其次设备问题; 其次"读数偏离" */
function elderStatus(elder: ElderView, alerts: AlertView[]): { tone: Tone; text: string } {
  const a = alerts.find((x) => x?.elderId === elder.elderId);
  if (a) {
    const what = a.type === "call_help" ? "呼叫帮助" : `读数异常${a.severity ? `(${a.severity === "urgent" ? "紧急" : "轻度"})` : ""}`;
    const stage = `${label(ALERT_STATE_TEXT, a.state)}${a.helpPhase === "countdown" ? "（拨号倒计时中）" : ""}`;
    return { tone: "danger", text: `${what}: ${list(a.items).join("、") || "见家属端"} · ${stage}` };
  }
  const issue = elder.health?.deviceIssue;
  if (issue) return { tone: "amber", text: `设备问题: ${label(DEVICE_ISSUE_TEXT, issue)}（不代表发病）` };
  if (elder.health?.state === "alert") return { tone: "danger", text: MONITOR_STATE_TEXT.alert };
  if (elder.health?.state === "warn") return { tone: "amber", text: MONITOR_STATE_TEXT.warn };
  if (elder.bracelet?.online === false) return { tone: "amber", text: "手环离线, 暂无读数" };
  return { tone: "ok", text: MONITOR_STATE_TEXT.normal };
}

function SparkCard({ title, unit, series, stroke, margin, cap, note }: { title: string; unit: string; series: ReturnType<typeof toSeries>; stroke: string; margin: number; cap: [number, number]; note: Slot<VitalsResp>["note"] }) {
  const vals = series.flatMap((p) => (p.v == null ? [] : [p.v]));
  const last = vals.at(-1);
  return (
    <div className="rounded-xl border border-slate-200 bg-white/70 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-1 text-sm text-slate-600">
        <b>{title}</b>
        <span className="tabular-nums">最近 {last != null ? `${last}${unit}` : "-"} · {vals.length} 点{vals.length ? ` · 区间 ${Math.min(...vals)}–${Math.max(...vals)}` : ""}</span>
      </div>
      {note ? (
        note.kind === "loading" ? <Loading text={note.text} /> : note.kind === "blocked"
          ? <p className="flex h-14 items-center text-amber-800">原始读数需要护理权限{note.text ? `（后端：${note.text}）` : ""}</p>
          : <Problem text={`原始读数读取失败: ${note.text}`} />
      ) : (
        <Sparkline series={series} stroke={stroke} margin={margin} cap={cap} />
      )}
    </div>
  );
}

function ElderCard({ elder, alerts, nameOf, vit }: { elder: ElderView; alerts: AlertView[]; nameOf: NameOf; vit: Slot<VitalsResp> | undefined }) {
  const status = elderStatus(elder, alerts);
  const b = elder.bracelet;
  const frame = status.tone === "danger" ? "border-red-400 bg-red-50" : status.tone === "amber" ? "border-amber-300 bg-amber-50" : "border-slate-200 bg-white";
  const note = vit?.note ?? null;
  return (
    <section className={`rounded-2xl border-2 p-5 ${frame}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xl font-bold">{elder.name || elder.elderId} <span className="text-base font-normal text-slate-500">({elder.elderId})</span></h3>
        <span className="flex flex-wrap gap-1">
          <Pill tone={b?.online ? "ok" : "neutral"}>{b?.online ? "手环在线" : "手环离线"}</Pill>
          <Pill tone={b?.batteryPct != null && b.batteryPct <= 20 ? "amber" : "neutral"}>电量 {b?.batteryPct != null ? `${b.batteryPct}%` : "-"}</Pill>
          {b?.wearing === false && <Pill tone="amber">未佩戴</Pill>}
        </span>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-10 gap-y-1 text-4xl font-semibold tabular-nums">
        <span>心率 <span className="text-red-600">{b?.hr ?? "-"}</span><span className="text-base font-normal text-slate-500"> 次/分</span></span>
        <span>血氧 <span className="text-blue-700">{b?.spo2 ?? "-"}</span><span className="text-base font-normal text-slate-500"> %</span></span>
      </div>
      <p className="mt-2"><Pill tone={status.tone}>状态</Pill> {status.text}</p>
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        <SparkCard title="心率" unit=" 次/分" series={toSeries(vit?.item?.items, "hr")} stroke="#dc2626" margin={12} cap={[30, 200]} note={note} />
        <SparkCard title="血氧" unit=" %" series={toSeries(vit?.item?.items, "spo2")} stroke="#1d4ed8" margin={3} cap={[70, 100]} note={note} />
      </div>
    </section>
  );
}

/** 紧急呼叫摘要行: 有拨号中的呼叫 → 红字 + 去家属端; 横幅、拨打 120、停止呼叫都在 /family */
function EmergencyLine({ active, asking, nameOf }: { active: CallView[]; asking: AlertView[]; nameOf: NameOf }) {
  if (active.length) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border-2 border-red-500 bg-red-50 p-3 text-red-700">
        <b className="text-lg">有 {active.length} 条紧急呼叫正在进行：</b>
        <span>{active.map((c) => `${nameOf(c.elderId)}（${label(TRIGGER_TEXT, c.trigger)} · ${label(CALL_STATUS_TEXT, c.status)}）`).join("；")}</span>
        <Link href="/family" className="font-bold underline">去家属端处理（拨打 120 / 停止呼叫）</Link>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-slate-200 bg-white p-3 text-slate-700">
      <span>当前没有进行中的紧急呼叫。</span>
      {asking.length > 0 && <span className="text-amber-700">机器人正在询问 {asking.map((a) => nameOf(a.elderId)).join("、")} 是否需要联系家属（{asking.length} 条询问中，沉默超时才拨号）。</span>}
      <Link href="/family" className="underline">呼叫记录与通知 → 家属端</Link>
    </div>
  );
}

function RobotCard({ state, nameOf }: { state: StateView | undefined; nameOf: NameOf }) {
  const r = state?.robot;
  const manual = state?.clock?.mode === "manual";
  const taskText = (t: TaskBrief) => `${label(KIND_TEXT, t.kind)} · ${label(PHASE_TEXT, t.phase)}${t.elderId ? ` · ${nameOf(t.elderId)}` : ""}${t.item ? ` · ${itemName(t.item)}` : ""}${t.status && t.status !== "running" ? `（${label(TASK_STATUS_TEXT, t.status)}）` : ""}`;
  const row = (k: string, v: ReactNode) => (
    <div className="flex gap-2 py-0.5"><span className="w-20 shrink-0 text-slate-500">{k}</span><span className="min-w-0">{v}</span></div>
  );
  const queue = rows(state?.queue);
  return (
    <Card title="机器人" subtitle={`第 ${state?.run ?? "-"} 轮演示 · 执行器与任务来自 /api/state`}>
      {row("位置", <>{r?.location ?? "-"}{r?.pose ? <span className="text-slate-500">（x {r.pose.x}, y {r.pose.y}, 朝向 {r.pose.yawDeg}°）</span> : null}</>)}
      {row("电量", <span className={r?.batteryPct != null && r.batteryPct <= 20 ? "font-bold text-amber-700" : undefined}>{r?.batteryPct != null ? `${r.batteryPct}%` : "-"}</span>)}
      {row("急停", <Pill tone={r?.estop ? "danger" : "ok"}>{r ? (r.estop ? "急停中" : "正常") : "-"}</Pill>)}
      {row("执行器", <>{label(NAV_MODE_TEXT, r?.navMode)} · {label(CLOCK_TEXT, state?.clock?.mode)}{manual ? `（仿真时间 ${when(state?.clock?.now)}）` : ""}</>)}
      {row("机械臂", <>{label(ARM_TEXT, r?.arm)}{r?.holding ? ` · 手持 ${itemName(r.holding)}` : ""} · 托盘{r?.tray ? ` ${itemName(r.tray)}` : "空"}{r?.action ? ` · 动作 ${r.action.kind}${r.action.waypointId ? ` → ${r.action.waypointId}` : ""}` : ""}</>)}
      {row("灯光", label(LIGHT_TEXT, r?.light))}
      {row("当前任务", state?.activeTask ? taskText(state.activeTask) : "无（待命）")}
      {row("队列", queue.length ? <ul className="list-disc pl-5">{queue.map((t) => <li key={t.taskId}>{taskText(t)}</li>)}</ul> : "空")}
    </Card>
  );
}

function SummaryCard({ summary, nameOf }: { summary: Slot<Summary>; nameOf: NameOf }) {
  const s = summary.item;
  const elders = rows(s?.elders);
  return (
    <Card title="当日摘要（本轮记录）" subtitle="/api/summary 只汇总本轮的提醒与通知记录，不是医学判断">
      {summary.note ? (summary.note.kind === "loading" ? <Loading text={summary.note.text} /> : <Problem text={`摘要读取失败: ${summary.note.text}`} />) : (
        <>
          <p>{s?.text || "暂无摘要"}</p>
          {elders.length > 0 && (
            <ul className="mt-2 space-y-1 text-slate-700">
              {elders.map((e) => <li key={e.elderId}><b>{nameOf(e.elderId)}</b>：{e.text ? e.text.replace(/^[^:]*:\s*/, "") : "-"}{e.openAlerts ? <span className="text-red-700">（{e.openAlerts} 条尚未恢复）</span> : null}</li>)}
            </ul>
          )}
          <p className="mt-2 text-sm text-slate-500">呼叫帮助 {s?.helpCalls ?? 0} 次 · 未读通知 {s?.unreadNotifications ?? 0} 条 · 巡检 {s?.patrols ?? 0} 次 · 取物送达 {s?.fetches ?? 0} 次</p>
        </>
      )}
    </Card>
  );
}

/** 比率: value 可能是数字, 也可能是"待测"(没有样本) */
const rateText = (x: Metric | undefined, unit = "%") => (typeof x?.value === "number" ? `${(x.value * 100).toFixed(1)}${unit}（${x.ok ?? 0} / ${x.n ?? 0}）` : `待测（${x?.ok ?? 0} / ${x?.n ?? 0}）`);
const plainText = (x: Metric | undefined, unit: string) => (typeof x?.value === "number" ? `${x.value} ${unit}（${x.n ?? 0} 次）` : `待测（${x?.n ?? 0} 次）`);

function MetricsCard({ metrics }: { metrics: Slot<Metrics> }) {
  const m = metrics.item;
  const med = m?.med ?? {};
  const rows: [string, string][] = m ? [
    ["巡检到点率", rateText(m.patrolReachRate)],
    ["巡检平均到位误差", plainText(m.patrolAvgArrivalErrorM, "m")],
    ["取物送达率", rateText(m.fetchDeliverRate)],
    ["急停响应最大延迟", plainText(m.emergencyStopLatencyMsMax, "ms")],
    ["健康告警 / 已确认 / 已升级 / 呼叫帮助", `${m.alerts?.total ?? 0} / ${m.alerts?.confirmed ?? 0} / ${m.alerts?.escalated ?? 0} / ${m.alerts?.helpCalls ?? 0}`],
    ["服药: 确认 / 升级 / 拒服 / 未送达", `${med.confirmed ?? 0} / ${med.escalated ?? 0} / ${med.refused ?? 0} / ${med.not_delivered ?? 0}`],
    ["任务被挂起次数", String(m.suspensions ?? 0)],
  ] : [];
  return (
    <Card title="本轮实测指标（仿真）" subtitle={`GET /api/metrics${m?.scope ? ` · 范围 ${m.scope}` : ""}`}>
      {metrics.note ? (metrics.note.kind === "loading" ? <Loading text={metrics.note.text} /> : <Problem text={`指标读取失败: ${metrics.note.text}`} />) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-base sm:grid-cols-2 sm:gap-x-10">
            {rows.map(([k, v]) => (<div key={k} className="contents"><dt className="text-slate-500">{k}</dt><dd className="tabular-nums">{v}</dd></div>))}
          </dl>
          {m?.source && <p className="mt-2 text-xs text-slate-500">{m.source}</p>}
        </>
      )}
    </Card>
  );
}

export function Overview({ state, vitals, summary, metrics }: Props) {
  const elders = rows(state?.elders).filter((e) => typeof e.elderId === "string" && !!e.elderId);
  const alerts = rows(state?.alerts);
  const calls = rows(state?.emergencyCalls);
  const nameOf: NameOf = (id) => elders.find((x) => x?.elderId === id)?.name || id || "未指定老人";
  // state 还没到或后端没给 elders: 先按两个固定编号摆卡片(读数显示"-")
  const cards: ElderView[] = elders.length ? elders : ELDERS.map((id) => ({ elderId: id }));
  return (
    <div className="space-y-4">
      <EmergencyLine active={calls.filter((c) => c?.status === "triggered")} asking={alerts.filter((a) => a?.state === "pending_confirm")} nameOf={nameOf} />
      {!state && <Loading text="正在连接机器人（读数每秒刷新）…" />}
      <section className="grid gap-4 lg:grid-cols-2">
        {cards.map((e) => <ElderCard key={e.elderId} elder={e} alerts={alerts} nameOf={nameOf} vit={vitals[e.deviceId ?? e.elderId]} />)}
      </section>
      <section className="grid gap-4 lg:grid-cols-2">
        <RobotCard state={state} nameOf={nameOf} />
        <SummaryCard summary={summary} nameOf={nameOf} />
      </section>
      <MetricsCard metrics={metrics} />
      <p className="text-center text-slate-500">{state?.disclaimer || DISCLAIMER}</p>
    </div>
  );
}
