// 鉴权 / 请求体限制 / 错误兜底。
import { timingSafeEqual } from "node:crypto";
import { fail, match } from "./routes";

const MAX_BODY = 10_000;

function authorized(req: Request): boolean {
  const token = process.env.HOME_CARE_API_TOKEN;
  if (!token) return true; // 本机演示默认不设; 局域网访问请设置
  const given = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function dispatch(req: Request, segments: string[]): Promise<Response> {
  try {
    if (!authorized(req)) return fail(401, "unauthorized", "缺少或错误的访问令牌");
    const url = new URL(req.url);
    const { route, params, pathExists } = match(req.method, segments);
    if (!route) return pathExists ? fail(405, "method_not_allowed", "该接口不支持此方法") : fail(404, "not_found", "接口不存在, GET / 查看列表");
    let body: unknown = {};
    if (req.method !== "GET") {
      // 只收 application/json, 顺带挡掉跨站表单提交
      if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return fail(415, "invalid", "请使用 Content-Type: application/json");
      if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return fail(413, "invalid", "请求体过大");
      const text = await req.text();
      if (text.length > MAX_BODY) return fail(413, "invalid", "请求体过大");
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        return fail(400, "invalid", "请求体不是合法 JSON");
      }
    }
    return await route.run({ params, query: url.searchParams, body });
  } catch (err) {
    console.error("[home-care api]", err);
    return fail(500, "server_error", "服务器内部错误");
  }
}
