// M3 LLM 意图识别: 结构化输出 + zod 校验 -> 意图提议 -> 与规则解析调和。任何一步失败都回退规则解析(parseIntent)。
// 这里全是纯函数(无 IO), LLM 请求在 src/server/llm/ 里发。LLM 默认关闭; 关闭时整个文件不会被调用。
import { z } from "zod";
import { ITEMS } from "../layout";
import { INTENTS, type Intent, type Parsed } from "../voice";
import { LLM_CONFIDENCE_OVER_RULE, LLM_CONFIDENCE_OVER_UNKNOWN, LLM_CRITICAL_CONFIDENCE, isCriticalIntent, type LlmMessage, type VoicePlan } from "./types";

const INTENT_HELP: Record<Intent, string> = {
  call_help: "主动叫人来帮忙(救命、帮帮我、快来人)",
  unwell: "说自己身体不舒服、难受、头晕、胸闷",
  need_help: "同意联系家里人或打急救电话(回答\"需要\"、\"帮我打 120\")",
  decline_help: "拒绝联系家里人 / 打急救电话(不需要、别打、不用麻烦)",
  med_refuse: "说不吃药、拒绝服药",
  med_not_yet: "说还没吃、等一会儿再吃",
  estop: "让机器人急停",
  cancel: "取消当前的取物 / 巡检 / 回位任务, 或撤销呼叫",
  taken: "说托盘上的东西已经拿走(拿到了)",
  fetch: "让机器人去拿某件物品(必须给 item_id, 只能是清单里 enabled=true 的)",
  fetch_unsupported: "想拿的东西不在可拿清单里(给 item_id, 不知道就给 null)",
  repeat: "让机器人再说一遍",
  med_ack: "说已经吃过药(我吃了、吃过了)",
  health_ok: "说自己身体没事、还好",
  no: "单纯的否定或拒绝(不是、不对)",
  yes: "单纯的肯定或同意(是、对、好的)",
  start_patrol: "让机器人开始巡检 / 转一圈",
  go_home: "让机器人回充电位、回原位",
  unknown: "闲聊、提问、或无法判断",
};

export const IntentSchema = z.object({
  intent: z.enum(INTENTS),
  item_id: z.string().nullable().optional(),
  confidence: z.number().min(0).max(1),
  reason: z.string().max(80).optional(),
});
export type IntentProposal = { intent: Intent; itemId?: string; confidence: number; reason?: string };

/** 从模型输出里抠出 JSON 对象: 允许 ```json 围栏与前后多余文字。 */
export function extractJson(raw: string): unknown {
  const text = raw.trim().replace(/```(?:json)?\s*([\s\S]*?)```/i, "$1").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

const findItem = (id: string | null | undefined) => (id ? ITEMS.find((i) => i.id.toLowerCase() === id.toLowerCase() || i.aliases.includes(id) || i.name === id) : undefined);

/** 模型输出 -> 提议。不合法(非 JSON / 意图不在清单 / 取物却没有合法物品)一律返回 null, 由调用方回退规则。 */
export function parseIntentProposal(raw: string): IntentProposal | null {
  const json = extractJson(raw);
  if (!json || typeof json !== "object") return null;
  const parsed = IntentSchema.safeParse(json);
  if (!parsed.success) return null;
  const { intent, item_id, confidence, reason } = parsed.data;
  if (intent === "fetch") {
    const it = findItem(item_id);
    return it?.enabled ? { intent, itemId: it.id, confidence, reason } : null;
  }
  if (intent === "fetch_unsupported") return { intent, itemId: findItem(item_id)?.id, confidence, reason };
  return { intent, confidence, reason };
}

/**
 * 规则与 LLM 谁说了算:
 *  - LLM 不可用 / 输出不合法 -> 规则;
 *  - 两者一致 -> 采用(取物时 LLM 很有把握可以纠正具体是哪件物品);
 *  - 规则认出了关键意图 -> 规则说了算, LLM 不能把"不需要"之类改判成别的;
 *  - LLM 给出关键意图 -> 默认不采纳(除非显式开启 allowCritical 且置信度 ≥ 0.9);
 *  - 普通意图: 规则没认出来时置信度 ≥ 0.7 即可改判; 规则已有结论时要 ≥ 0.85。
 */
export function reconcileIntent(rule: Parsed, llm: IntentProposal | null, opts: { allowCritical?: boolean; fallback?: string } = {}): VoicePlan {
  const fromRule = (reason?: string): VoicePlan => ({ intent: rule.intent, itemId: rule.itemId, source: "rule", reason, fallback: opts.fallback });
  if (!llm) return fromRule();
  const llmPart = { intent: llm.intent, confidence: llm.confidence };
  if (llm.intent === rule.intent) {
    const takeItem = llm.intent === "fetch" && !!llm.itemId && (llm.itemId === rule.itemId || llm.confidence >= LLM_CRITICAL_CONFIDENCE);
    return { intent: rule.intent, itemId: takeItem ? llm.itemId : rule.itemId, source: "llm", llm: llmPart, reason: "agree", allowCritical: opts.allowCritical, fallback: opts.fallback };
  }
  if (isCriticalIntent(rule.intent)) return { ...fromRule("rule_critical_kept"), llm: llmPart };
  if (isCriticalIntent(llm.intent)) {
    if (opts.allowCritical && llm.confidence >= LLM_CRITICAL_CONFIDENCE)
      return { intent: llm.intent, source: "llm_override", allowCritical: true, llm: llmPart, reason: "critical_override", fallback: opts.fallback };
    return { ...fromRule("critical_from_llm_rejected"), llm: llmPart };
  }
  if (llm.intent === "unknown") return { ...fromRule("llm_unknown"), llm: llmPart };
  const need = rule.intent === "unknown" ? LLM_CONFIDENCE_OVER_UNKNOWN : LLM_CONFIDENCE_OVER_RULE;
  if (llm.confidence < need) return { ...fromRule("low_confidence"), llm: llmPart };
  return { intent: llm.intent, itemId: llm.itemId, source: "llm_override", llm: llmPart, reason: "override", allowCritical: opts.allowCritical, fallback: opts.fallback };
}

const catalog = () => ITEMS.map((i) => ({ id: i.id, name: i.name, aliases: i.aliases, enabled: i.enabled, size_mm: i.size.map((v) => Math.round(v * 1000)), round: i.round, mass_kg: i.mass_kg }));

/** 提示词里的意图清单直接由 INTENTS 生成, 新增意图时不会漏。 */
export function buildIntentMessages(text: string): LlmMessage[] {
  const system = [
    "你是居家养老协助机器人的指令解析器: 把老人(或家属)说的一句中文话归类为一个意图, 只输出 JSON。",
    "意图清单:",
    ...INTENTS.map((i) => `- ${i}: ${INTENT_HELP[i]}`),
    "可拿物品(只有 enabled=true 的才能给 fetch):",
    ...catalog().map((i) => `- ${JSON.stringify(i)}`),
    '输出格式: {"intent": "<意图>", "item_id": "<物品 id 或 null>", "confidence": <0~1>, "reason": "<不超过 20 字>"}.',
    "要求: 1) 不要输出 JSON 以外的内容; 2) 让机器人拿东西时 intent=fetch 并给出 item_id, 清单外的物品 intent=fetch_unsupported;",
    "3) 单纯的肯定 / 否定(是、好的、对 / 不是、不对)给 yes / no; 闲聊、提问或判断不了给 unknown;",
    '4) confidence 是你对"这句话属于哪个意图"的把握程度, 与老人的身体状况无关; 拿不准就给低一些。',
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: text.slice(0, 100) },
  ];
}
