// 页面共用的后端调用助手(M6): 同源 /api, JSON, 令牌存浏览器 localStorage(key 与 /family 页一致)。
// 所有响应都带 ok; 失败带 code + message(非 JSON 响应降级为 {ok, status, message})。
export type Json = Record<string, any>;

const TOKEN_KEY = "home_care_token";

export const getToken = (): string | null => (typeof window === "undefined" ? null : localStorage.getItem(TOKEN_KEY));
export const setToken = (token: string | null) => {
  if (typeof window === "undefined") return;
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
};

export interface ApiOptions { token?: string | null; method?: string }
/** 后端响应: 至少含 ok; 失败时带 code + message(JSON 响应另附 HTTP status, 供 401 / 403 判断)。 */
export type ApiResult = Json;

/** GET(无 body)或 POST/PATCH/PUT/DELETE; 非 GET 一律带 JSON 头与请求体(body 为空时发 {}), 与 dispatch 的要求一致。
 *  opts.token 传 null 表示本次不带令牌(登录时验证用)。 */
export async function api(path: string, body?: unknown, opts: ApiOptions = {}): Promise<ApiResult> {
  const token = opts.token === undefined ? getToken() : opts.token;
  const method = opts.method ?? (body === undefined ? "GET" : "POST");
  const isGet = method === "GET";
  let res: Response;
  try {
    res = await fetch(`/api/${path}`, {
      method,
      headers: { ...(!isGet && { "content-type": "application/json" }), ...(token && { "x-api-key": token }) },
      body: isGet ? undefined : JSON.stringify(body ?? {}),
      cache: "no-store",
    });
  } catch (err) {
    return { ok: false, code: "network_error", message: (err as Error).message };
  }
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("application/json")) return { ...((await res.json()) as Json), status: res.status };
  const text = (await res.text()).slice(0, 300);
  return { ok: res.ok, status: res.status, message: text };
}

/** 取纯文本全文(巡检报告 Markdown、NDJSON 导出等): api() 对非 JSON 响应只保留前 300 字。失败抛错(由调用方显示)。 */
export async function apiText(path: string, opts: ApiOptions = {}): Promise<{ text: string; status: number; contentType: string }> {
  const token = opts.token === undefined ? getToken() : opts.token;
  const res = await fetch(`/api/${path}`, { method: "GET", headers: { ...(token && { "x-api-key": token }) }, cache: "no-store" });
  const text = await res.text();
  if (!res.ok) throw new Error(text.slice(0, 200) || `HTTP ${res.status}`);
  return { text, status: res.status, contentType: res.headers.get("content-type") ?? "" };
}

export const isDenied = (r: ApiResult) => !r.ok && (r.status === 401 || r.status === 403 || r.code === "unauthorized" || r.code === "forbidden");
export const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString("zh-CN", { hour12: false }) : "-");
export const fmtDateTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString("zh-CN", { hour12: false }) : "-");
