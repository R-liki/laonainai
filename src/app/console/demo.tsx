"use client";
// 演示控制台页签(仅管理员: GET /api/whoami 的 capabilities.admin 为 true 才渲染; 拿不到 whoami 时提示需要管理员权限)。
// 分组: 手环模拟(sim/band)、语音文本注入(voice)、任务(task)、急停(robot/estop)与时钟(reset / sim/step)、故障注入(sim/fault)、LLM 开关(llm)。
// 每个动作都把后端返回的 message 记在"操作结果"里(成功 / 失败原因); 进行中禁用全部按钮防连点。手环当前模拟模式后端不暴露, 只能看最近一次操作结果。
import { useState, type FormEvent, type ReactNode } from "react";
import type { ApiResult } from "@/app/lib/api";
import { BAND_MODES, BTN, BTN_DANGER, BTN_PRIMARY, CLOCK_TEXT, ELDERS, FIELD, ITEM_NAMES, LLM_MODE_TEXT, ROLE_TEXT, TD, TH, TABLE, Pill, Problem, Slot, StateView, Whoami, itemName, label, useAction, when } from "./shared";
import type { ActionOutcome } from "./shared";

// 演示控制台用大一号的按钮(与 /family 的小按钮区分)
const BIG = "rounded-xl border-2 border-slate-400 bg-white px-4 py-2 text-lg font-semibold text-slate-900 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400 disabled:cursor-not-allowed disabled:opacity-50";
const BIG_OK = "rounded-xl border-2 border-green-700 bg-green-600 px-4 py-2 text-lg font-semibold text-white hover:bg-green-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green-300 disabled:cursor-not-allowed disabled:opacity-50";
const BIG_DANGER = "rounded-xl border-2 border-red-700 bg-red-600 px-4 py-2 text-lg font-semibold text-white hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-300 disabled:cursor-not-allowed disabled:opacity-50";
const SELECT = `${FIELD} py-2 text-lg`;

/** GET /api/llm 的状态(server/llm/service.ts LlmStatus, 不含密钥); POST /api/llm 与 /api/llm/mock 也返回同一结构 */
export interface LlmStatus {
  ok?: boolean; enabled?: boolean; mode?: string; configured?: boolean; baseUrl?: string | null; model?: string | null; provider?: string | null;
  timeoutMs?: number; allowCritical?: boolean; chat?: boolean; mockQueued?: number; pendingGrasp?: number;
}

function Group({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-2xl border-2 border-slate-200 bg-white p-5">
      <h2 className="text-lg font-bold text-slate-800">{title}</h2>
      {note && <p className="mt-0.5 text-sm text-slate-500">{note}</p>}
      <div className="mt-3 space-y-3">{children}</div>
    </section>
  );
}

/** 每个动作的后端 message(新的在前) */
function ActionLog({ history, busy, onClear }: { history: ActionOutcome[]; busy: boolean; onClear: () => void }) {
  return (
    <section className="rounded-2xl border-2 border-slate-300 bg-slate-50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold text-slate-800">操作结果{busy && <span className="ml-2 text-base font-normal text-blue-700">进行中…</span>}</h2>
        <button type="button" className={BTN} onClick={onClear}>清空</button>
      </div>
      {history.length === 0 ? (
        <p className="mt-2 text-slate-500">还没有操作。每个动作执行后，这里显示后端返回的说明（成功 / 失败原因）。</p>
      ) : (
        <div className="mt-2 overflow-x-auto">
          <table className={TABLE}>
            <thead><tr><th className={TH}>时间</th><th className={TH}>动作</th><th className={TH}>结果</th><th className={TH}>后端说明</th></tr></thead>
            <tbody>
              {history.map((h, i) => (
                <tr key={`${h.at}-${h.label}-${i}`}>
                  <td className={`${TD} whitespace-nowrap tabular-nums text-slate-500`}>{h.at}</td>
                  <td className={TD}>{h.label}</td>
                  <td className={TD}><Pill tone={h.ok ? "ok" : "danger"}>{h.ok ? "成功" : "失败"}</Pill></td>
                  <td className={TD}>{h.text}{h.extra && <span className="text-slate-500"> · {h.extra}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** 故障注入的一行: 次数(1–5)或到位误差(0–0.3 m)+ 注入按钮 */
function FaultPick({ title, unit, initial, disabled, onInject }: { title: string; unit: "次" | "m"; initial: number; disabled: boolean; onInject: (n: number) => void }) {
  const [n, setN] = useState(initial);
  const options = unit === "次" ? [1, 2, 3, 4, 5] : [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3];
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="w-48">{title}</span>
      <select className={SELECT} value={n} onChange={(e) => setN(Number(e.target.value))} disabled={disabled} aria-label={title}>
        {options.map((o) => <option key={o} value={o}>{o} {unit}</option>)}
      </select>
      <button type="button" className={BTN} disabled={disabled} onClick={() => onInject(n)}>注入</button>
    </div>
  );
}

type Act = (label: string, path: string, body: unknown, okText: string, pick?: (r: ApiResult) => string) => Promise<ApiResult | null>;
const faultPick = (r: ApiResult): string => (r.faults ? `故障参数 ${JSON.stringify(r.faults)}` : "");

function DemoBody({ state, llm, names, refreshAll }: { state: StateView | undefined; llm: Slot<LlmStatus>; names: Record<string, string>; refreshAll: () => Promise<void> }) {
  const { busy, history, run, clear } = useAction();
  const [llmLocal, setLlmLocal] = useState<Partial<LlmStatus>>({});
  const [laps, setLaps] = useState(1);
  const [item, setItem] = useState("remote");
  const [voiceText, setVoiceText] = useState("");
  const [confirm, setConfirm] = useState<"manual" | "realtime" | null>(null); // 二次确认框: 要切到的时钟模式
  const [keepHistory, setKeepHistory] = useState(false);
  const [seconds, setSeconds] = useState(10);

  const act: Act = async (label, path, body, okText, pick) => {
    const r = await run(label, path, body, okText, {}, pick);
    if (r) void refreshAll(); // 不等下一次轮询, 立即取一次最新状态与列表
    return r;
  };

  // ---- 语音文本注入 ----
  const sendVoice = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const text = voiceText.trim();
    if (!text) return;
    const r = await act("语音文本注入", "voice", { text }, "已处理", (x) => `意图: ${String(x.intent ?? "-")}`);
    if (r) setVoiceText("");
  };
  // ---- 时钟: reset 要二次确认(默认清空数据) ----
  const doReset = async () => {
    const mode = confirm;
    setConfirm(null);
    await act(`切换到${label(CLOCK_TEXT, mode)}（重置）`, "reset", { clock: mode, keep_history: keepHistory }, "已重置", (r) => `第 ${String(r.run ?? "-")} 轮 · 时钟 ${String(r.clock ?? "-")}`);
  };
  const step = (s: number) => act(`手动推进 ${s} 秒`, "sim/step", { seconds: s }, "已推进", (r) => `仿真时间 ${when(r.now)}`);

  const estop = state?.robot?.estop ?? null;
  const clockMode = state?.clock?.mode ?? null;
  const manual = clockMode === "manual";
  const status: Partial<LlmStatus> = { ...(llm.item ?? {}), ...llmLocal };
  const llmError = llm.note?.kind === "error" ? llm.note.text : null;

  return (
    <div className="space-y-4">
      <ActionLog history={history} busy={busy} onClear={clear} />

      <Group title="手环模拟" note="POST /api/sim/band {mode, device_id} · 每位老人一组按钮；当前模式后端不暴露，以最近一次操作结果为准">
        {ELDERS.map((id) => (
          <div key={id} className="flex flex-wrap items-center gap-2">
            <span className="w-40 font-semibold">{names[id] || id}（{id}）</span>
            {BAND_MODES.map(([mode, text]) => (
              <button key={mode} type="button" className={BIG} disabled={busy} onClick={() => void act(`手环 ${id} → ${text}`, "sim/band", { mode, device_id: id }, `手环 ${id} 模拟状态: ${mode}`)}>{text}</button>
            ))}
          </div>
        ))}
      </Group>

      <Group title="语音文本" note="POST /api/voice {text} · 模拟 ASR 文本注入，与机器人麦克风同等效力；返回 ok / message / intent">
        <form onSubmit={(e) => void sendVoice(e)} aria-busy={busy} className="flex flex-wrap items-center gap-3">
          <label htmlFor="voice-text" className="font-semibold">老人说：</label>
          <input id="voice-text" className={`${SELECT} min-w-64 flex-1`} maxLength={100} required placeholder="例如：帮我把遥控器拿过来 / 再说一遍 / 我没事" value={voiceText} onChange={(e) => setVoiceText(e.target.value)} disabled={busy} />
          <button type="submit" className={BIG} disabled={busy || !voiceText.trim()}>发送</button>
        </form>
      </Group>

      <Group title="任务" note="POST /api/task {action, item?, laps?} · 取物只支持遥控器、小水杯、手帕纸">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="task-laps">巡检圈数</label>
          <select id="task-laps" className={SELECT} value={laps} onChange={(e) => setLaps(Number(e.target.value))} disabled={busy}>
            {[1, 2, 3].map((n) => <option key={n} value={n}>{n} 圈</option>)}
          </select>
          <button type="button" className={BIG} disabled={busy} onClick={() => void act(`开始巡检（${laps} 圈）`, "task", { action: "start_patrol", laps }, `巡检已排入任务（${laps} 圈）`)}>开始巡检</button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="task-item">取物物品</label>
          <select id="task-item" className={SELECT} value={item} onChange={(e) => setItem(e.target.value)} disabled={busy}>
            {Object.entries(ITEM_NAMES).map(([id, name]) => <option key={id} value={id}>{name}（{id}）</option>)}
          </select>
          <button type="button" className={BIG} disabled={busy} onClick={() => void act(`开始取${itemName(item)}`, "task", { action: "start_fetch", item }, `开始取${itemName(item)}`)}>开始取物</button>
          <button type="button" className={BIG} disabled={busy} onClick={() => void act("返回充电位", "task", { action: "return_home" }, "返回充电位")}>返回充电位</button>
          <button type="button" className={BIG_DANGER} disabled={busy} onClick={() => void act("取消当前任务", "task", { action: "cancel" }, "已取消")}>取消当前任务</button>
        </div>
      </Group>

      <Group title="急停与时钟" note="POST /api/robot/estop {engaged} · POST /api/reset {clock, keep_history} · POST /api/sim/step {seconds}（仅手动时钟）">
        <div className="flex flex-wrap items-center gap-3">
          <span className="w-24 font-semibold">急停</span>
          <span className="mr-3">{estop == null ? "状态未知" : estop ? <Pill tone="danger">急停中</Pill> : <Pill tone="ok">正常</Pill>}</span>
          <button type="button" className={BIG_DANGER} disabled={busy || estop === true} onClick={() => void act("按下急停", "robot/estop", { engaged: true }, "已急停")}>急停（按下）</button>
          <button type="button" className={BIG_OK} disabled={busy || estop === false} onClick={() => void act("解除急停", "robot/estop", { engaged: false }, "已解除急停")}>解除急停</button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="w-24 font-semibold">时钟</span>
          <span className="mr-3">{clockMode == null ? "模式未知" : label(CLOCK_TEXT, clockMode)}{manual && state?.clock?.now ? `（仿真时间 ${when(state.clock.now)}）` : ""}</span>
          <button type="button" className={BIG} disabled={busy || clockMode === "manual"} onClick={() => { setKeepHistory(false); setConfirm("manual"); }}>切手动时钟（重置）</button>
          <button type="button" className={BIG} disabled={busy || clockMode === "realtime"} onClick={() => { setKeepHistory(false); setConfirm("realtime"); }}>切实时时钟（重置）</button>
        </div>
        {confirm && (
          <div role="alertdialog" aria-label="重置确认" className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4">
            <p className="font-bold text-amber-900">要把时钟切到“{label(CLOCK_TEXT, confirm)}”吗？</p>
            <p className="mt-1">这会 POST /api/reset 重置演示：默认<b>清空当前全部记录</b>（任务 / 服药 / 通知 / 告警 / 巡检报告等），服药计划恢复默认，另起一轮。</p>
            <label htmlFor="keep-history" className="mt-2 flex items-center gap-2">
              <input id="keep-history" type="checkbox" checked={keepHistory} onChange={(e) => setKeepHistory(e.target.checked)} disabled={busy} />
              保留历史记录（keep_history：不清空记录，只另起一轮）
            </label>
            <div className="mt-3 flex gap-3">
              <button type="button" className={BIG_DANGER} disabled={busy} onClick={() => void doReset()}>确定执行</button>
              <button type="button" className={BIG} disabled={busy} onClick={() => setConfirm(null)}>取消</button>
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <span className="w-24 font-semibold">手动推进</span>
          <label htmlFor="step-seconds">秒数</label>
          <input id="step-seconds" type="number" className={`${SELECT} w-28`} min={0.5} max={600} step={1} value={seconds} onChange={(e) => setSeconds(Number(e.target.value))} disabled={busy || (clockMode != null && !manual)} />
          {[10, 60, 300].map((s) => <button key={s} type="button" className={BIG} disabled={busy || (clockMode != null && !manual)} onClick={() => void step(s)}>推进 {s} 秒</button>)}
          <button type="button" className={BIG} disabled={busy || (clockMode != null && !manual) || !(seconds >= 0.5 && seconds <= 600)} onClick={() => void step(seconds)}>推进 {seconds} 秒</button>
          <span className="text-sm text-slate-500">{clockMode != null && !manual ? "当前是实时时钟，先切到手动时钟才能步进" : "手动时钟下引擎不会自己走，步进才会推进任务"}</span>
        </div>
      </Group>

      <Group title="故障注入" note="POST /api/sim/fault · 导航 / 识别 / 抓取失败按次数扣减；到位误差默认用一次后恢复默认">
        <FaultPick title="导航失败（接下来 N 次导航失败）" unit="次" initial={1} disabled={busy} onInject={(n) => void act(`注入导航失败 ${n} 次`, "sim/fault", { nav_fail: n }, "故障注入已设置", faultPick)} />
        <FaultPick title="识别失败（接下来 N 次识别失败）" unit="次" initial={1} disabled={busy} onInject={(n) => void act(`注入识别失败 ${n} 次`, "sim/fault", { detect_fail: n }, "故障注入已设置", faultPick)} />
        <FaultPick title="抓取失败（接下来 N 次抓取失败）" unit="次" initial={1} disabled={busy} onInject={(n) => void act(`注入抓取失败 ${n} 次`, "sim/fault", { grasp_fail: n }, "故障注入已设置", faultPick)} />
        <FaultPick title="到位误差（0–0.3 m）" unit="m" initial={0.1} disabled={busy} onInject={(n) => void act(`注入到位误差 ${n} m`, "sim/fault", { arrival_error_m: n }, "故障注入已设置", faultPick)} />
        <div>
          <button type="button" className={BTN} disabled={busy} onClick={() => void act("恢复默认", "sim/fault", { nav_fail: 0, detect_fail: 0, grasp_fail: 0 }, "故障注入已设置", faultPick)}>恢复默认</button>
          <span className="ml-3 text-sm text-slate-500">清除三种失败次数（nav_fail / detect_fail / grasp_fail 归零）</span>
        </div>
      </Group>

      <Group title="LLM" note="LLM 默认关闭；env 模式需在 .env 配置密钥（HOME_CARE_LLM_BASE_URL / _API_KEY / _MODEL）。切换只在运行期生效，重启后恢复 .env 的设置">
        {llmError && <Problem text={`LLM 状态读取失败: ${llmError}`} />}
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
          <dt className="text-slate-500">是否启用</dt><dd>{status.enabled ? <Pill tone="ok">已启用</Pill> : <Pill tone="neutral">未启用（规则意图照常可用）</Pill>}</dd>
          <dt className="text-slate-500">模式</dt><dd>{label(LLM_MODE_TEXT, status.mode)}</dd>
          <dt className="text-slate-500">模型</dt><dd>{status.model || "未配置"}</dd>
          <dt className="text-slate-500">提供方</dt><dd>{status.provider ?? "-"}</dd>
          <dt className="text-slate-500">接口地址</dt><dd>{status.baseUrl ?? "-"}</dd>
          <dt className="text-slate-500">LLM 判定关键意图</dt><dd>{status.allowCritical ? "允许" : "不允许（默认）"}</dd>
          <dt className="text-slate-500">陪伴对话</dt><dd>{status.chat ? "开" : "关"}</dd>
          <dt className="text-slate-500">mock 待播脚本</dt><dd>{status.mockQueued ?? 0} 条</dd>
          <dt className="text-slate-500">后台抓取规划中</dt><dd>{status.pendingGrasp ?? 0} 个</dd>
        </dl>
        {status.mode === "env" && !status.configured && <p className="text-amber-700">env 模式需要同时配置 base_url / api_key / model，当前未配置齐全，视为关闭。</p>}
        <div className="flex flex-wrap gap-3">
          {(["off", "env", "mock"] as const).map((m) => (
            <button key={m} type="button" className={status.mode === m ? BTN_PRIMARY : BTN} disabled={busy}
              onClick={() => void act(`LLM 模式 → ${m}`, "llm", { mode: m }, `LLM 模式已切换为 ${m}`, (r) => { setLlmLocal(r as Partial<LlmStatus>); return r.enabled ? "已启用" : "未启用（未配置或已关闭）"; })}>
              {label(LLM_MODE_TEXT, m)}
            </button>
          ))}
          <button type="button" className={BTN} disabled={busy} onClick={() => void act("清空 mock 脚本", "llm/mock", {}, "已清空 mock 脚本", (r) => { setLlmLocal(r as Partial<LlmStatus>); return `剩余脚本 ${String(r.mockQueued ?? 0)} 条`; })}>清空 mock 脚本</button>
        </div>
      </Group>
    </div>
  );
}

interface Props {
  me: Whoami | null;
  whoError: string | null;
  state: StateView | undefined;
  llm: Slot<LlmStatus>;
  names: Record<string, string>;
  refreshAll: () => Promise<void>;
}

/** 只在 whoami.capabilities.admin 为 true 时渲染演示面板; 拿不到 whoami 或不是管理员 → 提示需要管理员权限 */
export function DemoConsole({ me, whoError, state, llm, names, refreshAll }: Props) {
  if (!me) {
    return (
      <div className="space-y-3">
        <Problem text="需要管理员权限：拿不到登录状态（GET /api/whoami），无法确认当前角色。" />
        {whoError && <p className="text-slate-500">原因：{whoError}</p>}
      </div>
    );
  }
  if (me.capabilities?.admin !== true) {
    return <Problem text={`需要管理员权限（当前角色：${label(ROLE_TEXT, me.role)}）。演示控制台只在管理员或未配置令牌的演示模式下可用。`} />;
  }
  return <DemoBody state={state} llm={llm} names={names} refreshAll={refreshAll} />;
}
