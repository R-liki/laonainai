"use client";
// 通知记录页签: GET /api/notifications?show_names=1&run=all(5 s 轮询); 按级别配色(emergency 红 / warning 琥珀 / info 灰),
// 未读的给"标记已读"(POST /api/notifications/:id/read)。家属端只有最新 10 条的卡片, 这里是全部轮次的完整记录。
import { useState } from "react";
import { BTN, Loading, OutcomeView, Pill, Problem, Slot, Tone, AUDIENCE_TEXT, NOTE_LEVEL_TEXT, NOTE_STATUS_TEXT, clock, label, rows, useAction, when } from "./shared";

interface ProcessRecord { ts?: string | number; event?: string; label?: string }
export interface Note {
  id: string; ts?: string | number; audience?: string; level?: string; kind?: string; title: string; body?: string;
  elderId?: string | null; elderName?: string | null; deviceId?: string | null; relatedId?: string | null; status?: string;
  processingRecord?: ProcessRecord[] | null;
}
export interface NotesResp { ok?: boolean; items?: Note[] }
const LEVEL_STYLE: Record<string, { tone: Tone; frame: string }> = {
  emergency: { tone: "danger", frame: "border-red-400 bg-red-50" },
  warning: { tone: "amber", frame: "border-amber-300 bg-amber-50" },
  info: { tone: "neutral", frame: "border-slate-200 bg-white" },
};
const PAGE = 50;

export function Notes({ notes, names, refresh }: { notes: Slot<NotesResp>; names: Record<string, string>; refresh: () => Promise<void> }) {
  const { busy, history, run } = useAction();
  const [readIds, setReadIds] = useState<readonly string[]>([]); // 本页刚标记已读的: 立即按已读显示, 不等下一次轮询
  const [level, setLevel] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [limit, setLimit] = useState(PAGE);

  const markRead = async (id: string) => {
    const r = await run("标记已读", `notifications/${encodeURIComponent(id)}/read`, {}, "已读");
    if (r?.ok) { setReadIds((prev) => (prev.includes(id) ? prev : [id, ...prev])); void refresh(); }
  };

  // 后端状态优先; 只有后端仍是"未读"而本页刚标了已读时才按已读显示
  const all = rows(notes.item?.items).map((n) => ({ n, status: n.status ?? "sent" }));
  const effective = all.map(({ n, status }) => ({ n, status: readIds.includes(n.id) && status === "sent" ? "read" : status }));
  const filtered = effective.filter(({ n, status }) => (!level || n.level === level) && (!unreadOnly || status === "sent"));
  const unread = effective.filter(({ status }) => status === "sent").length;
  return (
    <section className="rounded-2xl border-2 border-slate-200 bg-white p-5">
      <h2 className="text-lg font-bold text-slate-800">通知记录（全部轮次）</h2>
      <p className="mt-0.5 text-sm text-slate-500">GET /api/notifications?show_names=1&amp;run=all · 每 5 秒刷新</p>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-base">
        <label htmlFor="note-level">级别</label>
        <select id="note-level" className="rounded-lg border border-slate-400 bg-white px-2 py-1" value={level} onChange={(e) => { setLevel(e.target.value); setLimit(PAGE); }}>
          <option value="">全部</option>
          {Object.entries(NOTE_LEVEL_TEXT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <label htmlFor="note-unread" className="flex items-center gap-2">
          <input id="note-unread" type="checkbox" checked={unreadOnly} onChange={(e) => { setUnreadOnly(e.target.checked); setLimit(PAGE); }} />
          只看未读
        </label>
        <span className="text-sm text-slate-500">共 {all.length} 条 · 未读 {unread} 条{filtered.length !== all.length ? ` · 筛选后 ${filtered.length} 条` : ""}</span>
      </div>
      <div className="mt-3">
        {notes.note ? (notes.note.kind === "loading" ? <Loading text={notes.note.text} /> : <Problem text={`通知读取失败: ${notes.note.text}`} />) : filtered.length === 0 ? (
          <p className="text-slate-400">暂无记录</p>
        ) : (
          <>
            <ul className="space-y-2">
              {filtered.slice(0, limit).map(({ n, status }, i) => {
                const style = LEVEL_STYLE[n.level ?? "info"] ?? LEVEL_STYLE.info;
                const who = n.elderName || (n.elderId ? names[n.elderId] : undefined) || n.elderId || null;
                const record = rows(n.processingRecord);
                return (
                  <li key={n.id ?? i} className={`rounded-xl border-2 p-3 ${style.frame}`}>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <Pill tone={style.tone}>{label(NOTE_LEVEL_TEXT, n.level)}</Pill>
                      <span className="whitespace-nowrap tabular-nums text-slate-500">{when(n.ts)}</span>
                      <b className="text-lg">{n.title}</b>
                      {who && <span>相关老人: {who}{n.elderId && who !== n.elderId ? `（${n.elderId}）` : ""}</span>}
                      <span className="text-slate-500">{label(AUDIENCE_TEXT, n.audience)}</span>
                      <Pill tone={status === "sent" ? "amber" : "neutral"}>{label(NOTE_STATUS_TEXT, status)}</Pill>
                      {status === "sent" && <button type="button" className={BTN} disabled={busy} onClick={() => void markRead(n.id)}>标记已读</button>}
                    </div>
                    {n.body && <p className="mt-1">{n.body}</p>}
                    {record.length > 0 && (
                      <details className="mt-1 text-sm text-slate-600">
                        <summary className="cursor-pointer">处理记录（{record.length} 条）</summary>
                        <ol className="ml-5 list-decimal">
                          {record.map((p, i) => <li key={i}>{clock(p.ts)} {p.label ?? p.event ?? "-"}</li>)}
                        </ol>
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
            {filtered.length > limit && (
              <button type="button" className={`${BTN} mt-3`} onClick={() => setLimit((v) => v + PAGE)}>显示更多（还有 {filtered.length - limit} 条）</button>
            )}
          </>
        )}
      </div>
      <OutcomeView history={history} />
    </section>
  );
}
