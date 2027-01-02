// LLM 服务(单例): 把 core/llm 的纯逻辑接到客户端上; 运行期可切换 off / env / mock(mock 用于无密钥演示与 HTTP 集成测试)。
// 引擎仍是确定性的: 这里只在 HTTP 层被异步调用, 结果通过 handleVoicePlan / applyChat / setGraspStrategy 交给引擎。
// 默认关闭: .env 里没有同时配置 base_url / api_key / model 时, 不会发任何请求, 规则意图照常跑通三幕。
import { applyChatGuardrails, buildChatMessages, parseChatAnalysis, type ChatContext, type ChatOutcome, type ChatTurn } from "../core/llm/chat";
import { buildGraspMessages, parseStrategy } from "../core/llm/grasp_planner";
import { buildIntentMessages, parseIntentProposal, reconcileIntent } from "../core/llm/intent_llm";
import type { GraspContext, LlmClient, VoicePlan } from "../core/llm/types";
import type { GraspStrategy } from "../core/types";
import { parseIntent } from "../core/voice";
import { MockLlmClient, OpenAiCompatClient, type MockScript } from "./client";
import { llmConfigured, llmPublic, readLlmEnv, type LlmMode, type LlmSettings } from "./config";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms).unref?.());
/** 出错原因只留一小段, 长随机串(可能像密钥)打码。 */
const brief = (err: unknown) => String((err as Error)?.message ?? err).replace(/[A-Za-z0-9_-]{24,}/g, "<redacted>").slice(0, 60);

export interface LlmStatus extends ReturnType<typeof llmPublic> {
  ok: true;
  enabled: boolean;
  provider: string | null;
  mockQueued: number;
  pendingGrasp: number;
}

const HISTORY_TURNS = 4;
const HISTORY_TTL_MS = 10 * 60_000;
const HISTORY_SESSIONS = 50;
const PLAN_TTL_MS = 60_000;

/** 后台抓取规划的结果: strategy 为 null 时 reason 说明原因(llm_invalid_output / 请求错误码 / llm_error)。 */
export type GraspOutcome = { strategy: GraspStrategy | null; reason?: string };

export class LlmService {
  private client: LlmClient | null = null;
  private readonly mock = new MockLlmClient();
  private readonly plans = new Map<string, { p: Promise<void>; done: boolean; value: GraspOutcome }>();
  /** 对话历史按会话隔离(角色 | 调用方), 每个会话各自保留最近几轮; 上限 HISTORY_SESSIONS 个会话, 超出丢最早建立的(Map 插入序, 不按最近使用)。 */
  private readonly histories = new Map<string, { turn: ChatTurn; at: number }[]>();
  private history(session: string): { turn: ChatTurn; at: number }[] {
    let h = this.histories.get(session);
    if (!h) {
      h = [];
      this.histories.set(session, h);
      if (this.histories.size > HISTORY_SESSIONS) this.histories.delete(this.histories.keys().next().value!);
    }
    return h;
  }

  constructor(public settings: LlmSettings) {
    this.rebuild();
  }

  get enabled(): boolean {
    return this.client != null;
  }

  /** 按当前模式挑客户端: mock → 脚本假客户端; env → 配置齐全才有, 否则视为关闭(不报错, 走规则)。 */
  rebuild(): void {
    const s = this.settings;
    this.client = s.mode === "mock" ? this.mock : s.mode === "env" && llmConfigured(s) ? new OpenAiCompatClient({ baseUrl: s.baseUrl, apiKey: s.apiKey, model: s.model, timeoutMs: s.timeoutMs }) : null;
  }

  /** 测试 / 特殊部署用: 直接挂一个客户端(null = 关闭)。 */
  attach(client: LlmClient | null): void {
    this.client = client;
  }

  status(): LlmStatus {
    return {
      ok: true, ...llmPublic(this.settings), enabled: this.enabled, provider: this.client?.name ?? null,
      mockQueued: this.mock.size, pendingGrasp: [...this.plans.values()].filter((x) => !x.done).length,
    };
  }

  /** 运行期切换(重启后恢复为 .env 的设置)。 */
  setMode(mode: LlmMode): LlmStatus {
    this.settings = { ...this.settings, mode };
    this.rebuild();
    return this.status();
  }

  configure(patch: { allowCritical?: boolean; chat?: boolean }): LlmStatus {
    this.settings = { ...this.settings, ...patch };
    return this.status();
  }

  scriptMock(...scripts: MockScript[]): LlmStatus {
    for (const s of scripts) this.mock.script(s);
    return this.status();
  }

  clearMock(): LlmStatus {
    this.mock.clear();
    this.histories.clear();
    return this.status();
  }

  /** 意图: LLM 提议 + 规则调和。任何失败都得到规则结论(plan.source = "rule", fallback 写明原因)。 */
  async intent(text: string): Promise<VoicePlan> {
    const rule = parseIntent(text);
    if (!this.client) return { intent: rule.intent, itemId: rule.itemId, source: "rule" };
    const opts = { allowCritical: this.settings.allowCritical };
    try {
      const raw = await this.client.complete({ kind: "intent", messages: buildIntentMessages(text), maxTokens: 120, temperature: 0 });
      const proposal = parseIntentProposal(raw);
      return reconcileIntent(rule, proposal, proposal ? opts : { ...opts, fallback: "llm_invalid_output" });
    } catch (err) {
      return reconcileIntent(rule, null, { ...opts, fallback: `llm_error: ${brief(err)}` });
    }
  }

  /** 陪伴对话: 带护栏。未启用 / 出错时 replyBy = fallback, 动作只由原话关键词决定。 */
  /** 陪伴对话。session = 会话键(路由层传"角色|调用方"): 不同调用方的原话互不进入对方的对话历史(F6)。 */
  async chat(text: string, ctx: ChatContext, session = "default"): Promise<ChatOutcome> {
    if (!this.client || !this.settings.chat) return applyChatGuardrails(text, null, "llm_disabled");
    const now = Date.now();
    // Map 里存的是同一个数组: 过滤后原位写回, 并发会话各改各的
    const list = this.history(session);
    const kept = list.filter((t) => now - t.at < HISTORY_TTL_MS).slice(-HISTORY_TURNS);
    list.length = 0;
    list.push(...kept);
    try {
      const raw = await this.client.complete({ kind: "chat", messages: buildChatMessages(text, kept.map((t) => t.turn), ctx), maxTokens: 220, temperature: 0.5 });
      const analysis = parseChatAnalysis(raw);
      const out = applyChatGuardrails(text, analysis, analysis ? undefined : "llm_invalid_output");
      list.push({ turn: { role: "user", text: text.slice(0, 120) }, at: now }, { turn: { role: "assistant", text: out.reply }, at: now });
      return out;
    } catch (err) {
      return applyChatGuardrails(text, null, `llm_error: ${brief(err)}`);
    }
  }

  // ---------- 抓取策略: 识别结果出来时在后台算, 等老人确认取物时最多等一小会儿, 等不到就用预设 ----------

  /** 在 detect 结果回来、任务进入 confirm 时调用; 同一任务只规划一次; 不阻塞调用方(bridge 的 action-result 有 2 s 超时)。 */
  request(taskId: string, ctx: GraspContext): boolean {
    if (!this.client || !ctx.feasiblePitches.length || this.plans.has(taskId)) return false;
    // 结果直接存进 entry: promise 的回调总是异步执行, 不能在 take() 里靠 then 取值
    const entry: { p: Promise<void>; done: boolean; value: GraspOutcome } = { done: false, value: { strategy: null }, p: Promise.resolve() };
    entry.p = (async () => {
      entry.value = await this.planGrasp(ctx);
      entry.done = true;
    })();
    this.plans.set(taskId, entry);
    setTimeout(() => this.plans.delete(taskId), PLAN_TTL_MS).unref?.();
    return true;
  }

  private async planGrasp(ctx: GraspContext): Promise<GraspOutcome> {
    try {
      const raw = await this.client!.complete({ kind: "grasp", messages: buildGraspMessages(ctx), maxTokens: 120, temperature: 0 });
      const strategy = parseStrategy(raw, ctx);
      return strategy ? { strategy } : { strategy: null, reason: "llm_invalid_output" }; // LLM 没给出合法策略: 与"没算完"区分开
    } catch (err) {
      return { strategy: null, reason: (err as { code?: string })?.code ?? "llm_error" };
    }
  }

  /** 最多等 maxWaitMs: 有后台规划在跑就等它一下(通常在老人回答"是"之前早已算好)。 */
  async settle(maxWaitMs = 800): Promise<void> {
    const running = [...this.plans.values()].filter((x) => !x.done).map((x) => x.p);
    if (running.length) await Promise.race([Promise.allSettled(running), sleep(maxWaitMs)]);
  }

  /** 取走某任务的规划结果并清掉记录: resolved = 已算完(strategy 为 null 时带 reason 说明为什么没有), 没算完 = resolved:false(调用方按超时处理)。 */
  take(taskId: string): { resolved: true; strategy: GraspStrategy | null; reason?: string } | { resolved: false } {
    const entry = this.plans.get(taskId);
    this.plans.delete(taskId);
    return entry?.done ? { resolved: true, ...entry.value } : { resolved: false };
  }
}

/** 进程级单例; Next 开发模式热重载也共用同一个, 避免 mock 脚本丢失。设置在进程启动时读一次, 改 .env 后要重启。 */
export function getLlm(): LlmService {
  const g = globalThis as typeof globalThis & { __homeCareLlm?: LlmService };
  return (g.__homeCareLlm ??= new LlmService(readLlmEnv()));
}
