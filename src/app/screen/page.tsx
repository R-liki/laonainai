"use client";
// 机器人头部屏幕的大屏镜像(M6, 给老人用): 深色高对比 + 适老化大字 + 按情境出现的大按钮。
// 数据: useLive(["state?show_names=1"]) = SSE 事件即时刷新 + 每秒轮询兜底; 401 / 403(未登录或角色不足)时引导去 /login?next=/screen。
// 本页不判断"问什么 / 倒计时多久 / 何时升级", 那些都在后端(core/health.ts、core/tasks/*); 按钮只把"老人按屏幕"翻译成与语音
// 同等效力的接口调用(health/respond、fetch/confirm、fetch/taken、med/ack、voice、robot/estop), 每次点击把后端 message 显示 4 秒。
// 家属端的紧急横幅 / 呼叫记录 / 通知记录 / 演示控制台在 /family, 这里不重复。
import Link from "next/link";
import { Component, useCallback, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { api } from "@/app/lib/api";
import { Nav } from "@/app/lib/Nav";
import { useLive } from "@/app/lib/useLive";

const STATE_PATH = "state?show_names=1" as const;
const DISCLAIMER = "仅提醒、确认与通知, 不构成医疗诊断; 阈值为演示参数。";
const ANSWER_TEXT = { need_help: "需要", decline_help: "不需要", ok: "我没事" } as const;
type Answer = keyof typeof ANSWER_TEXT;
// state 里只有物品编号; 物品名在后端 core/layout(服务端模块, 页面不引入)。这里放一份老人看得懂的名字, 新增物品时按编号回退
const ITEM_NAMES: Record<string, string> = { remote: "遥控器", cup: "小水杯", tissue_pack: "手帕纸" };
const itemName = (id: string) => ITEM_NAMES[id] ?? id;

// GET /api/state 里本页用到的字段(见 server/api/queries.ts stateView); 全部可选, 后端数据缺字段时按"没有"处理
interface ElderView { elderId: string; name?: string | null }
interface AlertView { alertId: string; elderId: string | null; state: string; items?: string[]; hr?: number | null; spo2?: number | null; helpPhase?: "ask" | "countdown" | null; countdownEndsAt?: string | null }
interface TaskView { taskId: string; kind: string; phase: string; elderId?: string; item?: string }
interface MedView { taskId: string; elderId?: string; medName?: string; slot?: string }
interface StateView {
  robot?: { batteryPct?: number | null; estop?: boolean; tray?: string | null };
  screen?: { title?: string | null; lines?: string[] };
  lastSay?: string | null;
  activeTask?: TaskView | null;
  elders?: ElderView[];
  alerts?: AlertView[];
  medPending?: MedView[];
  disclaimer?: string | null;
}
interface Flash { ok: boolean; text: string }

/** 不是数组的一律当空数组: 后端数据异常也只是一片空白分组, 不白屏 */
function list<T>(v: T[] | null | undefined): T[] {
  return Array.isArray(v) ? v : [];
}

// 大按钮: 高 ≥ 6rem、text-4xl(急停再大一号), 链接复用同一组类; 请求进行中禁用防连点
const BUTTON_BASE = "inline-flex items-center justify-center rounded-[2rem] px-10 py-6 text-center font-black leading-tight transition-colors focus-visible:outline-4 focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-40";
const BIG_SIZE = "min-h-24 text-4xl";
const TONE_CLASS = {
  danger: "bg-red-600 text-white hover:bg-red-500 focus-visible:outline-red-300",
  ok: "bg-emerald-400 text-slate-950 hover:bg-emerald-300 focus-visible:outline-emerald-200",
  info: "bg-sky-400 text-slate-950 hover:bg-sky-300 focus-visible:outline-sky-200",
  ghost: "border-4 border-slate-400 bg-slate-800 text-white hover:bg-slate-700 focus-visible:outline-slate-200",
} as const;
type Tone = keyof typeof TONE_CLASS;

type BigButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { tone: Tone; size?: string };
function BigButton({ tone, size = BIG_SIZE, className, ...rest }: BigButtonProps) {
  return <button type="button" className={`${BUTTON_BASE} ${size} ${TONE_CLASS[tone]} ${className ?? ""}`} {...rest} />;
}

export default function ScreenPage() {
  const { data, error, denied, connected, refresh } = useLive([STATE_PATH] as const);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false); // 事件回调里用: disabled 渲染出来之前的那一拍也挡住连点
  const [flash, setFlash] = useState<Flash | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 卸载时清掉 4 秒提示计时器
  useEffect(() => () => { if (flashTimer.current !== null) clearTimeout(flashTimer.current); }, []);

  const show = (ok: boolean, text: string) => {
    setFlash({ ok, text });
    if (flashTimer.current !== null) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 4000);
  };

  // 统一的动作入口。api() 自己不抛错(网络错误也返回 ok:false + message), 这里再兜一层(响应不是合法 JSON 等):
  // 任何失败都只是一条提示, 页面照常。成功与失败都显示后端 message(失败加前缀)。
  const act = async (path: string, body: unknown, fallback: string) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const r = await api(path, body);
      show(r.ok, r.ok ? String(r.message ?? fallback) : `没有成功：${r.message ?? "后端没有说明原因"}`);
      void refresh(); // 不等下一次轮询 / SSE, 立即取一次最新状态
    } catch (err) {
      show(false, `没有成功：没收到有效回复（${(err as Error).message}）`);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  // ---- 动作: 每个按钮一个处理函数, 写明打到哪个接口(与语音同等效力) ----
  const respond = (alertId: string, answer: Answer) => void act("health/respond", { alert_id: alertId, answer, source: "page" }, `已回答：${ANSWER_TEXT[answer]}`);
  const confirmFetch = (answer: "yes" | "no") => void act("fetch/confirm", { answer }, answer === "yes" ? "已确认抓取" : "已取消抓取");
  const itemTaken = () => void act("fetch/taken", {}, "已记录物品取走"); // 接口不收参数, 但 POST 必须是 JSON, 所以发空对象
  const ackMed = (taskId: string, response: "taken" | "refused") => void act("med/ack", { task_id: taskId, source: "screen", response }, response === "taken" ? "已确认服药" : "已记录拒服");
  // 固定回答走专用接口(与说这句话同等效力, 含回声防线与事件记录); 不用 POST /api/voice —— 那是护理及以上的文本注入, 家属令牌会 403
  const medLater = () => void act("elder/reply", { reply: "med_not_yet" }, "好的，您慢慢来");
  const repeat = () => void act("elder/reply", { reply: "repeat" }, "好的");
  const setEstop = (engaged: boolean) => void act("robot/estop", { engaged }, engaged ? "已急停" : "已解除急停");

  // ---- 情境判定(全部来自 state, 页面不自己记状态) ----
  const state = data[STATE_PATH] as StateView | undefined;
  const robot = state?.robot;
  const estop = robot ? !!robot.estop : null; // null = 还没有数据
  const elders = list(state?.elders);
  const nameOf = (elderId: string | null | undefined) => elders.find((x) => x?.elderId === elderId)?.name || elderId || "未指定老人";
  // 1. 询问中的健康告警(两位老人同时询问 → 两组, 各按各的 alert_id)
  const asking = list(state?.alerts).filter((a) => a?.state === "pending_confirm");
  const active = state?.activeTask ?? null;
  // 2. 取物等确认  4. 服药提醒等确认(只有当前任务是 med_remind 且在 waiting 时才有)
  const fetchConfirm = active?.kind === "fetch" && active.phase === "confirm" ? active : null;
  const medWaiting = active?.kind === "med_remind" && active.phase === "waiting" ? active : null;
  const med = medWaiting ? list(state?.medPending).find((m) => m?.taskId === medWaiting.taskId) ?? null : null;
  // 3. 托盘上有东西
  const tray = robot?.tray || null;
  const hasGroup = asking.length > 0 || !!fetchConfirm || !!medWaiting || !!tray;

  return (
    <main className={`flex min-h-screen flex-col text-slate-50 ${estop ? "bg-red-950" : "bg-slate-950"}`}>
      {/* Nav 是浅色顶栏(自带 A−/A+ 整页缩放), 放在浅色条里保证对比度 */}
      <div className="bg-slate-100 px-6 pt-4 pb-5 text-slate-900">
        <Nav title="颐护智伴 · 大屏" back="/family" />
      </div>
      <ScreenBoundary>
        {/* 急停中: 醒目遮罩条(吸顶, 滚动时也看得见) */}
        {estop && (
          <div role="alert" className="sticky top-0 z-20 bg-red-600 px-6 py-6 text-center text-6xl font-black tracking-widest text-white">
            急停中 · 底盘与机械臂已停止
          </div>
        )}
        {denied ? (
          <LoginNeeded reason={error?.message} />
        ) : (
          <>
            <div aria-busy={busy} className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-8 px-8 py-10">
              <StatusBar battery={robot?.batteryPct ?? null} estop={estop} connected={connected} problem={error?.message ?? null} />
              <Notice flash={flash} />
              {state ? (
                <div className="grid gap-10 lg:grid-cols-2">
                  <ScreenMirror title={state.screen?.title ?? null} lines={list(state.screen?.lines)} lastSay={state.lastSay ?? null} />
                  <div className="flex flex-col gap-10">
                    {asking.map((a) => (
                      <AskGroup key={a.alertId} alert={a} name={nameOf(a.elderId)} disabled={busy} onAnswer={(answer) => void respond(a.alertId, answer)} />
                    ))}
                    {fetchConfirm && <FetchGroup item={itemName(fetchConfirm.item ?? "")} disabled={busy} onAnswer={confirmFetch} />}
                    {tray && <TrayGroup item={itemName(tray)} disabled={busy} onTaken={itemTaken} />}
                    {medWaiting && (
                      <MedGroup name={nameOf(medWaiting.elderId)} medName={med?.medName ?? ""} slot={med?.slot ?? ""} disabled={busy}
                        onPick={(choice) => { if (choice === "later") void medLater(); else void ackMed(medWaiting.taskId, choice); }} />
                    )}
                    {!hasGroup && <p className="rounded-[2rem] border-4 border-dashed border-slate-700 p-10 text-center text-4xl text-slate-300">现在没有需要您回答的问题</p>}
                  </div>
                </div>
              ) : error ? (
                <p className="text-4xl text-amber-300">还没连上机器人：{error.message ?? "没有收到有效回复"}</p>
              ) : (
                <p className="text-4xl text-slate-400">正在连接机器人…</p>
              )}
            </div>
            {/* 常驻按钮吸底: 内容再长, "再说一遍 / 急停" 始终在屏幕上 */}
            <div className="sticky bottom-0 z-10 mt-auto border-t-4 border-slate-700 bg-slate-950/95 px-8 py-6 backdrop-blur">
              <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-8">
                <div className="flex flex-wrap items-center gap-8">
                  <BigButton tone="ghost" disabled={busy} onClick={repeat}>再说一遍</BigButton>
                  {estop ? (
                    <BigButton tone="ok" size="min-h-28 text-5xl" disabled={busy} onClick={() => setEstop(false)}>解除急停</BigButton>
                  ) : (
                    <BigButton tone="danger" size="min-h-28 text-5xl" disabled={busy} onClick={() => setEstop(true)}>急停</BigButton>
                  )}
                </div>
                <p className="text-xl text-slate-400">{state?.disclaimer || DISCLAIMER}</p>
              </div>
            </div>
          </>
        )}
      </ScreenBoundary>
    </main>
  );
}

/** 兜底: 渲染出错也不白屏(给老人用的大屏, 空白比一条提示糟得多)。 */
class ScreenBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex flex-col items-center gap-8 px-8 py-16 text-center">
        <h2 className="text-6xl font-black leading-tight">页面出了一点问题</h2>
        <p className="text-4xl">机器人本身不受影响。请重新加载这一页。</p>
        <BigButton tone="info" onClick={() => window.location.reload()}>重新加载</BigButton>
      </div>
    );
  }
}

/** 本地时钟: 初值与时钟都延后到宏任务里设(effect 里不能同步 setState), 首帧占位, 与服务端渲染一致 */
function Clock() {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    const first = setTimeout(() => setNow(new Date()), 0);
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, []);
  return (
    <time className="text-5xl font-bold tabular-nums" dateTime={now ? now.toISOString() : undefined}>
      {now ? now.toLocaleTimeString("zh-CN", { hour12: false }) : "--:--:--"}
    </time>
  );
}

function StatusBar({ battery, estop, connected, problem }: { battery: number | null; estop: boolean | null; connected: boolean; problem: string | null }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-10 gap-y-4">
      <Clock />
      <div className="flex flex-wrap items-center gap-x-10 gap-y-4 text-4xl">
        <span className={battery != null && battery <= 20 ? "text-amber-300" : ""}>电量 {battery == null ? "—" : `${battery}%`}</span>
        <span className={estop ? "text-red-400" : "text-emerald-300"}>{estop == null ? "机器人：连接中" : estop ? "急停中" : "机器人正常"}</span>
        <span className={problem ? "text-amber-300" : connected ? "text-emerald-300" : "text-slate-400"} title={problem ?? undefined}>
          {problem ? "连接中断，正在重试" : connected ? "实时已连接" : "每秒刷新"}
        </span>
      </div>
    </div>
  );
}

/** 点击后的后端 message, 显示 4 秒; 区域常驻并留出高度, 提示出现时按钮不挪位 */
function Notice({ flash }: { flash: Flash | null }) {
  return (
    <div role="status" aria-live="polite" className={`min-h-24 rounded-3xl px-8 py-4 text-4xl font-bold ${flash ? (flash.ok ? "bg-emerald-900/70 text-emerald-100" : "bg-red-800/80 text-white") : ""}`}>
      {flash?.text}
    </div>
  );
}

/** 机器人头部屏幕(镜像) + 刚才说 */
function ScreenMirror({ title, lines, lastSay }: { title: string | null; lines: string[]; lastSay: string | null }) {
  return (
    <div className="flex flex-col gap-8">
      <section aria-label="机器人屏幕" className="rounded-[2rem] border-4 border-slate-600 bg-black p-8">
        <h2 className="text-6xl font-black leading-tight tracking-tight">{title || "—"}</h2>
        <ul className="mt-6 space-y-4 text-4xl">{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
      </section>
      <section aria-label="刚才说" className="rounded-[2rem] border-4 border-slate-700 bg-slate-900 p-8">
        <h3 className="text-4xl font-bold text-slate-400">刚才说</h3>
        <p aria-live="polite" className="mt-4 text-4xl">{lastSay || "（还没有说话）"}</p>
      </section>
    </div>
  );
}

const PANEL = "rounded-[2rem] border-8 p-8";

/** 1. 健康询问: 机器人正在问这位老人"要不要联系家里人", 【需要】【不需要】【我没事】按 alert_id 回答(与语音同等效力) */
function AskGroup({ alert, name, disabled, onAnswer }: { alert: AlertView; name: string; disabled: boolean; onAnswer: (answer: Answer) => void }) {
  const headingId = useId();
  const vitals = [alert.hr != null ? `心率 ${alert.hr} 次/分` : null, alert.spo2 != null ? `血氧 ${alert.spo2}%` : null].filter(Boolean).join("，");
  const detail = [list(alert.items).join("、") || "读数异常", vitals].filter(Boolean).join(" · ");
  return (
    <section aria-labelledby={headingId} className={`${PANEL} border-amber-400 bg-amber-950/40`}>
      <h2 id={headingId} className="text-5xl font-black leading-tight text-amber-200">{name}，机器人想问您</h2>
      <p className="mt-4 text-4xl">要不要帮您给家里人打电话、打急救电话？</p>
      <p className="mt-2 text-4xl text-amber-100/80">{detail}</p>
      <div className="mt-8 flex flex-wrap items-center gap-6">
        <BigButton tone="danger" aria-describedby={headingId} disabled={disabled} onClick={() => onAnswer("need_help")}>需要</BigButton>
        <BigButton tone="ghost" aria-describedby={headingId} disabled={disabled} onClick={() => onAnswer("decline_help")}>不需要</BigButton>
        <BigButton tone="ok" aria-describedby={headingId} disabled={disabled} onClick={() => onAnswer("ok")}>我没事</BigButton>
        {/* 拨号倒计时: key 让阶段(询问 → 倒计时)变化时重新挂载, 初始值走 useState 初始化器 */}
        <Countdown key={alert.alertId + (alert.helpPhase ?? "")} endsAt={alert.countdownEndsAt ?? null} phase={alert.helpPhase ?? null} />
      </div>
    </section>
  );
}

/** 2. 取物确认: 机器人问"是这个吗" */
function FetchGroup({ item, disabled, onAnswer }: { item: string; disabled: boolean; onAnswer: (answer: "yes" | "no") => void }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={`${PANEL} border-sky-400 bg-sky-950/40`}>
      <h2 id={headingId} className="text-5xl font-black leading-tight text-sky-200">取物确认</h2>
      <p className="mt-4 text-4xl">机器人看到了{item ? `一个${item}，` : "一个东西，"}是这个吗？</p>
      <div className="mt-8 flex flex-wrap gap-6">
        <BigButton tone="ok" aria-describedby={headingId} disabled={disabled} onClick={() => onAnswer("yes")}>是，拿吧</BigButton>
        <BigButton tone="ghost" aria-describedby={headingId} disabled={disabled} onClick={() => onAnswer("no")}>不是</BigButton>
      </div>
    </section>
  );
}

/** 3. 托盘上有东西: 老人取走后按【拿到了】 */
function TrayGroup({ item, disabled, onTaken }: { item: string; disabled: boolean; onTaken: () => void }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={`${PANEL} border-emerald-400 bg-emerald-950/40`}>
      <h2 id={headingId} className="text-5xl font-black leading-tight text-emerald-200">请取走托盘上的{item}</h2>
      <p className="mt-4 text-4xl">拿到了，请按下面的按钮。</p>
      <div className="mt-8 flex flex-wrap gap-6">
        <BigButton tone="ok" aria-describedby={headingId} disabled={disabled} onClick={onTaken}>拿到了</BigButton>
      </div>
    </section>
  );
}

/** 4. 服药提醒: 【我吃了】【我不吃】走 med/ack; 【还没吃】是文本注入(等同说"我还没吃", 只让机器人等一等, 不确认也不拒绝) */
function MedGroup({ name, medName, slot, disabled, onPick }: { name: string; medName: string; slot: string; disabled: boolean; onPick: (choice: "taken" | "refused" | "later") => void }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={`${PANEL} border-violet-400 bg-violet-950/40`}>
      <h2 id={headingId} className="text-5xl font-black leading-tight text-violet-200">{name}，该吃药了</h2>
      <p className="mt-4 text-4xl">{medName ? `${medName}，` : ""}{slot ? `药盒 ${slot}` : "请按下面按钮告诉我"}</p>
      <div className="mt-8 flex flex-wrap gap-6">
        <BigButton tone="ok" aria-describedby={headingId} disabled={disabled} onClick={() => onPick("taken")}>我吃了</BigButton>
        <BigButton tone="ghost" aria-describedby={headingId} disabled={disabled} onClick={() => onPick("refused")}>我不吃</BigButton>
        <BigButton tone="info" aria-describedby={headingId} disabled={disabled} onClick={() => onPick("later")}>还没吃</BigButton>
      </div>
    </section>
  );
}

/** 拨号倒计时(秒), 按 endsAt 本地计时(与 /family 的 Countdown 相同写法, 字放大); 父组件用 key 让阶段变化时重新挂载 */
function Countdown({ endsAt, phase }: { endsAt: string | null; phase: string | null }) {
  const secondsLeft = useCallback(() => (endsAt ? Math.max(0, Math.ceil((new Date(endsAt).getTime() - Date.now()) / 1000)) : null), [endsAt]);
  const [left, setLeft] = useState<number | null>(() => (phase === "countdown" ? secondsLeft() : null));
  useEffect(() => {
    if (phase !== "countdown" || !endsAt) return;
    const t = setInterval(() => setLeft(secondsLeft()), 250);
    return () => clearInterval(t);
  }, [endsAt, phase, secondsLeft]);
  return left == null ? null : <span className="rounded-2xl bg-red-600 px-6 py-5 text-5xl font-black tabular-nums text-white">{left} 秒后拨号</span>;
}

/** 401 / 403: 未登录或角色不足 → 去 /login, 登录后回到 /screen */
function LoginNeeded({ reason }: { reason?: string }) {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col items-center gap-10 px-8 py-16 text-center">
      <h2 className="text-7xl font-black leading-tight">请先登录</h2>
      <p className="text-4xl">大屏要用家属或更高角色的口令，登录后会自动回到这一页。</p>
      <Clock />
      {reason && <p className="text-4xl text-slate-400">{reason}</p>}
      <Link href="/login?next=/screen" className={`${BUTTON_BASE} ${BIG_SIZE} ${TONE_CLASS.info}`}>去登录</Link>
    </div>
  );
}
