// M5 身份映射加密 + 角色分级: 纯单测(不连数据库, 不需要服务)。
// 覆盖: AES-256-GCM 往返 / 密文格式与 AAD(篡改 / 换行 / 换字段) / 旧版明文 / 密钥解析 / roleOf 矩阵 / 接口最低角色表。
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { aadOf, decryptField, encryptField, IDENTITY_PREFIX, IdentityKeyError, isEncrypted, parseIdentityKey, readField } from "../src/server/core/identity-crypto";
import { capabilitiesOf, effectiveRole, LEVEL, minLevel, presented, roleOf, tokensConfigured } from "../src/server/api/roles";

const key = parseIdentityKey(randomBytes(32).toString("base64"));
const otherKey = parseIdentityKey(randomBytes(32).toString("hex"));
const parts = (stored: string) => stored.slice(IDENTITY_PREFIX.length).split(":");
/** 翻转 base64 解码后第一个字节的最低位, 再编码回去 */
const flip = (b64: string) => Buffer.from(Buffer.from(b64, "base64").map((b, i) => (i === 0 ? b ^ 1 : b))).toString("base64");

describe("身份映射加密(AES-256-GCM, 纯函数)", () => {
  it("往返: 称呼与联系方式加密后能解开; 同一明文两次加密的密文不同(随机 IV); 密文里不出现明文", () => {
    for (const [elderId, field, text] of [
      ["A01", "display_name", "张奶奶"], ["A02", "family_contact", "女儿 138****0000(演示)"],
      ["A01", "family_contact", ""], ["A02", "display_name", "李爷爷 👍"], ["A01", "display_name", "v1:看起来像密文的称呼"],
    ] as const) {
      const stored = encryptField(key, elderId, field, text);
      expect(isEncrypted(stored), text).toBe(true);
      expect(decryptField(key, elderId, field, stored), text).toBe(text);
      expect(readField(key, elderId, field, stored), text).toBe(text);
      if (text.replace("v1:", "")) expect(stored).not.toContain(text.replace("v1:", ""));
      expect(encryptField(key, elderId, field, text)).not.toBe(stored);
    }
  });

  it("密文格式 v1:<iv base64>:<密文 base64>:<tag base64>, 长度 12 / 明文字节数 / 16", () => {
    const stored = encryptField(key, "A01", "display_name", "张奶奶");
    const [iv, ct, tag] = parts(stored);
    expect(stored.startsWith("v1:")).toBe(true);
    expect(stored.split(":")).toHaveLength(4);
    expect(Buffer.from(iv, "base64")).toHaveLength(12);
    expect(Buffer.from(ct, "base64")).toHaveLength(Buffer.byteLength("张奶奶"));
    expect(Buffer.from(tag, "base64")).toHaveLength(16);
  });

  it("AAD = identity:elder_identity:<编号>:<字段>", () => {
    expect(aadOf("A01", "display_name").toString()).toBe("identity:elder_identity:A01:display_name");
    expect(aadOf("A02", "family_contact").toString()).toBe("identity:elder_identity:A02:family_contact");
  });

  it("换行 / 换字段 / 换密钥 / 篡改 iv·密文·tag 都解不开: decryptField 抛错, readField 返回 null", () => {
    const stored = encryptField(key, "A01", "display_name", "张奶奶");
    const [iv, ct, tag] = parts(stored);
    expect(() => decryptField(key, "A02", "display_name", stored)).toThrow(); // 换行
    expect(() => decryptField(key, "A01", "family_contact", stored)).toThrow(); // 换字段
    expect(() => decryptField(otherKey, "A01", "display_name", stored)).toThrow(); // 换密钥
    for (const bad of [`${IDENTITY_PREFIX}${flip(iv)}:${ct}:${tag}`, `${IDENTITY_PREFIX}${iv}:${flip(ct)}:${tag}`, `${IDENTITY_PREFIX}${iv}:${ct}:${flip(tag)}`, `${IDENTITY_PREFIX}${iv}:${ct}:${tag.slice(0, 8)}`]) {
      expect(() => decryptField(key, "A01", "display_name", bad)).toThrow();
      expect(readField(key, "A01", "display_name", bad)).toBeNull();
    }
    expect(readField(key, "A02", "display_name", stored)).toBeNull();
    expect(readField(key, "A01", "family_contact", stored)).toBeNull();
    expect(readField(otherKey, "A01", "display_name", stored)).toBeNull();
    // 编号 + 字段 + 密钥都对才解得开
    expect(readField(key, "A01", "display_name", stored)).toBe("张奶奶");
  });

  it("格式损坏的 v1: 值 → readField 返回 null, 不抛错", () => {
    for (const bad of ["v1:", "v1:x", `v1:${parts(encryptField(key, "A01", "display_name", "张奶奶"))[0]}`, "v1::", "v1:!!!!:????:....", "v1:AAAA:AAAA:AAAA"]) {
      expect(isEncrypted(bad), bad).toBe(true);
      expect(readField(key, "A01", "display_name", bad), bad).toBeNull();
    }
    expect(() => decryptField(key, "A01", "display_name", "v1:x")).toThrow();
  });

  it("旧版明文: 不以 v1: 开头就当明文原样返回(兼容老库); null → null", () => {
    expect(isEncrypted("张奶奶")).toBe(false);
    expect(isEncrypted(null)).toBe(false);
    expect(isEncrypted(undefined)).toBe(false);
    expect(decryptField(key, "A01", "display_name", "张奶奶")).toBe("张奶奶");
    expect(readField(key, "A01", "display_name", "张奶奶")).toBe("张奶奶");
    expect(readField(key, "A01", "family_contact", null)).toBeNull();
  });
});

describe("密钥解析", () => {
  it("接受 32 字节的 base64 / base64url / 64 位 hex(允许首尾空白)", () => {
    const bytes = randomBytes(32);
    expect(parseIdentityKey(bytes.toString("base64"))).toEqual(bytes);
    expect(parseIdentityKey(bytes.toString("base64url"))).toEqual(bytes);
    expect(parseIdentityKey(bytes.toString("hex"))).toEqual(bytes);
    expect(parseIdentityKey(bytes.toString("hex").toUpperCase())).toEqual(bytes);
    expect(parseIdentityKey(`  ${bytes.toString("base64")}\n`)).toEqual(bytes);
  });

  it("长度或格式不对 → IdentityKeyError, 消息里不回显输入", () => {
    const b64 = (n: number) => randomBytes(n).toString("base64");
    for (const bad of [b64(31), b64(33), b64(16), "", "   ", "abc", "not a key", randomBytes(32).toString("hex").slice(0, 63), randomBytes(31).toString("hex")]) {
      let err: unknown;
      try {
        parseIdentityKey(bad);
      } catch (e) {
        err = e;
      }
      expect(err, JSON.stringify(bad)).toBeInstanceOf(IdentityKeyError);
      expect((err as Error).message).toContain("HOME_CARE_IDENTITY_KEY");
      if (bad.trim()) expect((err as Error).message).not.toContain(bad.trim());
    }
    // 恰好像 hex 的 64 个字符按 hex 解(优先), 结果仍是 32 字节
    expect(parseIdentityKey("0123456789abcdef".repeat(4))).toHaveLength(32);
  });
});

const F = "HOME_CARE_TOKEN_FAMILY";
const C = "HOME_CARE_TOKEN_CAREGIVER";
const A = "HOME_CARE_TOKEN_ADMIN";
const LEGACY = "HOME_CARE_API_TOKEN";
const FULL = { [F]: "fam-token", [C]: "cg-token", [A]: "adm-token" };
const req = (headers?: Record<string, string>) => new Request("http://x/api/state", { headers });

describe("角色与令牌(roles)", () => {
  it("演示模式(没配任何令牌): 匿名即 admin, 错令牌也是 admin(不看请求头); tokensConfigured = false", () => {
    expect(tokensConfigured({})).toBe(false);
    for (const v of [undefined, null, "", "wrong", "Bearer wrong"]) expect(roleOf(v, {}), String(v)).toBe("admin");
    expect(effectiveRole(req(), {})).toBe("admin");
    expect(effectiveRole(req({ "x-api-key": "wrong" }), {})).toBe("admin");
  });

  it("空字符串的令牌变量视为未设置", () => {
    const blank = { [F]: "", [C]: "", [A]: "", [LEGACY]: "" };
    expect(tokensConfigured(blank)).toBe(false);
    expect(roleOf("x", blank)).toBe("admin");
  });

  it("强制模式: 匿名 / 错令牌 → anonymous; 三个角色各自命中; 另一角色的令牌串不认", () => {
    expect(tokensConfigured(FULL)).toBe(true);
    expect(roleOf(undefined, FULL)).toBe("anonymous");
    expect(roleOf("", FULL)).toBe("anonymous");
    expect(roleOf("wrong", FULL)).toBe("anonymous");
    expect(roleOf("fam-token", FULL)).toBe("family");
    expect(roleOf("cg-token", FULL)).toBe("caregiver");
    expect(roleOf("adm-token", FULL)).toBe("admin");
    // 只配一个令牌也是强制模式
    expect(tokensConfigured({ [F]: "fam-token" })).toBe(true);
    expect(roleOf(undefined, { [F]: "fam-token" })).toBe("anonymous");
    expect(roleOf("fam-token", { [F]: "fam-token" })).toBe("family");
    expect(roleOf("adm-token", { [F]: "fam-token" })).toBe("anonymous");
    for (const name of [F, C, A, LEGACY]) expect(tokensConfigured({ [name]: "t" }), name).toBe(true);
  });

  it("多令牌取最高; Authorization: Bearer 与 x-api-key 等价, x-api-key 优先(与以前一致)", () => {
    expect(roleOf("same", { [F]: "same", [C]: "same", [A]: "same" })).toBe("admin");
    expect(roleOf("same", { [F]: "same", [C]: "same" })).toBe("caregiver");
    expect(roleOf("same", { [F]: "same", [A]: "same" })).toBe("admin");
    expect(roleOf("Bearer fam-token", FULL)).toBe("anonymous"); // roleOf 只认裸令牌; Bearer 前缀由 presented() 从 Authorization 头去掉
    expect(presented(req({ authorization: "Bearer cg-token" }))).toBe("cg-token");
    expect(presented(req({ "x-api-key": "Bearer cg-token" }))).toBe("Bearer cg-token"); // x-api-key 原样, 不去前缀(与以前一致)
    expect(presented(req({ authorization: "cg-token" }))).toBe("cg-token");
    expect(effectiveRole(req({ authorization: "Bearer cg-token" }), FULL)).toBe("caregiver");
    expect(effectiveRole(req({ "x-api-key": "adm-token" }), FULL)).toBe("admin");
    expect(effectiveRole(req({ "x-api-key": "wrong", authorization: "Bearer fam-token" }), FULL)).toBe("anonymous");
    expect(effectiveRole(req({ authorization: "Basic fam-token" }), FULL)).toBe("anonymous"); // 只认 Bearer
    expect(effectiveRole(req({ authorization: "fam-token" }), FULL)).toBe("family");
    expect(presented(req())).toBeNull();
  });

  it("旧令牌 HOME_CARE_API_TOKEN 等价 admin: 单独配置 / 与新令牌并存", () => {
    const legacy = { [LEGACY]: "legacy-token" };
    expect(tokensConfigured(legacy)).toBe(true);
    expect(roleOf("legacy-token", legacy)).toBe("admin");
    expect(roleOf(undefined, legacy)).toBe("anonymous");
    expect(roleOf("fam-token", legacy)).toBe("anonymous");
    expect(roleOf("legacy-token", { ...FULL, ...legacy })).toBe("admin");
    expect(roleOf("fam-token", { ...FULL, ...legacy })).toBe("family");
    expect(roleOf("fam-token", { ...FULL, [LEGACY]: "fam-token" })).toBe("admin"); // 与旧令牌串相同 → 取最高
  });

  it("默认读 process.env: 每次调用都重新读, 改环境变量立即生效(不在模块加载时缓存)", () => {
    vi.stubEnv(F, ""); vi.stubEnv(C, ""); vi.stubEnv(A, ""); vi.stubEnv(LEGACY, "");
    expect(roleOf("x")).toBe("admin");
    vi.stubEnv(C, "cg-token");
    expect(roleOf("cg-token")).toBe("caregiver");
    expect(roleOf("x")).toBe("anonymous");
    vi.stubEnv(C, "rotated");
    expect(roleOf("cg-token")).toBe("anonymous");
    expect(roleOf("rotated")).toBe("caregiver");
    vi.stubEnv(C, "");
    expect(roleOf("rotated")).toBe("admin");
  });

  it("能力矩阵: names ≥ 家属, rawVitals ≥ 护理, admin = 管理员; LEVEL 0/1/2/3", () => {
    expect(LEVEL).toMatchObject({ public: 0, anonymous: 0, family: 1, caregiver: 2, admin: 3 });
    expect(capabilitiesOf("anonymous")).toEqual({ names: false, rawVitals: false, admin: false });
    expect(capabilitiesOf("family")).toEqual({ names: true, rawVitals: false, admin: false });
    expect(capabilitiesOf("caregiver")).toEqual({ names: true, rawVitals: true, admin: false });
    expect(capabilitiesOf("admin")).toEqual({ names: true, rawVitals: true, admin: true });
    expect(minLevel({})).toBe(LEVEL.family);
    expect(minLevel({ role: "public" })).toBe(0);
    expect(minLevel({ role: "caregiver" })).toBe(LEVEL.caregiver);
  });
});

// 路由表所在的模块会顺带加载 @/db(模块加载时读 DATABASE_URL, 但不发起连接): 给个占位值, 这里只查表不执行。
type RoutesModule = typeof import("../src/server/api/routes");
type MethodPath = readonly [method: string, path: string];
let routes: RoutesModule["routes"];
let match: RoutesModule["match"];
const roleOfRoute = (method: string, path: string) => {
  const m = match(method, path.split("/"));
  expect(m.route, `${method} ${path}`).not.toBeNull();
  return m.route!.role ?? "family";
};

describe("接口最低角色表", () => {
  const PUBLIC: MethodPath[] = [["GET", "privacy"], ["GET", "whoami"]];
  const CAREGIVER: MethodPath[] = [["GET", "vitals"], ["GET", "events"], ["GET", "export/notifications.jsonl"], ["GET", "export/patrol.jsonl"], ["PUT", "med/schedules"], ["POST", "voice"], ["POST", "chat"]];
  const ADMIN: MethodPath[] = [["POST", "sim/band"], ["POST", "sim/fault"], ["POST", "sim/step"], ["POST", "reset"], ["PATCH", "config"], ["POST", "config/reset"], ["POST", "robot/mode"], ["POST", "llm"], ["POST", "llm/mock"], ["GET", "identity"], ["PUT", "identity/:id"], ["DELETE", "identity/:id"], ["POST", "identity/migrate"], ["POST", "bracelet/ingest"], ["POST", "person"], ["POST", "robot/action-result"]];
  const FAMILY: MethodPath[] = [
    ["GET", "state"], ["GET", "notifications"], ["GET", "alerts"], ["GET", "alerts/:id"], ["GET", "tasks"], ["GET", "tasks/:id"], ["GET", "patrol/logs"], ["GET", "patrol/reports"], ["GET", "patrol/reports/:id"],
    ["GET", "summary"], ["GET", "metrics"], ["GET", "llm"], ["GET", "events/stream"], ["POST", "elder/reply"], ["POST", "task"], ["POST", "fetch/confirm"], ["POST", "fetch/taken"],
    ["POST", "health/ack"], ["POST", "health/respond"], ["GET", "emergency"], ["POST", "emergency/:id/ack"], ["POST", "notifications/:id/read"], ["GET", "config"], ["GET", "layout"],
    ["GET", "med/logs"], ["POST", "med/trigger"], ["POST", "med/ack"], ["GET", "robot/action"], ["POST", "robot/estop"],
  ];
  const listed = (group: MethodPath[]) => group.map(([m, p]) => `${m} /api/${p}`).sort();
  const atLevel = (level: number) => routes.filter((r) => minLevel(r) === level).map((r) => `${r.method} /api/${r.path}`).sort();

  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://unused:unused@127.0.0.1:1/unused");
    ({ routes, match } = await import("../src/server/api/routes"));
  });
  afterAll(() => vi.unstubAllEnvs());

  it("公开(不看令牌): 只有 privacy / whoami", () => {
    for (const [m, p] of PUBLIC) expect(roleOfRoute(m, p), p).toBe("public");
    expect(atLevel(0)).toEqual(listed(PUBLIC));
  });

  it("≥ 护理: 原始读数 / 事件流 / 两个导出 / 服药计划 / 文本注入(voice, chat)", () => {
    for (const [m, p] of CAREGIVER) expect(roleOfRoute(m, p), p).toBe("caregiver");
    expect(atLevel(LEVEL.caregiver)).toEqual(listed(CAREGIVER));
  });

  it("= 管理员: 仿真 / reset / 参数 / 执行器切换 / LLM 切换 / 身份映射(含家属联系方式) / 设备上报(手环读数, 人体检测, 动作结果)", () => {
    for (const [m, p] of ADMIN) expect(roleOfRoute(m, p), `${m} ${p}`).toBe("admin");
    expect(atLevel(LEVEL.admin)).toEqual(listed(ADMIN));
    // 提到联系方式的只有 admin 的 identity 接口
    expect(routes.filter((r) => /联系方式/.test(r.help)).map((r) => `${r.method} ${r.path}`)).toEqual(["GET identity"]);
    expect(routes.filter((r) => /family_contact/.test(r.help)).map((r) => `${r.method} ${r.path}`)).toEqual(["PUT identity/:id"]);
  });

  it("其余默认 ≥ 家属(未标注 role): 总览 / 通知 / 告警 / 任务 / 报告 / 摘要 / 语音 / GET llm 状态 / SSE / 机器人桥接 ...", () => {
    for (const [m, p] of FAMILY) {
      expect(roleOfRoute(m, p), `${m} ${p}`).toBe("family");
      expect(match(m, p.split("/")).route!.role, `${m} ${p}`).toBeUndefined();
    }
    expect(atLevel(LEVEL.family)).toEqual(listed(FAMILY));
  });

  it("表里每条路由都在四组之一(公开 / 护理 / 管理员 / 默认家属), 没有漏审的", () => {
    expect(routes.map((r) => `${r.method} /api/${r.path}`).sort()).toEqual([...PUBLIC, ...CAREGIVER, ...ADMIN, ...FAMILY].map(([m, p]) => `${m} /api/${p}`).sort());
  });
});
