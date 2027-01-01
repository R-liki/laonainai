// LLM 配置: 全部来自环境变量(.env), 默认关闭 —— 没有同时配置 base_url / api_key / model 就不会发任何请求。
// 命名沿用项目的 HOME_CARE_* 前缀, 避免和沙箱里自带的同名变量(如 DATABASE_URL)冲突。密钥只在本文件与客户端里读。
export type LlmMode = "off" | "env" | "mock";

export interface LlmSettings {
  mode: LlmMode;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** 默认 false: LLM 不能凭自己把一句话判成"需要 / 不需要 / 呼叫帮助 / 不舒服 / 取消 / 急停"等关键意图。 */
  allowCritical: boolean;
  /** 规则认不出意图时是否交给 LLM 陪伴对话(仍带护栏)。 */
  chat: boolean;
}

const bool = (v: string | undefined, dflt: boolean) => (v == null || v === "" ? dflt : ["1", "true", "yes", "on"].includes(v.toLowerCase()));

export const LLM_ENV = {
  mode: "HOME_CARE_LLM_MODE",
  baseUrl: "HOME_CARE_LLM_BASE_URL",
  apiKey: "HOME_CARE_LLM_API_KEY",
  model: "HOME_CARE_LLM_MODEL",
  timeoutMs: "HOME_CARE_LLM_TIMEOUT_MS",
  allowCritical: "HOME_CARE_LLM_ALLOW_CRITICAL",
  chat: "HOME_CARE_LLM_CHAT",
} as const;

export function readLlmEnv(env: Record<string, string | undefined> = process.env): LlmSettings {
  const baseUrl = env[LLM_ENV.baseUrl] ?? "";
  const apiKey = env[LLM_ENV.apiKey] ?? "";
  const model = env[LLM_ENV.model] ?? "";
  const configured = !!(baseUrl && apiKey && model);
  const asked = (env[LLM_ENV.mode] ?? "").toLowerCase();
  const mode: LlmMode = asked === "mock" || asked === "env" || asked === "off" ? asked : configured ? "env" : "off";
  const timeout = Number(env[LLM_ENV.timeoutMs]);
  return {
    mode, baseUrl, apiKey, model,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.min(Math.max(Math.round(timeout), 300), 30_000) : 4000,
    allowCritical: bool(env[LLM_ENV.allowCritical], false),
    chat: bool(env[LLM_ENV.chat], true),
  };
}

/** 状态接口 / 日志用: 不含密钥。 */
export const llmConfigured = (s: LlmSettings) => !!(s.baseUrl && s.apiKey && s.model);
export const llmPublic = (s: LlmSettings) => ({ mode: s.mode, configured: llmConfigured(s), baseUrl: s.baseUrl ? safeHost(s.baseUrl) : null, model: s.model || null, timeoutMs: s.timeoutMs, allowCritical: s.allowCritical, chat: s.chat });
const safeHost = (url: string) => {
  try {
    return new URL(url).host || null;
  } catch {
    return "invalid-url";
  }
};
