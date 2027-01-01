"use client";
// 任务历史页签: 任务表(GET /api/tasks?run=all, 5 s 轮询); 点行展开时间线(GET /api/tasks/:id, 展开时取一次, 可手动刷新)。
// 时间线里每条是 ts · event, detail 折叠成 JSON 小字; 具体含义在后端 core/engine.ts taskEvent / setPhase / finish。
import { Fragment, useRef, useState, type KeyboardEvent } from "react";
import { api } from "@/app/lib/api";
import { BTN, KIND_TEXT, PHASE_TEXT, TD, TH, TABLE, TASK_EVENT_TEXT, TASK_STATUS_TEXT, Loading, Pill, Problem, Slot, Tone, label, rows, when } from "./shared";

const STATUS_TONE: Record<string, Tone> = { done: "ok", failed: "danger", cancelled: "neutral", running: "info", queued: "neutral", suspended: "amber" };
/** 任务结果里的英文代码换成中文, 其余(本来就是中文的)原样显示 */
const RESULT_TEXT: Record<string, string> = { delivered: "已送达", delivered_waiting_pickup: "已送达, 等待取走", confirmed: "已确认服药", escalated: "已升级通知家属", refused: "拒服", user_rejected: "用户拒绝(不是这个物品)" };

export interface TaskRow { taskId: string; kind: string; state: string; phase: string; createdAt?: string | null; startedAt?: string | null; finishedAt?: string | null; result?: string | null; retryCount?: number | null }
export interface TasksResp { ok?: boolean; items?: TaskRow[] }
interface TimelineEntry { ts?: string | number; event: string; detail?: Record<string, unknown> }
type Detail =
  | { id: string; status: "loading" }
  | { id: string; status: "error"; message: string }
  | { id: string; status: "ok"; timeline: TimelineEntry[] };

/** 一条时间线事件的中文说明 */
function entryText(ev: TimelineEntry): string {
  const d = ev.detail ?? {};
  const ph = (v: unknown) => label(PHASE_TEXT, v);
  switch (ev.event) {
    case "created": return `创建任务（${label(KIND_TEXT, d.kind)}${typeof d.priority === "number" ? `, 优先级 ${String(d.priority)}` : ""}）`;
    case "phase": return `进入阶段: ${ph(d.phase)}`;
    case "started": return `开始执行${d.checkpoint != null ? `（从 ${ph(d.checkpoint)} 起）` : ""}`;
    case "resumed": return `恢复执行${d.checkpoint != null ? `（断点 ${ph(d.checkpoint)}）` : ""}`;
    case "suspended": return `被挂起${d.checkpoint != null ? `（断点 ${ph(d.checkpoint)}）` : ""}${d.holding != null ? `, 手持 ${String(d.holding)}` : ""}${d.tray != null ? `, 托盘 ${String(d.tray)}` : ""}`;
    case "reminded_again": return "再次提醒服药";
    case "grasp_done": return `抓取完成${typeof d.graspMs === "number" ? `（${String(d.graspMs)} ms` : ""}${typeof d.retries === "number" ? `, 重试 ${String(d.retries)} 次` : ""}）`;
    case "done": case "failed": case "cancelled": return `${label(TASK_STATUS_TEXT, ev.event)}${d.result != null ? `: ${RESULT_TEXT[String(d.result)] ?? String(d.result)}` : ""}`;
    default: return ev.event;
  }
}

function Timeline({ detail, onReload }: { detail: Detail; onReload: () => void }) {
  if (detail.status === "loading") return <Loading text="正在读取时间线…" />;
  if (detail.status === "error") return <Problem text={`时间线读取失败: ${detail.message}`} />;
  return (
    <div>
      <ol className="space-y-1">
        {detail.timeline.map((ev, i) => {
          const d = ev.detail ?? {};
          const hasDetail = Object.keys(d).length > 0;
          return (
            <li key={ev.ts != null ? String(ev.ts) + i : i} className="flex flex-wrap items-baseline gap-x-3 py-0.5">
              <span className="whitespace-nowrap tabular-nums text-slate-500">{when(ev.ts)}</span>
              <Pill tone="neutral">{label(TASK_EVENT_TEXT, ev.event)}</Pill>
              <span>{entryText(ev)}</span>
              {hasDetail && (
                <details className="text-xs text-slate-500">
                  <summary className="cursor-pointer">detail</summary>
                  <pre className="whitespace-pre-wrap">{JSON.stringify(d, null, 1)}</pre>
                </details>
              )}
            </li>
          );
        })}
        {detail.timeline.length === 0 && <li className="text-slate-400">暂无记录</li>}
      </ol>
      <button type="button" className={`${BTN} mt-2 text-sm`} onClick={onReload}>刷新时间线</button>
    </div>
  );
}

export function Tasks({ tasks }: { tasks: Slot<TasksResp> }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const want = useRef<string | null>(null); // 当前想展开的任务编号: 响应回来时用户已经换了行就丢弃, 不覆盖新的行
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("");

  const load = async (id: string) => {
    want.current = id;
    setExpanded(id);
    setDetail({ id, status: "loading" });
    let next: Detail;
    try {
      const r = await api(`tasks/${encodeURIComponent(id)}`);
      next = r.ok ? { id, status: "ok", timeline: rows(r.timeline) } : { id, status: "error", message: String(r.message ?? r.code ?? "后端没有说明原因") };
    } catch (err) {
      next = { id, status: "error", message: (err as Error).message }; // api() 自己不抛错, 这里兜响应不是合法 JSON 等情况
    }
    if (want.current === id) setDetail(next);
  };
  const toggle = (id: string) => {
    if (want.current === id) { want.current = null; setExpanded(null); setDetail(null); return; }
    void load(id);
  };
  const keyToggle = (e: KeyboardEvent<HTMLTableRowElement>, id: string) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(id); } };

  const all = rows(tasks.item?.items);
  const filtered = all.filter((t) => (!kind || t.kind === kind) && (!status || t.state === status));
  const COLUMNS = 8;
  return (
    <section className="rounded-2xl border-2 border-slate-200 bg-white p-5">
      <h2 className="text-lg font-bold text-slate-800">任务历史（全部轮次）</h2>
      <p className="mt-0.5 text-sm text-slate-500">GET /api/tasks?run=all · 每 5 秒刷新 · 点行展开时间线（GET /api/tasks/:id）</p>
      <div className="mt-3 flex flex-wrap items-center gap-3 text-base">
        <label htmlFor="task-kind">类型</label>
        <select id="task-kind" className="rounded-lg border border-slate-400 bg-white px-2 py-1" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">全部</option>
          {Object.entries(KIND_TEXT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <label htmlFor="task-status">状态</label>
        <select id="task-status" className="rounded-lg border border-slate-400 bg-white px-2 py-1" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">全部</option>
          {Object.entries(TASK_STATUS_TEXT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <span className="text-sm text-slate-500">共 {all.length} 条{kind || status ? `，筛选后 ${filtered.length} 条` : ""}</span>
      </div>
      <div className="mt-3 overflow-x-auto">
        {tasks.note ? (tasks.note.kind === "loading" ? <Loading text={tasks.note.text} /> : <Problem text={`任务读取失败: ${tasks.note.text}`} />) : filtered.length === 0 ? (
          <p className="text-slate-400">暂无记录</p>
        ) : (
          <table className={TABLE}>
            <thead><tr><th className={TH}>编号</th><th className={TH}>类型</th><th className={TH}>状态</th><th className={TH}>阶段</th><th className={TH}>创建时间</th><th className={TH}>结束时间</th><th className={TH}>结果</th><th className={TH}>重试次数</th></tr></thead>
            <tbody>
              {filtered.map((t, i) => {
                const open = expanded === t.taskId;
                return (
                  <Fragment key={t.taskId ?? i}>
                    <tr className="cursor-pointer hover:bg-slate-50 focus-visible:bg-blue-50" tabIndex={0} aria-expanded={open} onClick={() => toggle(t.taskId)} onKeyDown={(e) => keyToggle(e, t.taskId)}>
                      <td className={`${TD} font-mono text-xs text-slate-500`}>{t.taskId}</td>
                      <td className={TD}>{label(KIND_TEXT, t.kind)}</td>
                      <td className={TD}><Pill tone={STATUS_TONE[t.state] ?? "neutral"}>{label(TASK_STATUS_TEXT, t.state)}</Pill></td>
                      <td className={TD}>{label(PHASE_TEXT, t.phase)}</td>
                      <td className={`${TD} whitespace-nowrap`}>{when(t.createdAt)}</td>
                      <td className={`${TD} whitespace-nowrap`}>{when(t.finishedAt)}</td>
                      <td className={TD}>{t.result == null ? "-" : (RESULT_TEXT[t.result] ?? t.result)}</td>
                      <td className={`${TD} tabular-nums`}>{t.retryCount ?? 0}</td>
                    </tr>
                    {open && (
                      <tr>
                        <td colSpan={COLUMNS} className={`${TD} bg-slate-50`}>
                          {detail && detail.id === t.taskId ? <Timeline detail={detail} onReload={() => void load(t.taskId)} /> : null}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
