// 鉴权 / 请求体限制 / 错误兜底。
import { timingSafeEqual } from "node:crypto";
import { fail, match } from "./routes";

const MAX_BODY = 10_000;
const TOKEN_COOKIE = "home_care_token";

function tokenMatches(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(req: Request, name: string): string {
  const raw = req.headers.get("cookie");
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    try { return decodeURIComponent(value); } catch { return value; }
  }
  return "";
}

function authorized(req: Request): boolean {
  const token = process.env.HOME_CARE_API_TOKEN;
  if (!token) return true; // 本机演示默认不设; 局域网访问请设置
  // 保留 x-api-key / Bearer (脚本与测试依赖), 同时认可 /api/auth 下发的同源 cookie (EventSource 自动携带)
  // x-api-key 去空白后为空时回退到 Authorization; Bearer 前缀大小写不敏感且容忍任意空白, 令牌两端去空白
  const apiKey = req.headers.get("x-api-key")?.trim() ?? "";
  const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? "";
  const credential = apiKey || bearer;
  return tokenMatches(credential, token) || tokenMatches(cookieValue(req, TOKEN_COOKIE), token);
}

/** POST /api/auth 无需预先鉴权: 校验令牌后下发 HttpOnly cookie, 供同源 EventSource 使用。 */
function authResponse(body: unknown): Response {
  const token = process.env.HOME_CARE_API_TOKEN;
  const given = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).token : undefined;
  if (typeof given !== "string") return fail(400, "invalid", "请提供 token 字符串");
  if (!token) return Response.json({ ok: true, message: "未设置访问令牌，无需登录" });
  if (!tokenMatches(given, token)) return fail(401, "unauthorized", "缺少或错误的访问令牌");
  const res = Response.json({ ok: true, message: "已授权" });
  res.headers.append("set-cookie", `${TOKEN_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`);
  return res;
}

/** 流式读取请求体并累加字节, 超过上限立即取消读取返回 null (挡掉 chunked 大 body)。 */
async function readBody(req: Request): Promise<string | null> {
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(merged);
}

export async function dispatch(req: Request, segments: string[]): Promise<Response> {
  try {
    const isAuth = req.method === "POST" && segments.length === 1 && segments[0] === "auth";
    if (!isAuth && !authorized(req)) return fail(401, "unauthorized", "缺少或错误的访问令牌");
    const url = new URL(req.url);
    let body: unknown = {};
    if (req.method !== "GET") {
      // 只收 application/json, 顺带挡掉跨站表单提交
      if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return fail(415, "invalid", "请使用 Content-Type: application/json");
      if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return fail(413, "invalid", "请求体过大");
      const text = await readBody(req);
      if (text == null) return fail(413, "invalid", "请求体过大");
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        return fail(400, "invalid", "请求体不是合法 JSON");
      }
    }
    if (isAuth) return authResponse(body);
    const { route, params, pathExists } = match(req.method, segments);
    if (!route) return pathExists ? fail(405, "method_not_allowed", "该接口不支持此方法") : fail(404, "not_found", "接口不存在, GET / 查看列表");
    return await route.run({ params, query: url.searchParams, body, req });
  } catch (err) {
    console.error("[home-care api]", err);
    return fail(500, "server_error", "服务器内部错误");
  }
}
