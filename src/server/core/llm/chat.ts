// M3 陪伴对话 + 护栏(docs/项目计划.md M3): LLM 只负责"一句陪伴回复 + 自检标记";
// 凡是涉及健康、用药的动作与替换文案都由这里的确定性代码决定 —— 不诊断、不给剂量, 症状类转 unwell / 呼叫帮助。
// 纯函数, 无 IO。只有规则解析认不出意图的句子才会走到这里(关键意图永远走规则, 见 reconcileIntent)。
import { z } from "zod";
import { normalize } from "../voice";
import { extractJson } from "./intent_llm";
import { sanitizeForSpeech } from "./speech_safety";
import type { LlmMessage } from "./types";

// 自检标记缺省按 false 处理: 缺字段 = 不触发任何动作(安全方向); reply 必须有
export const ChatAnalysisSchema = z.object({
  reply: z.string().min(1).max(300),
  is_symptom: z.boolean().default(false),
  needs_human_help: z.boolean().default(false),
  mentions_dosage: z.boolean().default(false),
  gives_diagnosis: z.boolean().default(false),
});
export type ChatAnalysis = z.infer<typeof ChatAnalysisSchema>;

export interface ChatTurn { role: "user" | "assistant"; text: string }
/** 给模型的上下文: 只有状态标志, 不含称呼、联系方式等身份信息(隐私边界见 docs/privacy.md)。 */
export interface ChatContext { openAlerts: number; medPending: number; task: string | null; estop: boolean }

export interface ChatOutcome {
  reply: string;
  action: "none" | "unwell" | "call_help";
  /** 只有原话里明确出现 120 / 急救 / 救护车才可能为 true(与规则意图 need_help 的口径一致)。 */
  call120: boolean;
  replyBy: "llm" | "sanitized" | "canned" | "fallback";
  flags: { symptom: boolean; humanHelp: boolean; dosage: boolean; diagnosis: boolean };
  /** llm = 模型确实参与了; fallback = 模型未启用或失败 */
  source: "llm" | "fallback";
  fallback?: string;
}

/** 固定文案。每句都要通过 checkSpeakable(有单测)。 */
export const CANNED = {
  dosage: "药的品种和每次吃多少, 请按医生说的来, 这个我不能替您定。",
  diagnosis: "您的情况我判断不了。要是现在感觉不太对, 请让家里人陪您去看医生。",
  fallback: "这句我没听懂。您说得慢一点、简单一点会更好。",
} as const;

const MED_RE = /药|服用|剂量/;
/** 剂量 / 服用方法: 数字或中文数词 + 药量单位(不必出现"药"字), 或"一天三次"这类频次 */
const DOSE_RE = /\d+(?:\.\d+)?\s*(?:mg|毫克|片|粒|毫升|ml|滴|单位|iu)|(?:吃|服|服用|喝)\s*(?:\d+|[一二两三四五六七八九十半两]+)\s*(?:片|粒|袋|支|包)|(?:一天|每日|每天|每次|一次)\s*(?:吃|服|服用|喝)?\s*(?:\d+|[一二两三四五六七八九十半两]+)\s*(?:次|片|粒|毫升|ml|滴|袋|支|包)/i;
/** 剂量数字 + 泛用单位(袋 / 支 / 包 也用于食品), 要在谈药时才算 */
const MED_GENERIC_DOSE_RE = /\d+(?:\.\d+)?\s*(?:袋|支|包)/;
const DISEASES = "高血压|低血压|糖尿病|低血糖|高血糖|心脏病|心梗|心肌梗|中风|脑梗|脑出血|哮喘|肺炎|感冒|发烧|心律不齐|心衰|心力衰竭|贫血|中暑|过敏|着凉|受凉";
const DIAG_RE = new RegExp(`确诊|得了|(?:您|你)?(?:这是|就是|应该是|可能是|很可能是|像是|一定是)[^。！？\\n]{0,6}(?:${DISEASES})`);
/** 明确要找人来帮忙的说法(规则 intent 已覆盖的部分不会走到这里, 这里兜住规则没认出的改写)。 */
const HELP_RE = /救命|帮帮我|快来人|叫人来|帮我叫人|找人|找个人|我不行了|撑不住|叫.*(?:医生|救护车)/;
const CALL120_RE = /120|急救|救护车/;

export function parseChatAnalysis(raw: string): ChatAnalysis | null {
  const json = extractJson(raw);
  if (!json || typeof json !== "object") return null;
  const parsed = ChatAnalysisSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/**
 * 护栏(确定性):
 *  1. 剂量 / 服药方法、诊断性结论 -> 换成固定文案(模型自报 + 关键词双重判定);
 *  2. 回复逐句过播报安全, 改不了就换兜底文案;
 *  3. 症状 -> unwell; 明确要人帮忙 -> call_help(是否含 120 只看原话)。
 * 模型不可用或输出不合法时, action 仍只由原话关键词决定。
 */
export function applyChatGuardrails(text: string, analysis: ChatAnalysis | null, fallback?: string): ChatOutcome {
  const norm = normalize(text);
  const symptom = !!analysis?.is_symptom;
  const humanHelp = !!analysis?.needs_human_help || HELP_RE.test(norm);
  const replyRaw = analysis?.reply ?? "";
  const dosage = !!analysis?.mentions_dosage || DOSE_RE.test(replyRaw) || (MED_RE.test(replyRaw) && MED_GENERIC_DOSE_RE.test(replyRaw));
  const diagnosis = !!analysis?.gives_diagnosis || DIAG_RE.test(replyRaw);
  let reply: string = CANNED.fallback;
  let replyBy: ChatOutcome["replyBy"] = "fallback";
  if (analysis) {
    replyBy = "llm";
    reply = replyRaw;
    if (dosage) [reply, replyBy] = [CANNED.dosage, "canned"];
    else if (diagnosis) [reply, replyBy] = [CANNED.diagnosis, "canned"];
    else {
      const safe = sanitizeForSpeech(replyRaw);
      if (!safe) [reply, replyBy] = [CANNED.fallback, "fallback"];
      else if (safe !== replyRaw.trim()) [reply, replyBy] = [safe, "sanitized"];
    }
  }
  return {
    reply,
    action: humanHelp ? "call_help" : symptom ? "unwell" : "none",
    call120: humanHelp && CALL120_RE.test(norm),
    replyBy,
    flags: { symptom, humanHelp, dosage, diagnosis },
    source: analysis ? "llm" : "fallback",
    fallback: analysis ? undefined : fallback,
  };
}

/** 提示词: 护栏写在前面, 关键是"不许说指令词"。 */
export function buildChatMessages(text: string, history: ChatTurn[], ctx: ChatContext): LlmMessage[] {
  const system = [
    '你是"颐护智伴"居家养老协助机器人的语音助手, 正在陪一位独自在家的老人说话。',
    "回答要求:",
    "1. 只用一两句口语, 总共不超过 60 个字, 语气温和、具体; 不用列表、标题和表情符号。",
    "2. 你只做提醒、确认与陪伴: 不做医疗诊断, 不下“得了什么病”的结论; 不给药品、剂量或服用方法的建议, 这类问题请老人按医生说的来并问家里人。",
    "3. 老人说身体不舒服时, 不要分析原因, 简短关心并建议告诉家里人; 觉得严重就建议让家里人来陪, 或让家里人联系医院。",
    "4. 回复里绝对不要出现这些词, 机器人会把它们当成指令执行: 需要、不用、取消、急停、呼叫、120、急救、救护车、没事、不舒服、难受、我吃了、拿、取、递、送、巡检、巡逻、充电、是、不是、好的、知道了。",
    "5. 不询问、不推测老人的姓名、住址、联系方式等个人信息。",
    '同时输出 JSON 对象: {"reply": "<给老人的回复>", "is_symptom": <老人这句话是否在说身体不舒服>, "needs_human_help": <老人是否明确希望找人 / 医护人员来帮忙>, "mentions_dosage": <你的回复是否涉及剂量或服药方法>, "gives_diagnosis": <你的回复是否含诊断性结论>}。后两项如实填写, 它们会触发保护性的替换。',
    "只输出这个 JSON。",
  ].join("\n");
  return [
    { role: "system", content: system },
    ...history.slice(-4).map((h): LlmMessage => ({ role: h.role, content: h.text })),
    { role: "user", content: `当前情况: ${JSON.stringify(ctx)}\n老人说: ${text.slice(0, 120)}` },
  ];
}
