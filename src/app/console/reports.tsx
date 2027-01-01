"use client";
// 巡检报告页签: 报告列表(GET /api/patrol/reports?run=all, 5 s 轮询); 点行展开报告 Markdown(GET /api/patrol/reports/:id?format=md),
// <pre> 显示 + 下载链接(带令牌取全文后做成 Blob 地址; 直接链到接口在配置了令牌时会 401)。
import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { TD, TH, TABLE, REPORT_STATUS_TEXT, Loading, Pill, Problem, Slot, Tone, fetchText, label, list, num, rows, when } from "./shared";

interface Report {
  id: string; taskId: string; status: string; source: string; startedAt: number; endedAt: number; durationS: number;
  lapsRequested: number; lapsCompleted: number; targets: number; arrivals: number; avgArrivalErrorM: number | null; failedPoints: string[];
  retries: number; braceletOnlineRate: number | null; abnormalEvents: unknown[]; interrupted: number; resumed: number;
}
export interface ReportsResp { ok?: boolean; items?: Report[] }
type Open =
  | { id: string; status: "loading" }
  | { id: string; status: "error"; message: string }
  | { id: string; status: "ok"; report: Report; md: string; url: string | null };
const STATUS_TONE: Record<string, Tone> = { done: "ok", failed: "danger", cancelled: "neutral" };
const COLUMNS = 10;

function Markdown({ open }: { open: Open }) {
  if (open.status === "loading") return <Loading text="正在读取报告…" />;
  if (open.status === "error") return <Problem text={`报告读取失败: ${open.message}`} />;
  const r = open.report;
  return (
    <div>
      <p className="text-sm text-slate-600">
        数据来源: {r.source === "sim" ? "后端仿真执行器(非 Gazebo 实测)" : "外部执行器上报"} · 失败点: {list(r.failedPoints).join("、") || "无"}（重试 {r.retries} 次）· 手环在线率: {r.braceletOnlineRate == null ? "无数据" : `${(r.braceletOnlineRate * 100).toFixed(1)}%`} · 异常事件 {list(r.abnormalEvents).length} 条
        {open.url && <> · <a href={open.url} download={`巡检报告-${r.id}.md`} className="font-bold text-blue-700 underline">下载 Markdown(.md)</a></>}
      </p>
      <pre className="mt-2 max-h-[28rem] overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-sm leading-6">{open.md}</pre>
    </div>
  );
}

export function Reports({ reports }: { reports: Slot<ReportsResp> }) {
  const [open, setOpen] = useState<Open | null>(null);
  const want = useRef<string | null>(null); // 当前想展开的报告编号: 响应回来时用户已经换了行就丢弃
  const urlRef = useRef<string | null>(null); // 当前展开报告的 Blob 下载地址, 换报告 / 卸载时回收
  // 卸载时回收 Blob 地址
  useEffect(() => () => { if (urlRef.current !== null) URL.revokeObjectURL(urlRef.current); }, []);
  const dropUrl = () => { if (urlRef.current !== null) { URL.revokeObjectURL(urlRef.current); urlRef.current = null; } };
  const close = () => { want.current = null; dropUrl(); setOpen(null); };

  const toggle = async (r: Report) => {
    if (want.current === r.id) { close(); return; }
    want.current = r.id;
    dropUrl();
    setOpen({ id: r.id, status: "loading" });
    const res = await fetchText(`patrol/reports/${encodeURIComponent(r.id)}?format=md`);
    if (want.current !== r.id) return;
    if (!res.ok) { setOpen({ id: r.id, status: "error", message: res.message }); return; }
    let url: string | null = null;
    if (typeof URL.createObjectURL === "function") {
      url = URL.createObjectURL(new Blob([res.text], { type: "text/markdown;charset=utf-8" }));
      urlRef.current = url;
    }
    setOpen({ id: r.id, status: "ok", report: r, md: res.text, url });
  };
  const keyToggle = (e: KeyboardEvent<HTMLTableRowElement>, r: Report) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void toggle(r); } };

  const reportsRows = rows(reports.item?.items);
  return (
    <section className="rounded-2xl border-2 border-slate-200 bg-white p-5">
      <h2 className="text-lg font-bold text-slate-800">巡检报告（全部轮次）</h2>
      <p className="mt-0.5 text-sm text-slate-500">GET /api/patrol/reports?run=all · 每 5 秒刷新 · 点行查看 Markdown（?format=md）</p>
      <div className="mt-3 overflow-x-auto">
        {reports.note ? (reports.note.kind === "loading" ? <Loading text={reports.note.text} /> : <Problem text={`巡检报告读取失败: ${reports.note.text}`} />) : reportsRows.length === 0 ? (
          <p className="text-slate-400">暂无记录</p>
        ) : (
          <table className={TABLE}>
            <thead>
              <tr><th className={TH}>编号</th><th className={TH}>状态</th><th className={TH}>圈数(完成 / 要求)</th><th className={TH}>到达 / 目标</th><th className={TH}>平均到位误差</th><th className={TH}>用时</th><th className={TH}>告警打断 / 恢复</th><th className={TH}>数据来源</th><th className={TH}>开始时间</th><th className={TH}>失败点</th></tr>
            </thead>
            <tbody>
              {reportsRows.map((r, i) => {
                const isOpen = open?.id === r.id;
                return (
                  <Fragment key={r.id ?? i}>
                    <tr className="cursor-pointer hover:bg-slate-50 focus-visible:bg-blue-50" tabIndex={0} aria-expanded={isOpen} onClick={() => void toggle(r)} onKeyDown={(e) => keyToggle(e, r)}>
                      <td className={`${TD} font-mono text-xs text-slate-500`}>{r.id}</td>
                      <td className={TD}><Pill tone={STATUS_TONE[r.status] ?? "neutral"}>{label(REPORT_STATUS_TEXT, r.status)}</Pill></td>
                      <td className={`${TD} tabular-nums`}>{r.lapsCompleted} / {r.lapsRequested}</td>
                      <td className={`${TD} tabular-nums`}>{r.arrivals} / {r.targets}</td>
                      <td className={`${TD} tabular-nums`}>{r.avgArrivalErrorM == null ? "无数据" : `${num(r.avgArrivalErrorM, 3)} m`}</td>
                      <td className={`${TD} tabular-nums`}>{r.durationS} s</td>
                      <td className={`${TD} tabular-nums`}>{r.interrupted} / {r.resumed}</td>
                      <td className={TD}>{r.source === "sim" ? "仿真执行器" : "外部执行器"}</td>
                      <td className={`${TD} whitespace-nowrap`}>{when(r.startedAt)}</td>
                      <td className={TD}>{list(r.failedPoints).join("、") || "无"}</td>
                    </tr>
                    {isOpen && (
                      <tr><td colSpan={COLUMNS} className={`${TD} bg-slate-50`}>{open ? <Markdown open={open} /> : null}</td></tr>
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
