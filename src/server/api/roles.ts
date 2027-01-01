// 角色与访问令牌。每次请求都重新读环境变量(不在模块加载时缓存), 便于测试与运维换令牌; 比较用 timingSafeEqual。
// - 演示模式: 没有配置任何令牌 → 匿名即 admin, 全部接口可匿名访问(与以前的 authorized() 完全一致)。
// - 强制模式: 配置了任意一个令牌 → 匿名只能访问公开接口(whoami / privacy), 其余按 家属(1) < 护理(2) < 管理员(3)。
// 请求头: x-api-key: <令牌>, 或 Authorization: Bearer <令牌>。旧的 HOME_CARE_API_TOKEN 等价 admin(向后兼容, ROS bridge 用它)。
// 文末: 登录失败限速 attemptLimiter(内存, 按客户端地址统计出示了不同错令牌的请求)。
import { createHash, timingSafeEqual } from "node:crypto";

export type Role = "anonymous" | "family" | "caregiver" | "admin";
/** 路由的最低角色: 省略 = family(强制模式下匿名 401); "public" = 不看令牌。 */
export type Access = "public" | "family" | "caregiver" | "admin";
export const LEVEL = { public: 0, anonymous: 0, family: 1, caregiver: 2, admin: 3 } as const satisfies Record<Role | Access, number>;
const ROLE_LABEL: Record<Role | Access, string> = { public: "公开", anonymous: "匿名", family: "家属", caregiver: "护理", admin: "管理员" };

/** [角色, 环境变量]; 旧令牌排在最后只作兜底, 同一请求命中多个令牌取最高。 */
const TOKENS: [role: Role, env: string][] = [
  ["admin", "HOME_CARE_TOKEN_ADMIN"],
  ["caregiver", "HOME_CARE_TOKEN_CAREGIVER"],
  ["family", "HOME_CARE_TOKEN_FAMILY"],
  ["admin", "HOME_CARE_API_TOKEN"],
];

type Env = Record<string, string | undefined>;

/** 长度不同直接 false(timingSafeEqual 要求等长)。 */
function same(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const configured = (env: Env) => TOKENS.filter(([, name]) => !!env[name]);

/** 是否配置了任意一个令牌(= 强制模式)。空字符串视为未设置。 */
export const tokensConfigured = (env: Env = process.env): boolean => configured(env).length > 0;

/** 请求里出示的令牌: x-api-key 优先, 其次 Authorization: Bearer <令牌>(与前身的 authorized() 一致); 都没有 → null。 */
export const presented = (req: Request): string | null => req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;

/** 本次请求实际参与比对的令牌: SSE(events/stream)带不了请求头, 由 dispatch 从 ?token= 取出传入; 其余接口只看请求头。 */
export const tokenOf = (req: Request, queryToken?: string | null): string | null => queryToken ?? presented(req);

/** 命中的最高角色; 没命中 → anonymous; 演示模式(没配任何令牌)→ admin(不看请求头)。 */
export function roleOf(token: string | null | undefined, env: Env = process.env): Role {
  const active = configured(env);
  if (!active.length) return "admin"; // 演示模式
  let role: Role = "anonymous";
  if (token) for (const [r, name] of active) if (same(token, env[name]!)) role = LEVEL[r] > LEVEL[role] ? r : role;
  return role;
}

/** 请求的角色。overrideToken 只给带不了请求头的 SSE(events/stream)用: 由 dispatch 从 ?token= 取出后传入。 */
export const effectiveRole = (req: Request, env: Env = process.env, overrideToken?: string | null): Role => roleOf(tokenOf(req, overrideToken), env);

/** 路由的最低级别: 没标注的路由默认 ≥ family。 */
export const minLevel = (route: { role?: Access }): number => LEVEL[route.role ?? "family"];
export const atLeast = (role: Role, need: Exclude<Access, "public">): boolean => LEVEL[role] >= LEVEL[need];

/** whoami 用: 该角色能看到什么。 */
export const capabilitiesOf = (role: Role) => ({ names: atLeast(role, "family"), rawVitals: atLeast(role, "caregiver"), admin: atLeast(role, "admin") });
export const forbiddenMessage = (route: { role?: Access }, role: Role) => `需要${ROLE_LABEL[route.role ?? "family"]}及以上角色(当前: ${ROLE_LABEL[role]})`;

// 登录失败限速(防止在线穷举口令; docs/privacy.md §8)。内存实现, 单进程, 重启即清; 只在强制模式下由 dispatch 调用。
// 按"客户端地址"统计"出示了令牌却没命中"的请求, 窗口内同一个令牌只算一次(只记令牌的 SHA-256 前 16 位, 不存令牌本身):
// 60 s 滑动窗口内出现 20 个不同的错令牌 → 之后 60 s 该地址凡带令牌的请求一律 429(正确令牌也不例外)。
// 同一个错令牌重复再多次也不计数: 某个页面拿着过期令牌轮询, 不会把同地址(直连时共用 local 桶)的其他人锁在门外; 穷举则必然要换令牌, 照样被拦。
// 不带令牌的请求完全不受影响。条目上限 1000(超出丢最久没更新的, 封禁中的条目同样会被 1000 个更新的地址挤掉 = 提前解封), 过期项随失败请求定期清理, 不另起定时器。日志与错误消息里只有地址, 没有令牌。
// 地址由文末 clientAddress() 决定: 默认一律 local(不认客户端可控的 x-forwarded-for), 设了 HOME_CARE_TRUST_PROXY=1 才按该头分桶。
// 共用 local 桶时, 别人发 20 个不同错令牌也能触发封禁; 为了不把已登录的页面和机器人桥锁在门外, 封禁期内"近 10 分钟用正确令牌成功过的指纹"(knownGood)
// 照常放行 —— 穷举者的每个猜测从没成功过, 封禁期内照样 429、不比对, 所以限速对穷举仍然有效(docs/privacy.md §8)。
export const ATTEMPT_WINDOW_MS = 60_000;
export const ATTEMPT_MAX_FAILURES = 20;
export const ATTEMPT_BLOCK_MS = 60_000;
export const ATTEMPT_MAX_ENTRIES = 1000;
export const ATTEMPT_MESSAGE = "口令尝试次数过多，请一分钟后再试";

type AttemptRecord = { fails: Map<string, number>; blockedUntil: number }; // 令牌指纹 → 最近一次失败时间
const attempts = new Map<string, AttemptRecord>(); // Map 按插入顺序遍历: 最久没更新的排在最前
let sweptAt = 0;
const inWindow = (t: number, now: number) => t > now - ATTEMPT_WINDOW_MS;
/** 最多每 60 s 一次(随失败请求触发): 清掉"封禁已到期且窗口内没有失败"的地址。 */
function sweep(now: number) {
  if (now - sweptAt < ATTEMPT_WINDOW_MS) return;
  sweptAt = now;
  for (const [ip, rec] of attempts) if (rec.blockedUntil <= now && ![...rec.fails.values()].some((t) => inWindow(t, now))) attempts.delete(ip);
}

/** 限速用的令牌指纹: SHA-256 前 16 位(内存里不存令牌本身; 只对带令牌的请求算, 开销可忽略)。 */
export function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export const attemptLimiter = {
  /** 记一次失败(同一地址同一令牌指纹在窗口内只算一次); 返回这次是否触发了封禁(调用方据此记一条不含令牌的日志)。 */
  noteFailure(ip: string, key: string): boolean {
    const now = Date.now();
    sweep(now);
    let rec = attempts.get(ip);
    if (!rec) {
      const oldest = attempts.keys().next();
      if (attempts.size >= ATTEMPT_MAX_ENTRIES && !oldest.done) attempts.delete(oldest.value);
      rec = { fails: new Map(), blockedUntil: 0 };
    }
    attempts.delete(ip); // 重新插入 = 挪到 Map 末尾(最近更新过的最后才淘汰)
    for (const [k, t] of rec.fails) if (!inWindow(t, now)) rec.fails.delete(k);
    rec.fails.delete(key); // 同样挪到末尾
    rec.fails.set(key, now);
    attempts.set(ip, rec);
    if (rec.fails.size >= ATTEMPT_MAX_FAILURES && rec.blockedUntil <= now) {
      rec.blockedUntil = now + ATTEMPT_BLOCK_MS;
      return true;
    }
    return false;
  },
  /** 该地址是否处于封禁期(只影响带令牌的请求)。 */
  isBlocked(ip: string): boolean {
    return (attempts.get(ip)?.blockedUntil ?? 0) > Date.now();
  },
  /** 清空全部记录(含 knownGood; 测试用)。 */
  reset(): void {
    attempts.clear();
    goodTokens.clear();
  },
};

/** 近 10 分钟内用正确令牌成功访问过的指纹(上限 500, 超出丢最久的; 只记指纹, 不存令牌)。指纹不赋予任何权限, 只决定"封禁期内要不要先 429"。 */
export const KNOWN_GOOD_MS = 600_000;
export const KNOWN_GOOD_MAX = 500;
const goodTokens = new Map<string, number>(); // 指纹 → 最近一次成功时间(最近更新的在最后)
export const knownGood = {
  note(key: string): void {
    goodTokens.delete(key);
    goodTokens.set(key, Date.now());
    if (goodTokens.size > KNOWN_GOOD_MAX) {
      const oldest = goodTokens.keys().next();
      if (!oldest.done) goodTokens.delete(oldest.value);
    }
  },
  has(key: string): boolean {
    const at = goodTokens.get(key);
    if (at === undefined) return false;
    if (Date.now() - at > KNOWN_GOOD_MS) {
      goodTokens.delete(key);
      return false;
    }
    return true;
  },
};

/** 限速用的客户端地址。
 *  默认(直连, 或代理没有覆盖 x-forwarded-for)所有客户端共用 "local" 一个桶: 直连时请求头完全由客户端决定, x-forwarded-for 想填什么就填什么 ——
 *  照单全收的话, 每个请求换一个地址就永远凑不满 20 次, 限速形同虚设(审查 R3 实测: 轮换该头 45 个不同错令牌无一 429)。
 *  所以只有显式设了 HOME_CARE_TRUST_PROXY=1(部署在会覆盖该头的反向代理后面, 见 docs/privacy.md §8)才按该头的第一个地址计(有的代理会带端口, 去掉)。
 *  该头由客户端提供、会当 Map 的键并进日志: 去掉控制字符, 最长 64 个字符。 */
export function clientAddress(req: Request, env: Env = process.env): string {
  if (env.HOME_CARE_TRUST_PROXY !== "1") return "local";
  const first = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  const ip = first.replace(/^\[(.*)\](?::\d+)?$/, "$1").replace(/^([\d.]+):\d+$/, "$1"); // "[::1]:443" → "::1"; "1.2.3.4:5678" → "1.2.3.4"
  return ip.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64) || "local";
}
