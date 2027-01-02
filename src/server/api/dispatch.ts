// 角色分级鉴权 / 登录失败限速 / 请求体限制 / 错误兜底。
import { fail, match } from "./routes";
import { ATTEMPT_MESSAGE, LEVEL, attemptLimiter, clientAddress, forbiddenMessage, knownGood, minLevel, roleOf, tokenKey, tokenOf, tokensConfigured, type Role } from "./roles";

const MAX_BODY = 10_000;

export async function dispatch(req: Request, segments: string[]): Promise<Response> {
  try {
    const url = new URL(req.url);
    const { route, params, pathExists } = match(req.method, segments);
    // 每次请求都重新读环境变量里的令牌; 演示模式(没配令牌)下匿名 = admin, 与以前完全一致。
    // 浏览器 EventSource 带不了请求头: 只有 SSE 接口认查询参数 ?token=(令牌会出现在访问日志里, 只宜局域网 / 演示用)
    const sse = route?.method === "GET" && route.path === "events/stream";
    const queryToken = sse ? url.searchParams.get("token") : null;
    const token = tokenOf(req, queryToken);
    const role: Role = roleOf(token, process.env);
    // 登录失败限速(roles.ts attemptLimiter)只在强制模式下生效, 且只看带令牌的请求: 演示模式没有口令可猜, 行为与以前完全一致。
    // 封禁中的地址: 近 10 分钟成功过的令牌照常(已登录的页面、机器人桥不被别人的错令牌连累), 其余一律 429、不比对 —— 穷举者从没成功过, 每个猜测在封禁期内都得不到答复。
    // 没封禁时: 出示了令牌却没命中 → 记一次失败(同一错令牌窗口内只算一次, 过期令牌的页面轮询不会连累别人); 命中 → 记入 knownGood。不带令牌的请求不计也不拦。
    if (token && tokensConfigured()) {
      const address = clientAddress(req);
      const key = tokenKey(token);
      if (attemptLimiter.isBlocked(address) && !knownGood.has(key)) return fail(429, "too_many_attempts", ATTEMPT_MESSAGE);
      if (role === "anonymous") {
        if (attemptLimiter.noteFailure(address, key)) console.warn(`[home-care api] 口令尝试次数过多, 60 s 内该地址没成功过的令牌一律 429(too_many_attempts): address=${JSON.stringify(address)}`); // 只记地址, 不记令牌
      } else knownGood.note(key);
    }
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
    return await route.run({ params, query: url.searchParams, body, role, session: token ? tokenKey(token) : "anonymous" });
  } catch (err) {
    console.error("[home-care api]", err);
    return fail(500, "server_error", "服务器内部错误");
  }
}
