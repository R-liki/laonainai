// 角色分级鉴权 / 请求体限制 / 错误兜底。
import { fail, match } from "./routes";
import { LEVEL, effectiveRole, forbiddenMessage, minLevel, type Role } from "./roles";

const MAX_BODY = 10_000;

export async function dispatch(req: Request, segments: string[]): Promise<Response> {
  try {
    const url = new URL(req.url);
    const { route, params, pathExists } = match(req.method, segments);
    // 每次请求都重新读环境变量里的令牌; 演示模式(没配令牌)下匿名 = admin, 与以前完全一致。
    // 浏览器 EventSource 带不了请求头: 只有 SSE 接口认查询参数 ?token=(令牌会出现在访问日志里, 只宜局域网 / 演示用)
    const sse = route?.method === "GET" && route.path === "events/stream";
    const role: Role = effectiveRole(req, process.env, sse ? url.searchParams.get("token") : null);
    // 鉴权在路由匹配之后: 公开接口(whoami / privacy)不看令牌; 强制模式下匿名一律 401(包括不存在的路径, 不暴露接口清单); 角色不够 403
    const need = route ? minLevel(route) : LEVEL.family;
    if (role === "anonymous" && need > 0) return fail(401, "unauthorized", "缺少或错误的访问令牌");
    if (!route) return pathExists ? fail(405, "method_not_allowed", "该接口不支持此方法") : fail(404, "not_found", "接口不存在, GET / 查看列表");
    if (LEVEL[role] < need) return fail(403, "forbidden", forbiddenMessage(route, role));
    let body: unknown = {};
    // DELETE 不带请求体(与 GET 同样处理); 其余方法只收 application/json, 顺带挡掉跨站表单提交
    if (req.method !== "GET" && req.method !== "DELETE") {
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
    return await route.run({ params, query: url.searchParams, body, role });
  } catch (err) {
    console.error("[home-care api]", err);
    return fail(500, "server_error", "服务器内部错误");
  }
}
