// OpenAI 兼容客户端(任何一家: 智谱 / DeepSeek / 通义 / vLLM ...)+ 单测与演示用的 mock 客户端。
// 只有这里发网络请求; 错误信息只带状态码, 不回显响应体(有些服务会把请求内容回显), 密钥不出现在任何返回值里。
import type { LlmClient, LlmRequest } from "../core/llm/types";

export interface OpenAiCompatOptions { baseUrl: string; apiKey: string; model: string; timeoutMs: number; fetchImpl?: typeof fetch }

export class OpenAiCompatClient implements LlmClient {
  private readonly url: string;
  constructor(private readonly o: OpenAiCompatOptions) {
    this.url = `${o.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  }
  get name() {
    return `openai-compat:${this.o.model}`;
  }
  async complete(req: LlmRequest): Promise<string> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.o.timeoutMs);
    try {
      const res = await (this.o.fetchImpl ?? fetch)(this.url, {
        method: "POST", signal: ctrl.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${this.o.apiKey}` },
        body: JSON.stringify({ model: this.o.model, messages: req.messages, temperature: req.temperature, max_tokens: req.maxTokens, stream: false }),
      });
      if (!res.ok) throw new Error(`llm_http_${res.status}`);
      const data = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== "string") throw new Error("llm_bad_response");
      return content;
    } catch (err) {
      if (ctrl.signal.aborted) throw new Error("llm_timeout");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface MockScript { kind?: LlmRequest["kind"]; response: string; times?: number }
interface Queued extends MockScript { times: number }

/** 按脚本应答的假客户端: 队列里按 kind 匹配, 用完即出队; 没有脚本时给"无主张"的默认应答(意图 unknown / 一句陪伴 / 空策略)。 */
export class MockLlmClient implements LlmClient {
  private queue: Queued[] = [];
  readonly calls: LlmRequest[] = [];
  get name() {
    return "mock";
  }
  get size() {
    return this.queue.reduce((a, s) => a + s.times, 0);
  }
  script(s: MockScript): void {
    this.queue.push({ ...s, times: Math.max(1, Math.round(s.times ?? 1)) });
  }
  clear(): void {
    this.queue = [];
    this.calls.length = 0;
  }
  async complete(req: LlmRequest): Promise<string> {
    if (this.calls.length >= 100) this.calls.shift(); // 只留最近 100 次, mock 模式长期开着也不无限增长
    this.calls.push(req);
    const s = this.queue.find((x) => !x.kind || x.kind === req.kind);
    if (s && --s.times <= 0) this.queue.splice(this.queue.indexOf(s), 1);
    return s?.response ?? defaultResponse(req.kind);
  }
}

const defaultResponse = (kind: LlmRequest["kind"]): string => {
  switch (kind) {
    case "intent": return '{"intent":"unknown","confidence":0.1,"reason":"mock"}';
    case "chat": return '{"reply":"我在呢。","is_symptom":false,"needs_human_help":false,"mentions_dosage":false,"gives_diagnosis":false}';
    default: return "";
  }
};
