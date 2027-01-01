// 角色与访问令牌。每次请求都重新读环境变量(不在模块加载时缓存), 便于测试与运维换令牌; 比较用 timingSafeEqual。
// - 演示模式: 没有配置任何令牌 → 匿名即 admin, 全部接口可匿名访问(与以前的 authorized() 完全一致)。
// - 强制模式: 配置了任意一个令牌 → 匿名只能访问公开接口(whoami / privacy), 其余按 家属(1) < 护理(2) < 管理员(3)。
// 请求头: x-api-key: <令牌>, 或 Authorization: Bearer <令牌>。旧的 HOME_CARE_API_TOKEN 等价 admin(向后兼容, ROS bridge 用它)。
import { timingSafeEqual } from "node:crypto";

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

/** 命中的最高角色; 没命中 → anonymous; 演示模式(没配任何令牌)→ admin(不看请求头)。 */
export function roleOf(token: string | null | undefined, env: Env = process.env): Role {
  const active = configured(env);
  if (!active.length) return "admin"; // 演示模式
  let role: Role = "anonymous";
  if (token) for (const [r, name] of active) if (same(token, env[name]!)) role = LEVEL[r] > LEVEL[role] ? r : role;
  return role;
}

/** 请求的角色。overrideToken 只给带不了请求头的 SSE(events/stream)用: 由 dispatch 从 ?token= 取出后传入。 */
export const effectiveRole = (req: Request, env: Env = process.env, overrideToken?: string | null): Role => roleOf(overrideToken ?? presented(req), env);

/** 路由的最低级别: 没标注的路由默认 ≥ family。 */
export const minLevel = (route: { role?: Access }): number => LEVEL[route.role ?? "family"];
export const atLeast = (role: Role, need: Exclude<Access, "public">): boolean => LEVEL[role] >= LEVEL[need];

/** whoami 用: 该角色能看到什么。 */
export const capabilitiesOf = (role: Role) => ({ names: atLeast(role, "family"), rawVitals: atLeast(role, "caregiver"), admin: atLeast(role, "admin") });
export const forbiddenMessage = (route: { role?: Access }, role: Role) => `需要${ROLE_LABEL[route.role ?? "family"]}及以上角色(当前: ${ROLE_LABEL[role]})`;
