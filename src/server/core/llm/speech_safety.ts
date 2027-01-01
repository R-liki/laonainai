// 播报安全(M3): LLM 生成的自由文本要经过机器人扬声器播出, 麦克风会把它收回来。
// 规则与后端回声防线一致: 任何一句(或整句拼起来)能被 parseIntent 解析成非 unknown 的意图、或含有指令词, 就不能播。
// 另外做"片段防护": 即使 ASR 只截到回复中的一小截, 也不能单独构成触发词(需要 / 取消 / 急停 / 呼叫 ...)。
import { normalize, parseIntent, speechRisk } from "../voice";

export const LLM_SPEECH_MAX_CHARS = 80;

/** 会被单独截到就触发关键意图的词(比 parseIntent 的句级判断更严, 只用于 LLM 自由文本)。 */
const FORBIDDEN = /需要|不用|取消|急停|呼叫|120|急救|救护车|没事|不舒服|难受|我吃了|巡检|巡逻|充电/;

export interface SpeechCheck { ok: boolean; problems: string[] }

export function checkSpeakable(text: string): SpeechCheck {
  const problems: string[] = [];
  if (normalize(text).length > LLM_SPEECH_MAX_CHARS) problems.push("too_long");
  const intent = parseIntent(text).intent;
  if (intent !== "unknown") problems.push(`intent:${intent}`);
  const word = FORBIDDEN.exec(text)?.[0];
  if (word) problems.push(`word:${word}`);
  // 片段防护与引擎的播报闸门同一口径: 任意 2–5 字片段(如"可以""好的""拿遥控器")能命中任何意图就不能播,
  // 否则 Engine.say 会把它拦成 say_blocked, 老人反而听不到回答
  const frag = speechRisk(text)[0];
  if (frag) problems.push(`fragment:${frag}`);
  return { ok: problems.length === 0, problems };
}

/**
 * 把 LLM 回整改成可以播的文本: 去掉 markdown / 链接, 逐句检查, 丢掉不安全的句子(单句不安全时退一步按逗号拆分),
 * 再整体复查(两句各自安全, 拼起来也可能组成指令)。改不了就返回 null, 由调用方换成固定文案。
 */
export function sanitizeForSpeech(text: string): string | null {
  const clean = text.replace(/[`*#>_~]/g, "").replace(/https?:\/\/\S+/g, "");
  const sentences = (clean.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? []).map((s) => s.trim()).filter(Boolean);
  // 单个汉字的碎片("需。" "要。")没有意义, 也可能和别的碎片拼成指令, 一律丢掉
  const usable = (t: string) => normalize(t).length >= 2 && checkSpeakable(t).ok;
  const kept: string[] = [];
  for (const s of sentences) {
    if (usable(s)) kept.push(s);
    else for (const clause of s.split(/[，,、]/)) if (usable(clause)) kept.push(`${clause.trim()}，`); // 按逗号拆出的分句补回逗号, 不让两段粘成一句怪话
  }
  let out = kept.join("");
  if (out.endsWith("，")) out = out.slice(0, -1);
  out = out.slice(0, LLM_SPEECH_MAX_CHARS);
  if (!out || !checkSpeakable(out).ok) return null;
  return /[。！？!?]$/.test(out) ? out : `${out}。`;
}
