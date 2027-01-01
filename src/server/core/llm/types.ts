// LLM 层的纯类型与判定常量(无 IO)。core/llm 下只有纯逻辑: 提示词、zod 校验、调和规则、护栏。
// 网络、环境变量、运行期开关在 src/server/llm/(IO 层)。引擎本身仍是确定性的, LLM 只在 HTTP 层被异步调用。
import type { Intent } from "../voice";
import type { GraspStrategy } from "../types";

/** 一次 LLM 请求。kind 只给 mock 与日志用, OpenAI 兼容客户端一律走 /chat/completions。 */
export interface LlmRequest {
  kind: "intent" | "chat" | "grasp";
  messages: LlmMessage[];
  maxTokens: number;
  temperature: number;
}
export interface LlmMessage { role: "system" | "user" | "assistant"; content: string }

/** 任何一家 OpenAI 兼容服务都实现它; 单测用假客户端, 演示可用 mock 客户端。 */
export interface LlmClient { readonly name: string; complete(req: LlmRequest): Promise<string> }

/**
 * LLM 可以"改判"的意图: 只有后果轻、可撤回的普通指令。
 * 其余都是关键意图(呼叫 / 不适 / 否定帮助 / 用药确认 / 确认健康 / 急停 / 取消 / 应答), 只认规则解析, 或 LLM 与规则结论一致时才算数。
 */
export const ORDINARY_INTENTS: ReadonlySet<Intent> = new Set<Intent>(["fetch", "fetch_unsupported", "start_patrol", "go_home", "repeat", "taken", "med_not_yet", "unknown"]);
export const isCriticalIntent = (i: Intent) => !ORDINARY_INTENTS.has(i);

/** LLM 改判的最低置信度: 规则没认出来(unknown)时 0.7; 规则已有结论时要更有把握(0.85)。 */
export const LLM_CONFIDENCE_OVER_UNKNOWN = 0.7;
export const LLM_CONFIDENCE_OVER_RULE = 0.85;
/** LLM 给出关键意图所需的最低置信度(且必须显式开启 allowCritical)。 */
export const LLM_CRITICAL_CONFIDENCE = 0.9;

/** 交给引擎的最终意图。source = rule(规则) | llm(规则与 LLM 一致) | llm_override(LLM 改判了规则的普通结论)。 */
export interface VoicePlan {
  intent: Intent;
  itemId?: string;
  source: "rule" | "llm" | "llm_override";
  /** 关键意图只有 allowCritical=true 时才可能来自 LLM 改判; 引擎侧再次拒绝没有该标记的关键改判。 */
  allowCritical?: boolean;
  llm?: { intent: Intent; confidence: number };
  reason?: string;
  /** LLM 不可用 / 出错 / 输出不合法时记录原因, 此时 intent 来自规则。 */
  fallback?: string;
}

/** 抓取规划器的输入: 识别结果 + 机器人位姿 + kinematics 算出的可选范围。 */
export interface GraspContext {
  itemId: string;
  itemName: string;
  sizeMm: number[];
  massKg: number;
  round: boolean;
  nominalPose: number[];
  detectedPose: number[] | null;
  robotPose: number[];
  preset: GraspStrategy;
  feasiblePitches: number[];
}

export type { GraspStrategy };
