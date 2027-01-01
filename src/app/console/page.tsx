"use client";
// 颐护智伴 · 护理 / 管理控制台(M6): 总览 / 服药记录 / 任务历史 / 巡检报告 / 通知记录 / 演示控制台。
// 纯客户端; 页内 state 切页签, 并同步到地址栏锚点(#overview 等), 刷新后保持在原页签。
// 数据: /api/state 与 /api/vitals 用 useLive(1 s 轮询 + SSE 事件即时刷新); 列表类数据(任务 / 服药 / 报告 / 通知 / 摘要 / LLM 状态)只拉当前页签用到的, 5 s 轮询。
// 401 / 403(未登录或角色不足) → 整页引导去 /login?next=/console; 家属看不到原始读数(vitals 403)只影响折线, 不算整页无权。
// 本页只做查看与演示操作: 紧急横幅 / 询问倒计时 / 屏幕镜像 / 呼叫与通知卡片 / 老人回答在 /family、/screen 已有, 这里用一行摘要 + 链接。
import { useEffect, useState } from "react";
import { Nav } from "@/app/lib/Nav";
import type { LiveError } from "@/app/lib/useLive";
import { useLive } from "@/app/lib/useLive";
import { DemoConsole, type LlmStatus } from "./demo";
import { Meds, type ConfigResp, type MedLogsResp } from "./meds";
import { Notes, type NotesResp } from "./notifications";
import { Overview, type Metrics, type Summary } from "./overview";
import { Reports, type ReportsResp } from "./reports";
import { BTN, ELDERS, LIST, ROLE_TEXT, STATE_PATH, TABS, TAB_PATHS, VITALS, ConsoleBoundary, LoginNeeded, Pill, isDeniedCode, label, rows, slot } from "./shared";
import type { ListPath, Slot, StateView, TabId, VitalsResp, Whoami } from "./shared";
import { Tasks, type TasksResp } from "./tasks";

const FAST_ALL = [STATE_PATH, VITALS.A01, VITALS.A02] as const;
const FAST_STATE = [STATE_PATH] as const;
const WHO_OPTS = { intervalMs: 10_000, sse: false } as const;
const LIST_OPTS = { intervalMs: 5000, sse: false } as const;

/** 地址栏锚点 → 页签; 不认识的一律回总览 */
function tabFromHash(): TabId {
  const h = window.location.hash.replace(/^#/, "");
  return TABS.find(([id]) => id === h)?.[0] ?? "overview";
}

function StatusBar({ connected, problem, whoProblem, me, onRefresh }: { connected: boolean; problem: string | null; whoProblem: string | null; me: Whoami | null; onRefresh: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-base">
      <Pill tone={connected ? "ok" : "neutral"}>{connected ? "实时推送已连接" : "轮询中（每秒）"}</Pill>
      <span className="text-sm text-slate-500">总览每秒刷新 · 列表每 5 秒刷新</span>
      {me && (
        <span>当前角色：<b>{label(ROLE_TEXT, me.role)}</b>{me.enforced === false ? <span className="text-slate-500">（演示模式：未配置访问口令）</span> : null}</span>
      )}
      {problem && <span role="alert" className="text-red-700">总览读取失败：{problem}（显示上一次的数据，自动重试）</span>}
      {whoProblem && <span role="alert" className="text-amber-700">登录状态获取失败：{whoProblem}</span>}
      <button type="button" className={BTN} onClick={onRefresh}>刷新</button>
    </div>
  );
}

export default function ConsolePage() {
  const [tab, setTab] = useState<TabId>("overview");
  // 页签跟随地址栏锚点(刷新 / 手输 #tasks / 站内链接); 初值延后一个宏任务再读, 不在 effect 里同步 setState
  useEffect(() => {
    const apply = () => setTab(tabFromHash());
    const first = setTimeout(apply, 0);
    window.addEventListener("hashchange", apply);
    return () => { clearTimeout(first); window.removeEventListener("hashchange", apply); };
  }, []);
  // replaceState 不产生历史条目、不触发 hashchange, 也不会让 Next 重新导航
  const pick = (id: TabId) => { setTab(id); window.history.replaceState(null, "", `#${id}`); };

  // 登录状态: 10 s 轮询(Whoami 是公开接口, 未登录也返回 200 + anonymous)
  const who = useLive(["whoami"] as const, WHO_OPTS);
  const whoRaw = who.data.whoami;
  const me: Whoami | null = whoRaw && whoRaw.ok ? (whoRaw as Whoami) : null;
  // 原始读数要护理及以上(vitals 是 caregiver 级): 角色明确不够时不发这条请求(免得每秒一个 403); 拿不到 whoami 时照发, 由后端裁决
  const rawAllowed = me ? me.capabilities?.rawVitals !== false : true;
  // 新增 / 修改服药计划要护理及以上(PUT /api/med/schedules 是 caregiver 级): 与 rawVitals 同一门槛
  const canEditSchedules = me ? (me.capabilities ? me.capabilities.rawVitals !== false : typeof me.level === "number" ? me.level >= 2 : true) : true;

  const live = useLive(rawAllowed ? FAST_ALL : FAST_STATE);
  const lists = useLive(TAB_PATHS[tab], LIST_OPTS);
  const refreshAll = async () => { await Promise.all([live.refresh(), lists.refresh()]); };

  // 整页无权只看 state 这一条: state 在路径数组第一位, 它失败时 useLive 的 error 就是它的(见 useLive 的 err ??=)
  const stateError: LiveError | null = live.error?.path === STATE_PATH ? live.error : null;
  const denied = !!stateError && isDeniedCode(stateError.code, stateError.status);
  const state = live.data[STATE_PATH] as StateView | undefined;
  const elders = rows(state?.elders);
  const names: Record<string, string> = Object.fromEntries(elders.flatMap((e) => (typeof e.elderId === "string" && e.elderId && typeof e.name === "string" && e.name ? [[e.elderId, e.name] as [string, string]] : [])));
  const elderOrId = (id: string) => (id in names && names[id]) || id;
  const vitalsOf = (id: keyof typeof VITALS): Slot<VitalsResp> => {
    if (!rawAllowed) return { item: null, note: { kind: "blocked", text: "当前角色不可见" } };
    return slot<VitalsResp>(live.data[VITALS[id]], live.error, VITALS[id]);
  };
  const vitals: Record<string, Slot<VitalsResp> | undefined> = { A01: vitalsOf("A01"), A02: vitalsOf("A02") };
  const slotOf = <T,>(path: ListPath): Slot<T> => slot<T>(lists.data[path], lists.error, path);
  const roleText = me ? label(ROLE_TEXT, me.role) : "未知";
  const whoProblem = who.error ? who.error.message ?? "没有收到有效回复" : null;

  return (
    <main className="mx-auto max-w-6xl px-4 py-6 text-slate-900">
      <Nav title="颐护智伴 · 控制台" back="/family" />
      <ConsoleBoundary>
        {denied ? (
          <LoginNeeded reason={stateError?.message} />
        ) : (
          <div className="space-y-4">
            <StatusBar connected={live.connected} problem={stateError ? stateError.message ?? "没有收到有效回复" : null} whoProblem={whoProblem} me={me} onRefresh={() => void refreshAll()} />
            <nav role="tablist" aria-label="控制台页签" className="flex flex-wrap gap-2 border-b border-slate-300 pb-3">
              {TABS.map(([id, title]) => (
                <button key={id} type="button" role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`}
                  className={`rounded-lg px-4 py-2 text-lg font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400 ${tab === id ? "bg-blue-700 text-white" : "bg-white text-slate-700 hover:bg-slate-100"}`}
                  onClick={() => pick(id)}>
                  {title}{id === "demo" && me && me.capabilities?.admin !== true ? <span className="text-sm font-normal">（需管理员）</span> : null}
                </button>
              ))}
            </nav>
            <div role="tabpanel" id={`panel-${tab}`} aria-label={TABS.find(([id]) => id === tab)?.[1] ?? tab}>
              {tab === "overview" && <Overview state={state} vitals={vitals} summary={slotOf<Summary>(LIST.summary)} metrics={slotOf<Metrics>(LIST.metrics)} />}
              {tab === "meds" && <Meds config={slotOf<ConfigResp>(LIST.config)} logs={slotOf<MedLogsResp>(LIST.medLogs)} names={names} canEdit={canEditSchedules} roleText={roleText} refresh={lists.refresh} />}
              {tab === "tasks" && <Tasks tasks={slotOf<TasksResp>(LIST.tasks)} />}
              {tab === "reports" && <Reports reports={slotOf<ReportsResp>(LIST.reports)} />}
              {tab === "notes" && <Notes notes={slotOf<NotesResp>(LIST.notes)} names={names} refresh={lists.refresh} />}
              {tab === "demo" && (
                <DemoConsole me={me} whoError={whoProblem} state={state} llm={slotOf<LlmStatus>(LIST.llm)} names={Object.fromEntries(ELDERS.map((id) => [id, elderOrId(id)]))} refreshAll={refreshAll} />
              )}
            </div>
          </div>
        )}
      </ConsoleBoundary>
    </main>
  );
}
