// M5 身份映射加密 + 角色分级: HTTP 集成测试。不经 HTTP 服务器, 进程内直接调用 dispatch()(与 src/app/api/[...path]/route.ts 做的事相同)。
// 需要专用测试库(全新的空库, 首次自动建表; 会清空它的业务数据与身份映射):
//   HOME_CARE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/app_db npx vitest run tests/roles_http.test.ts
// 注意: 不调用 /api/events/stream(SSE 流会挂住; 它的最低角色在 tests/identity.test.ts 的路由表里查)。
// 第一组(登录失败限速 attemptLimiter / clientAddress)是纯函数与内存对象, 不需要数据库, 不给测试库也会跑。
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ATTEMPT_BLOCK_MS, ATTEMPT_MAX_ENTRIES, ATTEMPT_MAX_FAILURES, ATTEMPT_MESSAGE, ATTEMPT_WINDOW_MS, KNOWN_GOOD_MAX, KNOWN_GOOD_MS, attemptLimiter, clientAddress, knownGood, tokenKey } from "@/server/api/roles";

const TEST_URL = process.env.HOME_CARE_TEST_DATABASE_URL;
type Json = Record<string, any>;
const TOKENS = ["HOME_CARE_TOKEN_FAMILY", "HOME_CARE_TOKEN_CAREGIVER", "HOME_CARE_TOKEN_ADMIN", "HOME_CARE_API_TOKEN"] as const;

let dispatch: typeof import("@/server/api/dispatch").dispatch;
let identity: typeof import("@/server/identity");
let pg: Pool;
let dir: string;
let keyFile: string;

/** 与 catch-all 路由一致: 路径去掉 /api 前缀后按 / 切开交给 dispatch; 查询串留在 URL 上。 */
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const [p, qs] = path.split("?");
  const res = await dispatch(new Request(`http://x/api/${p}${qs ? `?${qs}` : ""}`, { method, headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) }), p.split("/"));
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, body: (type.includes("application/json") ? await res.json() : await res.text()) as Json };
}
const key = (token: string) => ({ "x-api-key": token });
/** 编号 → 称呼(没有称呼 = null), 便于断言"只显示编号" */
const names = (s: Json) => Object.fromEntries(s.elders.map((e: Json) => [e.elderId, e.name ?? null]));
const rows = async () => (await pg.query("select elder_id, display_name, family_contact from identity.elder_identity order by elder_id")).rows as { elder_id: string; display_name: string; family_contact: string | null }[];
const mode = async (file: string) => ((await stat(file)).mode & 0o777).toString(8);
/** 每个用例从干净的环境开始: 没有任何令牌(演示模式), 密钥文件指向临时目录, 登录失败限速的记录清空。不要直接传给 beforeEach: vitest 会把上下文当第一个参数传进来。 */
function resetEnv() {
  vi.unstubAllEnvs();
  vi.stubEnv("DATABASE_URL", TEST_URL!);
  vi.stubEnv("HOME_CARE_IDENTITY_KEY_FILE", keyFile);
  for (const t of TOKENS) vi.stubEnv(t, ""); // 清掉 shell 里可能带的令牌
  attemptLimiter.reset(); // 上一个用例留下的封禁不影响下一个用例
}
/** 预期会有的提示: 静音并统计 */
function quietWarn() {
  return vi.spyOn(console, "warn").mockImplementation(() => {});
}

beforeAll(async () => {
  if (!TEST_URL) return; // 没给测试库: 需要库的两组用例被 skipIf 跳过, 只有不需要库的那组在跑, 不连库
  // @/db 在模块加载时读 DATABASE_URL: 必须在动态 import 之前 stub
  vi.stubEnv("DATABASE_URL", TEST_URL);
  ({ dispatch } = await import("@/server/api/dispatch"));
  identity = await import("@/server/identity");
  const { ensureSchema } = await import("@/server/ensure-schema");
  await ensureSchema(); // 全新的库: 按 drizzle/ 迁移自动建表
  pg = new Pool({ connectionString: TEST_URL });
  // 从干净状态开始: 上一轮留下的身份映射是用已删除的临时密钥加密的; 删掉引擎状态, 下一次请求会重新播种
  await pg.query("truncate table events, vitals, alerts, alert_events, med_logs, tasks, task_events, notifications, patrol_logs, patrol_reports, emergency_calls, identity.elder_identity");
  await pg.query("delete from engine_state where id = 1");
  dir = await mkdtemp(join(tmpdir(), "laonainai-identity-"));
  keyFile = join(dir, "identity.key");
  resetEnv();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (!TEST_URL) return; // 没连过库(见 beforeAll)
  await pg?.end();
  const { pool } = await import("@/db");
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});

describe("登录失败限速: attemptLimiter(内存)与 clientAddress(纯函数, 不需要数据库)", () => {
  afterEach(() => attemptLimiter.reset());

  it("clientAddress: 默认(没设 HOME_CARE_TRUST_PROXY=1)不认 x-forwarded-for → 一律 local(直连时该头由客户端决定, 认了就能靠轮换地址绕过限速); 设了才取第一个地址(带端口的去掉端口), 控制字符去掉、超长截断", () => {
    const req = (headers: Record<string, string>) => new Request("http://x/api/whoami", { headers });
    // 默认不信任该头: 头填什么都一样(伪造的地址进不了限速表)
    vi.stubEnv("HOME_CARE_TRUST_PROXY", ""); // 壳里若带了该变量, 缺省环境这一段就不成立了
    try {
      for (const h of [{}, { "x-forwarded-for": "203.0.113.7, 10.0.0.1" }, { "x-forwarded-for": "1.2.3.4:5678" }, { "x-forwarded-for": "[::1]:443" }] as Record<string, string>[]) {
        expect(clientAddress(req(h)), JSON.stringify(h)).toBe("local"); // 环境变量缺省 = process.env(没设)
        expect(clientAddress(req(h), {}), JSON.stringify(h)).toBe("local");
        for (const v of ["", "0", "true", "yes"]) expect(clientAddress(req(h), { HOME_CARE_TRUST_PROXY: v }), `${JSON.stringify(h)}=${v}`).toBe("local"); // 只认 1
      }
    } finally {
      vi.unstubAllEnvs();
    }
    // 显式信任(部署在会覆盖该头的反向代理后面)才按第一个地址计
    const trust = { HOME_CARE_TRUST_PROXY: "1" };
    const addr = (headers: Record<string, string>) => clientAddress(req(headers), trust);
    expect(addr({})).toBe("local");
    expect(addr({ "x-forwarded-for": "" })).toBe("local");
    expect(addr({ "x-forwarded-for": ", 10.0.0.1" })).toBe("local"); // 第一个地址是空的
    expect(addr({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" })).toBe("203.0.113.7");
    expect(addr({ "x-forwarded-for": "  198.51.100.9 ,10.0.0.1" })).toBe("198.51.100.9");
    expect(addr({ "x-forwarded-for": "1.2.3.4:5678" })).toBe("1.2.3.4"); // 有的代理会带端口
    expect(addr({ "x-forwarded-for": "[::1]:443" })).toBe("::1");
    expect(addr({ "x-forwarded-for": "2001:db8::1" })).toBe("2001:db8::1");
    // 该头由客户端提供, 会当 Map 的键并进日志: 控制字符去掉、最长 64 个字符(请求头的值只能是 latin1)
    expect(addr({ "x-forwarded-for": "1.2.3.4\tforged log line" })).toBe("1.2.3.4forged log line");
    expect(addr({ "x-forwarded-for": `x${"\t"}y`.repeat(100) })).toBe("xy".repeat(32));
    // 只看 x-forwarded-for: 别的转发头不作数
    expect(addr({ "x-real-ip": "203.0.113.9", forward: "for=203.0.113.9" })).toBe("local");
  });

  it("滑动窗口: 60 s 内第 20 次失败才开始封禁, 封禁 60 s 后自动解除; 跨出窗口的旧失败不再计; 只封这个地址", () => {
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now); // 只换时钟, 不发请求、不碰数据库
    try {
      for (let i = 1; i < ATTEMPT_MAX_FAILURES; i++) expect(attemptLimiter.noteFailure("a", `k${i}`), `第 ${i} 次`).toBe(false);
      expect(attemptLimiter.isBlocked("a")).toBe(false);
      now += ATTEMPT_WINDOW_MS + 1; // 之前的 19 次已滑出 60 s 窗口
      expect(attemptLimiter.noteFailure("a", "k-new")).toBe(false); // 窗口里只剩这一次
      expect(attemptLimiter.isBlocked("a")).toBe(false);
      for (let i = 2; i < ATTEMPT_MAX_FAILURES; i++) attemptLimiter.noteFailure("a", `fresh-${i}`); // 再 18 个不同的, 窗口里共 19 个
      expect(attemptLimiter.noteFailure("a", "k-final")).toBe(true); // 第 20 个不同的错令牌: 开始封禁
      expect(attemptLimiter.isBlocked("a")).toBe(true);
      now += ATTEMPT_BLOCK_MS - 1;
      expect(attemptLimiter.isBlocked("a")).toBe(true);
      now += 1;
      expect(attemptLimiter.isBlocked("a")).toBe(false); // 封禁到期(当初那 20 个也早已出窗, 不会立刻再封)
      expect(attemptLimiter.noteFailure("a", "k-after")).toBe(false);
      // 别的地址各自计数: b 只有 1 次失败, 不受 a 影响
      expect(attemptLimiter.noteFailure("b", "kb")).toBe(false);
      expect(attemptLimiter.isBlocked("b")).toBe(false);
      attemptLimiter.reset();
      expect(attemptLimiter.isBlocked("a")).toBe(false);
      expect(attemptLimiter.isBlocked("b")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("同一个错令牌在窗口内只算一次: 过期令牌的页面反复轮询不会封禁; 穷举(每次换令牌)第 20 个不同的才封; 指纹不等于令牌本身", () => {
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const stale = tokenKey("expired-token-from-an-old-page");
      for (let i = 0; i < 500; i++) expect(attemptLimiter.noteFailure("local", stale)).toBe(false); // 页面每秒轮询也只算 1 次
      expect(attemptLimiter.isBlocked("local")).toBe(false);
      for (let i = 1; i < ATTEMPT_MAX_FAILURES - 1; i++) expect(attemptLimiter.noteFailure("local", tokenKey(`guess-${i}`)), `第 ${i} 个`).toBe(false); // 窗口内 1 + 18 个不同令牌 = 19
      expect(attemptLimiter.isBlocked("local")).toBe(false);
      expect(attemptLimiter.noteFailure("local", tokenKey("guess-final"))).toBe(true); // 第 20 个不同的错令牌: 封禁
      expect(attemptLimiter.isBlocked("local")).toBe(true);
      attemptLimiter.reset();
      for (let i = 1; i < ATTEMPT_MAX_FAILURES - 1; i++) attemptLimiter.noteFailure("local", tokenKey(`other-${i}`)); // 18 个不同的
      expect(attemptLimiter.noteFailure("local", stale)).toBe(false); // 第 19 个
      expect(attemptLimiter.noteFailure("local", stale)).toBe(false); // 同一个再记一次: 还是 19 个, 不叠加
      expect(attemptLimiter.isBlocked("local")).toBe(false);
      expect(attemptLimiter.noteFailure("local", tokenKey("other-final"))).toBe(true); // 第 20 个不同的: 封禁
      expect(attemptLimiter.isBlocked("local")).toBe(true);
    } finally {
      clock.mockRestore();
    }
    // 指纹: 16 位十六进制, 与令牌本身无关(内存里不存令牌)
    expect(tokenKey("adm-secret")).toMatch(/^[0-9a-f]{16}$/);
    expect(tokenKey("adm-secret")).not.toContain("adm");
    expect(tokenKey("a")).not.toBe(tokenKey("b"));
  });

  it("knownGood: 10 分钟内成功过的指纹算数, 过期自动作废; 上限 500 丢最久的; attemptLimiter.reset() 一并清空", () => {
    let now = 1_700_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      expect(knownGood.has("k")).toBe(false);
      knownGood.note("k");
      expect(knownGood.has("k")).toBe(true);
      now += KNOWN_GOOD_MS;
      expect(knownGood.has("k")).toBe(true); // 恰好 10 分钟仍算
      now += 1;
      expect(knownGood.has("k")).toBe(false); // 过期即作废(已从表里删掉)
      for (let i = 0; i < KNOWN_GOOD_MAX; i++) knownGood.note(`n${i}`);
      knownGood.note("overflow"); // 第 501 个: 丢最久的 n0
      expect(knownGood.has("n0")).toBe(false);
      expect(knownGood.has("n1")).toBe(true);
      knownGood.note("n1"); // 再次成功 = 挪到末尾: 之后淘汰的是 n2
      knownGood.note("overflow2"); // 第 502 个
      expect(knownGood.has("n1")).toBe(true);
      expect(knownGood.has("n2")).toBe(false);
      knownGood.note("mine");
      expect(knownGood.has("mine")).toBe(true);
      attemptLimiter.reset();
      expect(knownGood.has("mine")).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("条目上限 1000: 超出丢最久没更新的地址; 刚失败过的地址排在最后、不会被挤掉", () => {
    const clock = vi.spyOn(Date, "now").mockImplementation(() => 1_700_000_000_000); // 时钟不动: 不触发过期清理
    try {
      for (let i = 0; i < ATTEMPT_MAX_ENTRIES; i++) attemptLimiter.noteFailure(`ip-${i}`, `k${i}`); // 正好 1000 个地址
      for (let i = 1; i < ATTEMPT_MAX_FAILURES - 1; i++) attemptLimiter.noteFailure("ip-0", `k0-${i}`); // ip-0 共 19 个不同错令牌, 每次更新都挪到末尾
      expect(attemptLimiter.noteFailure("new-comer", "kn")).toBe(false); // 第 1001 个: 丢最久没更新的(ip-1)
      expect(attemptLimiter.noteFailure("ip-0", "k0-final")).toBe(true); // ip-0 没被挤掉: 这是它的第 20 个
      expect(attemptLimiter.isBlocked("ip-0")).toBe(true);
      for (let i = 1; i < ATTEMPT_MAX_FAILURES; i++) attemptLimiter.noteFailure("ip-1", `k1-${i}`);
      expect(attemptLimiter.isBlocked("ip-1")).toBe(false); // ip-1 被挤掉过: 从零开始, 19 次不够(没被挤掉的话这里已是第 20 次)
    } finally {
      clock.mockRestore();
    }
  });
});

describe.skipIf(!TEST_URL)("演示模式(未配置任何令牌): 与改动前完全一致, 匿名即 admin", () => {
  beforeEach(() => resetEnv());

  it("基线: 匿名 GET /api/state?show_names=1 显示称呼; 不加参数只显示编号; 播种进库的就是密文", async () => {
    const shown = await call("GET", "state?show_names=1");
    expect(shown.status).toBe(200);
    expect(names(shown.body)).toEqual({ A01: "张奶奶", A02: "李爷爷" });
    const plain = (await call("GET", "state")).body;
    expect(JSON.stringify(plain)).not.toMatch(/张奶奶|李爷爷/);
    expect(names(plain)).toEqual({ A01: null, A02: null });
    const all = await rows();
    expect(all.map((r) => r.elder_id)).toEqual(["A01", "A02"]);
    for (const r of all) {
      expect(r.display_name.startsWith("v1:")).toBe(true);
      expect(r.family_contact?.startsWith("v1:")).toBe(true);
    }
    // 管理员接口匿名可用(演示模式 = admin)
    for (const p of ["identity", "privacy", "whoami"]) expect((await call("GET", p)).status, p).toBe(200);
    expect((await call("POST", "sim/band", { mode: "normal", device_id: "A01" })).body.ok).toBe(true);
  });

  it("whoami: role=admin, enforced=false, 能力全开", async () => {
    expect((await call("GET", "whoami")).body).toEqual({ ok: true, enforced: false, role: "admin", level: 3, capabilities: { names: true, rawVitals: true, admin: true } });
  });

  it("演示模式没有口令可猜: 不计失败、不限速 —— 连续 25 次出示错令牌照常按管理员处理, 绝不 429", async () => {
    vi.stubEnv("HOME_CARE_TRUST_PROXY", "1"); // 即使信任 x-forwarded-for(按地址分桶), 演示模式也一条失败都不记
    const ip = { "x-forwarded-for": "203.0.113.7" };
    for (let i = 1; i <= ATTEMPT_MAX_FAILURES + 5; i++) {
      expect((await call("GET", "whoami", undefined, { ...ip, "x-api-key": `wrong-${i}` })).body.role, `第 ${i} 次`).toBe("admin");
    }
    expect((await call("GET", "state", undefined, { ...ip, "x-api-key": "wrong-again" }))).toMatchObject({ status: 200, body: { ok: true } });
    expect((await call("POST", "sim/band", { mode: "normal", device_id: "A01" }, { ...ip, "x-api-key": "wrong-again" })).body.ok).toBe(true);
    expect(attemptLimiter.isBlocked("203.0.113.7")).toBe(false); // 一次失败都没记
  });

  it("PUT /api/identity/A01: 落库即密文(与明文不同), 接口显示新称呼, 事件只带编号", async () => {
    const r = await call("PUT", "identity/A01", { elder_id: "A01", display_name: "王奶奶", family_contact: "女儿 138****0000(演示)" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, message: expect.any(String), item: { elderId: "A01", displayName: "王奶奶", familyContact: "女儿 138****0000(演示)", legacy: false } });
    expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: "王奶奶", A02: "李爷爷" });
    const row = (await pg.query("select display_name, family_contact from identity.elder_identity where elder_id='A01'")).rows[0];
    for (const v of [row.display_name, row.family_contact]) {
      expect(v.startsWith("v1:")).toBe(true);
      expect(v).not.toMatch(/王奶奶|女儿/);
    }
    const evs = (await pg.query("select type, payload from events where type in ('identity_changed','identity_deleted') order by id")).rows;
    expect(evs.at(-1)).toEqual({ type: "identity_changed", payload: { elderId: "A01" } });
    expect(JSON.stringify(evs)).not.toMatch(/王奶奶|女儿/);
    // 通知卡片: 没有通知时不带称呼字段
    const notes = await call("GET", "notifications?show_names=1");
    expect(notes.status).toBe(200);
    expect(JSON.stringify(notes.body)).not.toContain("elderName\":\"");
  });

  it("GET /api/identity: 明文 + encrypted:true + keySource:file, 按编号排序", async () => {
    const r = await call("GET", "identity");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      ok: true, encrypted: true, keySource: "file",
      items: [
        { elderId: "A01", displayName: "王奶奶", familyContact: "女儿 138****0000(演示)", legacy: false },
        { elderId: "A02", displayName: "李爷爷", familyContact: "子女端(演示)", legacy: false },
      ],
    });
  });

  it("输入校验: 路径编号与 elder_id 要一致; 编号 / 长度受限; 不合法时不写库; 省略或空 family_contact = 清空", async () => {
    for (const [path, body] of [
      ["identity/A02", { elder_id: "A01", display_name: "甲" }], ["identity/A01", { elder_id: "A09", display_name: "甲" }], ["identity/A09", { elder_id: "A09", display_name: "甲" }],
      ["identity/A01", { elder_id: "A01", display_name: "" }], ["identity/A01", { elder_id: "A01", display_name: "   " }], ["identity/A01", { elder_id: "A01", display_name: "长".repeat(21) }],
      ["identity/A01", { elder_id: "A01", display_name: "甲", family_contact: "长".repeat(41) }], ["identity/A01", { elder_id: "A01", display_name: "甲", extra: 1 }], ["identity/A01", { elder_id: "A01" }],
    ] as const) {
      const before = await rows();
      const r = await call("PUT", path, body);
      expect([path, r.status, r.body.code], JSON.stringify(body)).toEqual([path, 400, "invalid"]);
      expect(r.body.message).toBeTruthy();
      expect(await rows()).toEqual(before);
    }
    const max = await call("PUT", "identity/A01", { elder_id: "A01", display_name: "长".repeat(20), family_contact: "系".repeat(40) });
    expect(max.status).toBe(200);
    expect(max.body.item).toMatchObject({ displayName: "长".repeat(20), familyContact: "系".repeat(40) });
    expect((await call("PUT", "identity/A01", { elder_id: "A01", display_name: "王奶奶", family_contact: "" })).body.item.familyContact).toBeNull();
    expect((await rows()).find((x) => x.elder_id === "A01")!.family_contact).toBeNull();
    // DELETE 不带请求体也能用; 删掉后只显示编号, 再删 404
    expect((await call("DELETE", "identity/A02")).body).toMatchObject({ ok: true });
    expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: "王奶奶", A02: null });
    expect((await call("DELETE", "identity/A02")).status).toBe(404);
    expect((await pg.query("select payload from events where type = 'identity_deleted' order by id desc limit 1")).rows[0].payload).toEqual({ elderId: "A02" });
    // 恢复两行
    await call("PUT", "identity/A01", { elder_id: "A01", display_name: "王奶奶", family_contact: "女儿 138****0000(演示)" });
    await call("PUT", "identity/A02", { elder_id: "A02", display_name: "李爷爷", family_contact: "子女端(演示)" });
  });

  it("GET /api/privacy: notice 补了两句; 带 identity_encrypted / identity_key_source / roles_enforced=false", async () => {
    const r = await call("GET", "privacy");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, identity_encrypted: true, identity_key_source: "file", roles_enforced: false });
    expect(r.body.notice).toHaveLength(7);
    expect(r.body.notice[0]).toContain("假名化");
    expect(r.body.notice[1]).toMatch(/加密保存/); // 新增两句插在"假名化"之后, 原有五句顺序不变
    expect(r.body.notice[2]).toMatch(/分级访问/);
    expect(r.body.notice.slice(3).map((n: string) => n.slice(0, 6))).toEqual(["不做人脸识别", "语音只用于执", "健康数据最小", "紧急情况只通"]);
  });

  it("密钥文件: 首次自动生成 32 字节、权限 0600; HOME_CARE_IDENTITY_KEY 优先于文件(base64 / hex 都认)", async () => {
    expect(await readFile(keyFile)).toHaveLength(32);
    expect(await mode(keyFile)).toBe("600");
    const bytes = await readFile(keyFile);
    for (const text of [bytes.toString("base64"), bytes.toString("hex")]) {
      vi.stubEnv("HOME_CARE_IDENTITY_KEY", text);
      expect(identity.identityKeySource()).toBe("env");
      expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: "王奶奶", A02: "李爷爷" });
      expect((await call("GET", "identity")).body.keySource).toBe("env");
      expect((await call("GET", "privacy")).body.identity_key_source).toBe("env");
    }
  });

  it("旧版明文行(老库): 当明文照常可读; ensureIdentityEncrypted() 加密回写后接口仍显示原称呼; 幂等", async () => {
    await pg.query("insert into identity.elder_identity (elder_id, display_name, family_contact) values ('A02','旧明文',null) on conflict (elder_id) do update set display_name = excluded.display_name, family_contact = excluded.family_contact");
    expect(names((await call("GET", "state?show_names=1")).body)).toMatchObject({ A02: "旧明文" }); // 老库不迁移也能用
    const mixed = (await call("GET", "identity")).body;
    expect(mixed).toMatchObject({ encrypted: false });
    expect(mixed.items).toContainEqual({ elderId: "A02", displayName: "旧明文", familyContact: null, legacy: true });
    expect((await call("GET", "privacy")).body.identity_encrypted).toBe(false);
    await identity.ensureIdentityEncrypted(true);
    const a02 = (await rows()).find((r) => r.elder_id === "A02")!;
    expect(a02.display_name.startsWith("v1:")).toBe(true);
    expect(a02.family_contact).toBeNull();
    expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: "王奶奶", A02: "旧明文" });
    const migrated = (await call("GET", "identity")).body;
    expect(migrated).toMatchObject({ encrypted: true });
    expect(migrated.items).toContainEqual({ elderId: "A02", displayName: "旧明文", familyContact: null, legacy: false });
    await identity.ensureIdentityEncrypted(true);
    expect((await rows()).find((r) => r.elder_id === "A02")!.display_name).toBe(a02.display_name); // 已加密的不会被重新加密
    // 老库重启(withEngine / resetAll 里自动跑一次)后: reset 补缺不覆盖, 仍是加密后的称呼
    expect((await call("POST", "reset", {})).body.ok).toBe(true);
    expect((await rows()).find((r) => r.elder_id === "A02")!.display_name).toBe(a02.display_name);
  });

  it("换了密钥: 解不开的行只显示编号, 接口不 500, 不会用新密钥再加密一遍; 只提示一次; 换回去即恢复", async () => {
    const other = join(dir, "other.key");
    vi.stubEnv("HOME_CARE_IDENTITY_KEY_FILE", other);
    const warn = quietWarn();
    try {
      const before = await rows();
      for (let i = 0; i < 2; i++) {
        const r = await call("GET", "state?show_names=1");
        expect(r.status).toBe(200);
        expect(r.body.elders.map((e: Json) => e.elderId)).toEqual(["A01", "A02"]);
        expect(r.body.elders.every((e: Json) => !("name" in e))).toBe(true);
        expect(JSON.stringify(r.body)).not.toMatch(/王奶奶|旧明文|张奶奶/);
      }
      expect((await call("POST", "reset", {})).status).toBe(200); // 引擎不受影响
      expect(await rows()).toEqual(before); // 密文原样保留, 没有被"重新加密"
      expect(await readFile(other)).toHaveLength(32); // 新密钥文件已生成
      const listed = await call("GET", "identity");
      expect(listed.status).toBe(200);
      expect(listed.body).toMatchObject({ ok: true, encrypted: true, keySource: "file" });
      expect(listed.body.items.map((i: Json) => [i.elderId, i.displayName, i.familyContact, i.legacy])).toEqual([["A01", null, null, false], ["A02", null, null, false]]);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("无法解密"))).toHaveLength(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/A01/);
      expect(String(warn.mock.calls.map((c) => c.join(" ")).join())).not.toMatch(/王奶奶|旧明文|女儿/);
    } finally {
      warn.mockRestore();
      resetEnv();
    }
    expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: "王奶奶", A02: "旧明文" });
  });

  it("HOME_CARE_IDENTITY_KEY 不合法: 读接口降级为只显示编号(不 500, 引擎照常), 写接口给出原因; 不改库", async () => {
    vi.stubEnv("HOME_CARE_IDENTITY_KEY", "too-short");
    const warn = quietWarn();
    try {
      const before = await rows();
      expect(identity.identityKeySource()).toBe("env");
      const s = await call("GET", "state?show_names=1");
      expect(s.status).toBe(200);
      expect(names(s.body)).toEqual({ A01: null, A02: null });
      expect((await call("GET", "state")).status).toBe(200);
      expect((await call("GET", "whoami")).status).toBe(200);
      await expect(identity.identityItems()).rejects.toThrow(/HOME_CARE_IDENTITY_KEY/);
      const r = await call("PUT", "identity/A01", { elder_id: "A01", display_name: "改不了" });
      expect(r).toMatchObject({ status: 500, body: { ok: false, code: "identity_key_unavailable" } });
      expect(r.body.message).toContain("HOME_CARE_IDENTITY_KEY");
      expect(r.body.message).not.toContain("too-short");
      const listed = await call("GET", "identity");
      expect(listed).toMatchObject({ status: 500, body: { ok: false, code: "identity_key_unavailable" } }); // 读不出就明确报错, 不返回看似正常的空清单
      expect(listed.body.message).not.toContain("too-short");
      expect(await rows()).toEqual(before);
    } finally {
      warn.mockRestore();
      resetEnv();
    }
    expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: "王奶奶", A02: "旧明文" });
  });

  it("密钥文件损坏(放了很久仍不是 32 字节): 不干等, 读接口降级、写接口明确报错、引擎不受影响", async () => {
    const bad = join(dir, "bad.key");
    await writeFile(bad, randomBytes(5));
    const old = new Date(Date.now() - 3600_000);
    await utimes(bad, old, old);
    vi.stubEnv("HOME_CARE_IDENTITY_KEY_FILE", bad);
    const warn = quietWarn();
    try {
      const t0 = Date.now();
      await expect(identity.identityItems()).rejects.toThrow(/不是 32 字节密钥/);
      expect(Date.now() - t0).toBeLessThan(400);
      expect((await call("GET", "state")).status).toBe(200);
      expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: null, A02: null });
      const r = await call("PUT", "identity/A01", { elder_id: "A01", display_name: "改不了" });
      expect(r).toMatchObject({ status: 500, body: { ok: false, code: "identity_key_unavailable" } });
      expect(r.body.message).toContain(bad);
    } finally {
      warn.mockRestore();
      resetEnv();
    }
  });

  it("密钥文件是 0 字节且放了很久(上次启动在创建与写入之间被杀): 自动删掉重建, 之后照常加解密(审查 R1 A2)", async () => {
    await writeFile(keyFile, "");
    const old = new Date(Date.now() - 2 * 3600_000);
    await utimes(keyFile, old, old);
    await quietWarn();
    const before = await rows();
    expect(identity.identityKeySource()).toBe("file");
    await identity.identityMap(); // 触发解析密钥
    expect((await stat(keyFile)).size).toBe(32);
    expect(await mode(keyFile)).toBe("600");
    // 库里的行是用旧密钥加密的, 新密钥解不开 → 只显示编号(不 500); 管理员重新填写即恢复
    const shown = await call("GET", "state?show_names=1");
    expect(shown.status).toBe(200);
    expect(names(shown.body)).toEqual({ A01: null, A02: null });
    expect(before.length).toBeGreaterThan(0); // 不改库
    const put = await call("PUT", "identity/A01", { elder_id: "A01", display_name: "重建后的称呼" });
    expect(put.status).toBe(200);
    expect(names((await call("GET", "state?show_names=1")).body).A01).toBe("重建后的称呼");
    // 收尾: 后面的用例按仓库默认称呼断言 —— 改回 A01, 删掉解不开的 A02 让 reset 补种
    expect((await call("PUT", "identity/A01", { elder_id: "A01", display_name: "王奶奶" })).status).toBe(200);
    expect((await call("DELETE", "identity/A02")).status).toBe(200);
    expect((await call("POST", "reset", {})).body.ok).toBe(true);
    expect(names((await call("GET", "state?show_names=1")).body)).toEqual({ A01: "王奶奶", A02: "李爷爷" });
  });

  it("读到刚建的半截密钥文件(别的进程正在写)会短暂重试, 写完即可用", async () => {
    const half = join(dir, "half.key");
    await writeFile(half, randomBytes(5));
    vi.stubEnv("HOME_CARE_IDENTITY_KEY_FILE", half);
    setTimeout(() => void writeFile(half, randomBytes(32)), 150);
    const items = await identity.identityItems(); // 密钥一直不可用会抛错; 这里等到了写完
    expect(items.map((i) => i.displayName)).toEqual([null, null]); // 新密钥解不开旧密文, 但不是报错
    expect(await readFile(half)).toHaveLength(32);
  });

  it("密钥文件不存在时: 并发首次解析只建一个文件、结果一致; 上级目录不存在也会建(目录 0700 / 文件 0600)", async () => {
    const fresh = join(dir, "nested", "identity.key");
    vi.stubEnv("HOME_CARE_IDENTITY_KEY_FILE", fresh);
    expect(identity.identityKeySource()).toBeNull();
    expect((await call("GET", "privacy")).body).toMatchObject({ identity_encrypted: false, identity_key_source: null }); // 公开接口只看不建
    const [a, b] = await Promise.all([identity.identityItems(), identity.identityItems()]);
    expect(a).toEqual(b);
    expect(await readFile(fresh)).toHaveLength(32);
    expect(await mode(fresh)).toBe("600");
    expect(await mode(join(dir, "nested"))).toBe("700");
    expect(identity.identityKeySource()).toBe("file");
  });
});

describe.skipIf(!TEST_URL)("强制模式(配置了 family / caregiver / admin 三个令牌)", () => {
  const F = key("fam-secret");
  const C = key("cg-secret");
  const A = key("adm-secret");
  beforeEach(() => {
    resetEnv();
    vi.stubEnv("HOME_CARE_TOKEN_FAMILY", "fam-secret");
    vi.stubEnv("HOME_CARE_TOKEN_CAREGIVER", "cg-secret");
    vi.stubEnv("HOME_CARE_TOKEN_ADMIN", "adm-secret");
  });

  it("匿名: 受保护接口一律 401(含不存在的路径与写接口); 公开接口 200, whoami 报 anonymous", async () => {
    for (const p of ["state", "state?show_names=1", "vitals", "identity", "nothing-here"]) expect([p, (await call("GET", p)).status], p).toEqual([p, 401]);
    expect((await call("GET", "state")).body).toEqual({ ok: false, code: "unauthorized", message: "缺少或错误的访问令牌" });
    for (const p of ["privacy", "whoami"]) expect((await call("GET", p)).status, p).toBe(200);
    expect((await call("GET", "whoami")).body).toEqual({ ok: true, enforced: true, role: "anonymous", level: 0, capabilities: { names: false, rawVitals: false, admin: false } });
    expect((await call("POST", "sim/band", { mode: "mild", device_id: "A01" })).status).toBe(401);
    expect((await call("DELETE", "identity/A01")).status).toBe(401);
  });

  it("错令牌 / 另一角色的令牌串 → 401", async () => {
    for (const p of ["state", "whoami", "privacy", "vitals", "identity"]) {
      const r = await call("GET", p, undefined, key("wrong-token"));
      expect(r.status, p).toBe(p === "whoami" || p === "privacy" ? 200 : 401);
    }
    expect((await call("GET", "state", undefined, key("Bearer fam-secret"))).status).toBe(401); // 令牌串本身不含 Bearer
  });

  it("登录失败限速(反向代理后, HOME_CARE_TRUST_PROXY=1): 同一个错令牌重复 30 次只算 1 次(过期令牌的页面反复轮询) → 始终 401、不 429、不记封禁日志; 同一地址的正确令牌照常", async () => {
    vi.stubEnv("HOME_CARE_TRUST_PROXY", "1"); // 按 x-forwarded-for 的第一个地址分桶(反向代理会覆盖该头时才这么部署)
    const ip = { "x-forwarded-for": "203.0.113.7, 10.0.0.1" };
    const warn = quietWarn();
    try {
      for (let i = 1; i <= ATTEMPT_MAX_FAILURES + 10; i++) expect((await call("GET", "state", undefined, { ...ip, "x-api-key": "expired-token" })).status, `第 ${i} 次`).toBe(401);
      expect(attemptLimiter.isBlocked("203.0.113.7")).toBe(false);
      expect((await call("GET", "whoami", undefined, { ...ip, "x-api-key": "expired-token" })).body.role).toBe("anonymous");
      expect((await call("GET", "state", undefined, { ...ip, ...key("fam-secret") })).status).toBe(200); // 家属页面的正确令牌不受连累
      expect((await call("GET", "whoami", undefined, { ...ip, ...key("adm-secret") })).body.role).toBe("admin");
      expect(warn.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.includes("too_many_attempts"))).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("登录失败限速(反向代理后): 封禁前 10 分钟内成功过的令牌在封禁期照常(已登录的页面 / 机器人桥不被连累); 封禁开始后才出示的正确令牌仍 429(不给穷举者答复)", async () => {
    const ip = { "x-forwarded-for": "203.0.113.7" };
    vi.stubEnv("HOME_CARE_TRUST_PROXY", "1");
    const warn = quietWarn();
    try {
      expect((await call("GET", "state", undefined, { ...ip, ...A })).status).toBe(200); // 管理员令牌: 成功过 → knownGood
      for (let i = 1; i <= ATTEMPT_MAX_FAILURES; i++) await call("GET", "state", undefined, { ...ip, "x-api-key": `wrong-${i}` }); // 20 个不同错令牌 → 封禁
      expect(attemptLimiter.isBlocked("203.0.113.7")).toBe(true);
      expect((await call("GET", "state", undefined, { ...ip, ...A })).status).toBe(200); // 成功过的令牌照常
      expect(await call("GET", "state", undefined, { ...ip, ...F })).toEqual({ status: 429, body: { ok: false, code: "too_many_attempts", message: ATTEMPT_MESSAGE } }); // 家属令牌从没成功过: 429
      expect((await call("GET", "whoami", undefined, { ...ip, "x-api-key": "wrong-21" })).status).toBe(429); // 错令牌照样 429
      expect((await call("GET", "whoami", undefined, { ...ip, ...A })).body.role).toBe("admin");
      attemptLimiter.reset(); // 封禁解除(knownGood 也清空): 家属令牌恢复
      expect((await call("GET", "state", undefined, { ...ip, ...F })).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  });

  it("登录失败限速(反向代理后, HOME_CARE_TRUST_PROXY=1): 同一地址 60 s 内 20 次出示令牌未命中 → 之后 60 s 凡带令牌的请求一律 429(正确令牌也不例外); 不带令牌不受影响; reset() 后恢复", async () => {
    vi.stubEnv("HOME_CARE_TRUST_PROXY", "1"); // 按 x-forwarded-for 的第一个地址分桶
    const ip = { "x-forwarded-for": "203.0.113.7, 10.0.0.1" };
    const wrong = (n: number) => ({ ...ip, "x-api-key": `wrong-${n}` });
    const warn = quietWarn(); // 封禁开始时的一条日志: 预期会有的提示, 统计后断言
    try {
      for (let i = 1; i < ATTEMPT_MAX_FAILURES; i++) expect((await call("GET", "whoami", undefined, wrong(i))).body.role, `第 ${i} 次`).toBe("anonymous"); // 前 19 次: 公开接口照常 200
      // 第 20 次仍按正常处理(受保护接口照常 401); 这次失败凑满阈值 → 开始封禁
      expect((await call("GET", "state", undefined, wrong(ATTEMPT_MAX_FAILURES))).status).toBe(401);
      const blocked = { status: 429, body: { ok: false, code: "too_many_attempts", message: ATTEMPT_MESSAGE } };
      expect(await call("GET", "whoami", undefined, wrong(ATTEMPT_MAX_FAILURES + 1)), "第 21 次").toEqual(blocked);
      // 封禁期内: 公开 / 受保护 / 写接口, 错令牌 / 正确令牌, 一律 429(封禁检查先于比对令牌)
      for (const [m, p, b, h, label] of [
        ["GET", "state", undefined, key("wrong-22"), "受保护接口 + 错令牌(不再 401)"],
        ["GET", "whoami", undefined, A, "公开接口 + 正确的管理员令牌"],
        ["GET", "state", undefined, A, "受保护接口 + 正确的管理员令牌"],
        ["GET", "privacy", undefined, F, "公开接口 + 正确的家属令牌"],
        ["POST", "reset", {}, A, "写接口 + 正确的管理员令牌"],
      ] as const) expect(await call(m, p, b, { ...ip, ...h }), label).toEqual(blocked);
      expect(await call("GET", "state", undefined, { ...ip, authorization: "Bearer fam-secret" })).toEqual(blocked); // Authorization 头同样受限
      // SSE 的 ?token= 同样受限: 正确令牌也 429, 不建立流
      expect((await dispatch(new Request("http://x/api/events/stream?token=adm-secret", { method: "GET", headers: ip }), ["events", "stream"])).status).toBe(429);
      // 不带令牌的请求不受影响: 公开接口照常 200(whoami 报 anonymous), 受保护接口照常 401
      expect(await call("GET", "whoami", undefined, ip)).toMatchObject({ status: 200, body: { ok: true, role: "anonymous" } });
      expect((await call("GET", "privacy", undefined, ip)).status).toBe(200);
      expect((await call("GET", "state", undefined, ip)).status).toBe(401);
      expect(await call("POST", "reset", {}, ip)).toMatchObject({ status: 401, body: { code: "unauthorized" } });
      // 别的地址(没有 x-forwarded-for → local)照常
      expect((await call("GET", "whoami", undefined, A)).body.role).toBe("admin");
      expect((await call("GET", "state", undefined, A)).status).toBe(200);
      // 日志: 封禁开始时记一条, 只有地址, 没有任何令牌(错的、对的都没有)
      const lines = warn.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.includes("too_many_attempts"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("203.0.113.7");
      expect(warn.mock.calls.map((c) => c.map(String).join(" ")).join()).not.toMatch(/wrong-\d+|fam-secret|cg-secret|adm-secret/);
      // reset() 后恢复: 正确令牌照常, 错令牌回到 401
      attemptLimiter.reset();
      expect((await call("GET", "whoami", undefined, { ...ip, ...A })).body.role).toBe("admin");
      expect((await call("GET", "state", undefined, wrong(23))).status).toBe(401);
    } finally {
      warn.mockRestore();
    }
  });

  it("直连(没设 HOME_CARE_TRUST_PROXY, 默认): 换 x-forwarded-for 绕不过限速 —— 25 个不同错令牌各带一个伪造地址, 第 21 个起一律 429, 伪造的地址根本没进表(审查 R3)", async () => {
    vi.stubEnv("HOME_CARE_TRUST_PROXY", ""); // 缺省部署: 不信任该头(直连时它完全由客户端决定)
    const forged = (n: number) => ({ "x-forwarded-for": `198.51.100.${n}, 10.0.0.1`, "x-api-key": `wrong-${n}` });
    const warn = quietWarn();
    try {
      for (let n = 1; n < ATTEMPT_MAX_FAILURES; n++) expect((await call("GET", "whoami", undefined, forged(n))).body.role, `第 ${n} 个`).toBe("anonymous"); // 前 19 个
      expect((await call("GET", "state", undefined, forged(ATTEMPT_MAX_FAILURES))).status).toBe(401); // 第 20 个: 凑满 → 开始封禁(全部落在同一个 local 桶)
      const blocked = { status: 429, body: { ok: false, code: "too_many_attempts", message: ATTEMPT_MESSAGE } };
      for (let n = ATTEMPT_MAX_FAILURES + 1; n <= 25; n++) expect(await call("GET", "whoami", undefined, forged(n)), `第 ${n} 个: 换了地址也没用`).toEqual(blocked);
      expect((await call("GET", "state", undefined, { "x-forwarded-for": "198.51.100.99", ...A })).status).toBe(429); // 正确令牌同在 local 桶: 一并等一分钟(封禁检查先于比对)
      for (let n = 1; n <= 99; n++) expect(attemptLimiter.isBlocked(`198.51.100.${n}`), `198.51.100.${n}`).toBe(false); // 伪造的地址没进表
      expect(attemptLimiter.isBlocked("local")).toBe(true);
      // 日志里只有真实采用的地址 local: 没有伪造的地址、没有令牌
      const lines = warn.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.includes("too_many_attempts"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('address="local"');
      expect(lines.join()).not.toMatch(/198\.51\.100|10\.0\.0|wrong-\d+|adm-secret/);
      attemptLimiter.reset();
      expect((await call("GET", "whoami", undefined, forged(26))).body.role).toBe("anonymous"); // 解封后照常比对(公开接口 200 + anonymous)
    } finally {
      warn.mockRestore();
    }
  });

  it("反向代理后(设了 HOME_CARE_TRUST_PROXY=1): 按 x-forwarded-for 的第一个地址分桶, 别的地址不受连累", async () => {
    vi.stubEnv("HOME_CARE_TRUST_PROXY", "1"); // 部署在会覆盖该头的反向代理后面
    const ip = { "x-forwarded-for": "203.0.113.7, 10.0.0.1" };
    for (let n = 1; n <= ATTEMPT_MAX_FAILURES; n++) await call("GET", "whoami", undefined, { ...ip, "x-api-key": `wrong-${n}` });
    expect(attemptLimiter.isBlocked("203.0.113.7")).toBe(true);
    expect((await call("GET", "state", undefined, { ...ip, ...A })).status).toBe(429); // 该地址封禁中: 正确令牌也等
    expect((await call("GET", "state", undefined, A)).status).toBe(200); // 没有该头 → local: 不受连累
    expect((await call("GET", "state", undefined, { "x-forwarded-for": "203.0.113.8, 10.0.0.1", ...A })).status).toBe(200); // 另一个地址不受连累
    expect((await call("GET", "state", undefined, { "x-forwarded-for": "10.0.0.1", ...A })).status).toBe(200); // 只看第一个地址: 排在后面的不算
  });

  it("家属令牌: 总览(带称呼)/ 通知 / 告警 / 摘要 / LLM 状态 / SSE 以外的家属接口 200; 原始读数 / 事件流 / 导出 / 仿真 / reset / 身份映射 / LLM 切换 403", async () => {
    const s = await call("GET", "state?show_names=1", undefined, F);
    expect(s.status).toBe(200);
    expect(s.body.elders.find((e: Json) => e.elderId === "A01").name).toBe("王奶奶");
    for (const p of ["notifications?show_names=1", "alerts", "alert-history-not-exist", "summary", "llm", "tasks", "metrics", "config", "med/logs", "patrol/reports"]) {
      const r = await call("GET", p, undefined, F);
      expect(r.status, p).toBe(p === "alert-history-not-exist" ? 404 : 200); // 已登录: 不存在的路径是 404 而不是 401
    }
    for (const [m, p, b] of [["GET", "vitals"], ["GET", "events?limit=5"], ["GET", "export/notifications.jsonl"], ["GET", "export/patrol.jsonl"], ["POST", "sim/band", { mode: "mild", device_id: "A01" }], ["POST", "sim/step", { seconds: 1 }], ["POST", "sim/fault", {}], ["POST", "reset", {}], ["GET", "identity"], ["PUT", "identity/A01", { elder_id: "A01", display_name: "家属改的" }], ["DELETE", "identity/A02"], ["POST", "llm/mock", {}], ["POST", "llm", { mode: "mock" }], ["PATCH", "config", { helpMaxReasks: 2 }], ["POST", "config/reset", {}], ["POST", "robot/mode", { mode: "sim" }], ["PUT", "med/schedules", { id: "fam", elder_id: "A01", time: "10:00", med_name: "家属加的", slot: "1", color: "蓝", waypoint_id: "P2", enabled: true }]] as const) {
      const r = await call(m, p, b, F);
      expect([m, p, r.status, r.body.code], `${m} ${p}`).toEqual([m, p, 403, "forbidden"]);
      expect(r.body.message).toContain("家属");
    }
    expect((await call("GET", "whoami", undefined, F)).body).toEqual({ ok: true, enforced: true, role: "family", level: 1, capabilities: { names: true, rawVitals: false, admin: false } });
    expect((await call("GET", "state", undefined, { authorization: "Bearer fam-secret" })).status).toBe(200); // Bearer 头同样有效
    expect((await call("GET", "state", undefined, { authorization: "fam-secret" })).status).toBe(200);
    expect((await call("GET", "whoami", undefined, { authorization: "Bearer fam-secret" })).body.role).toBe("family");
    expect((await call("GET", "whoami", undefined, { "x-api-key": "Bearer fam-secret" })).body.role).toBe("anonymous"); // x-api-key 里不放 Bearer 前缀
    // task {action: reset} 与 reset 等价: 强制模式下同样只允许管理员(其余 task 动作家属照常可用)
    expect((await call("POST", "task", { action: "reset" }, F)).status).toBe(403);
    expect((await call("POST", "task", { action: "start_patrol" }, F)).status).toBe(200);
    // SSE 带不了请求头: 只有 events/stream 认 ?token=(令牌正确 200 并能立即关闭流; 令牌错 401; 别的接口不认查询参数)
    const stream = await dispatch(new Request("http://x/api/events/stream?token=fam-secret", { method: "GET" }), ["events", "stream"]);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(stream.body).not.toBeNull();
    await stream.body!.cancel(); // 触发 cancel() 清掉轮询定时器
    expect((await dispatch(new Request("http://x/api/events/stream?token=wrong", { method: "GET" }), ["events", "stream"])).status).toBe(401);
    expect((await dispatch(new Request("http://x/api/events/stream", { method: "GET" }), ["events", "stream"])).status).toBe(401);
    expect((await call("GET", "whoami?token=fam-secret")).body.role).toBe("anonymous");
    expect((await call("GET", "state?token=fam-secret")).status).toBe(401);
  });

  it("护理令牌: 另加原始读数 / 事件流 / 导出 / 服药计划 200; 仿真 / reset / 身份映射 / LLM 切换 仍 403", async () => {
    const vit = await call("GET", "vitals", undefined, C);
    expect(vit).toMatchObject({ status: 200, body: { ok: true } });
    expect(Array.isArray(vit.body.items)).toBe(true);
    const ev = await call("GET", "events?limit=5", undefined, C);
    expect(ev.status).toBe(200);
    expect(ev.body.items.length).toBeLessThanOrEqual(5);
    expect(ev.body.next).toEqual(expect.any(Number));
    for (const p of ["export/notifications.jsonl", "export/patrol.jsonl"]) expect((await call("GET", p, undefined, C)).status, p).toBe(200);
    expect((await call("PUT", "med/schedules", { id: "cg-1", elder_id: "A01", time: "09:00", med_name: "护理端加的药(模拟)", slot: "1号槽", color: "蓝色", waypoint_id: "P3", enabled: true }, C)).body.ok).toBe(true);
    expect(names((await call("GET", "state?show_names=1", undefined, C)).body)).toMatchObject({ A01: "王奶奶" });
    for (const [m, p, b] of [["POST", "sim/band", { mode: "mild", device_id: "A01" }], ["POST", "reset", {}], ["GET", "identity"], ["PUT", "identity/A01", { elder_id: "A01", display_name: "护理改的" }], ["POST", "llm", { mode: "mock" }], ["POST", "robot/mode", { mode: "external" }]] as const) {
      expect((await call(m, p, b, C)).status, `${m} ${p}`).toBe(403);
    }
    expect((await call("GET", "whoami", undefined, C)).body).toMatchObject({ role: "caregiver", level: 2, capabilities: { names: true, rawVitals: true, admin: false } });
  });

  it("F8(VM 实测): 设备上报(手环读数 / 人体检测)只许管理员; 文本注入(voice / chat)护理及以上; 老人大屏固定回答家属可用", async () => {
    expect((await call("POST", "reset", { clock: "manual" }, A)).body.ok).toBe(true);
    for (const [m, p, b] of [["POST", "voice", { text: "帮我拿遥控器" }], ["POST", "chat", { text: "你好" }], ["POST", "bracelet/ingest", { device_id: "A01", hr: 80, spo2: 98, battery: 90 }], ["POST", "person", { detected: true }]] as const) {
      const r = await call(m, p, b, F);
      expect([m, p, r.status, r.body.code], `${m} ${p}`).toEqual([m, p, 403, "forbidden"]); // 家属令牌不能冒充老人开口, 也不能伪造手环读数
    }
    expect((await call("POST", "voice", { text: "帮我拿遥控器" }, C)).status).toBe(200); // 护理端演示控制台可以文本注入
    expect(await call("POST", "chat", { text: "你好" }, C)).toMatchObject({ status: 409, body: { code: "llm_disabled" } }); // 角色够, 只是 LLM 没开
    for (const [m, p, b] of [["POST", "bracelet/ingest", { device_id: "A01", hr: 80, spo2: 98, battery: 90 }], ["POST", "person", { detected: true }]] as const) {
      expect((await call(m, p, b, C)).status, `${m} ${p}`).toBe(403);
      expect((await call(m, p, b, A)).status, `${m} ${p}`).toBe(200); // 机器人桥(管理员令牌)照常
    }
    expect((await call("POST", "elder/reply", { reply: "repeat" }, F)).status).toBe(200); // /screen 的「再说一遍」: 走专用接口, 家属令牌可用
    expect(await call("POST", "elder/reply", { reply: "我还没吃" }, F)).toMatchObject({ status: 400, body: { code: "invalid" } }); // 只认枚举, 不能借它注入任意文本
  });

  it("F6(VM 实测): LLM 陪伴对话的上下文按调用方隔离: 护理端注入的原话不会出现在管理员的请求里(家属令牌连 chat 都是 403); 同一调用方的历史保留", async () => {
    expect((await call("POST", "reset", { clock: "manual" }, A)).body.ok).toBe(true);
    expect((await call("POST", "llm/mock", { kind: "chat", response: '{"reply":"我在呢。","is_symptom":false,"needs_human_help":false,"mentions_dosage":false,"gives_diagnosis":false}', times: 5 }, A)).body.ok).toBe(true);
    expect((await call("POST", "llm", { mode: "mock" }, A)).body.enabled).toBe(true);
    const { getLlm } = await import("@/server/llm/service");
    const callsOf = () => (getLlm() as unknown as { mock: { calls: { messages: unknown }[] } }).mock.calls;
    try {
      callsOf().length = 0;
      expect((await call("POST", "chat", { text: "我叫阿明，喜欢喝普洱茶" }, C)).status).toBe(200);
      expect((await call("POST", "chat", { text: "今天天气怎么样" }, A)).status).toBe(200);
      const [cg1, adm1] = callsOf().map((c) => JSON.stringify(c.messages));
      expect(cg1).toContain("阿明"); // 护理端自己的请求里有自己的话
      expect(adm1).not.toContain("阿明"); // 管理员(机器人)的请求里没有
      expect((await call("POST", "chat", { text: "我刚才说了什么" }, C)).status).toBe(200);
      expect(JSON.stringify(callsOf()[2].messages)).toContain("阿明"); // 同一调用方: 自己的历史还在
      expect((await call("POST", "chat", { text: "再说一句" }, A)).status).toBe(200);
      expect(JSON.stringify(callsOf()[3].messages)).not.toContain("阿明");
    } finally {
      await call("POST", "llm/mock", {}, A);
      await call("POST", "llm", { mode: "off" }, A);
    }
  });

  it("GET /api/events?latest=N: 最近 N 条按 id 升序返回(limit 取的是最早的 N 条); 两者同给以 latest 为准; 与 after 同给 400; 上限与 limit 相同; next = 最新一条的 id", async () => {
    expect((await call("POST", "reset", { clock: "manual" }, A)).body.ok).toBe(true); // 手动时钟: 引擎不随时间推进, 事件表只随下面的调用变化
    const texts = ["唱首歌", "讲个笑话", "背首诗"]; // 规则认不出: 只记 voice_in(第一次还有一条播报), 不产生任务
    for (const text of texts) await call("POST", "voice", { text }, A);
    const all = (await call("GET", "events?limit=1000", undefined, C)).body; // 本轮全部事件(id 升序)
    const ids: number[] = all.items.map((e: Json) => e.id);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    const voiceIn = all.items.filter((e: Json) => e.type === "voice_in");
    expect(voiceIn.map((e: Json) => e.payload.text)).toEqual(texts); // 注入的 3 条语音事件都在
    // latest=2 = 第 2、3 条语音事件(升序); limit=2 = 最早的 2 条
    const latest = await call("GET", "events?type=voice_in&latest=2", undefined, C);
    expect(latest.status).toBe(200);
    expect(latest.body.items).toEqual(voiceIn.slice(1));
    expect((await call("GET", "events?type=voice_in&limit=2", undefined, C)).body.items).toEqual(voiceIn.slice(0, 2));
    // next 游标与 limit 模式是同一个算法: 本次返回的最后一条的 id(一条都没返回时 = after, 这里 after 缺省为 0)。
    // latest 模式下它就是本轮最新一条的 id, 增量方可以直接当作下一次的 ?after=, 只拿到比它更新的事件
    expect(latest.body).toEqual({ ok: true, items: voiceIn.slice(1), next: voiceIn.at(-1).id });
    expect((await call("GET", `events?after=${latest.body.next}&type=voice_in`, undefined, C)).body).toEqual({ ok: true, items: [], next: latest.body.next }); // 之后没有新事件: next 原样回传
    // 不带 type: 最近 2 条 = 全部事件的最后 2 条
    const tail = await call("GET", "events?latest=2", undefined, C);
    expect(tail.body).toEqual({ ok: true, items: all.items.slice(-2), next: ids.at(-1) });
    // limit 与 latest 同给: 以 latest 为准
    expect((await call("GET", "events?type=voice_in&limit=1&latest=2", undefined, C)).body.items).toEqual(voiceIn.slice(1));
    expect((await call("GET", "events?latest=1", undefined, C)).body.items).toEqual([all.items.at(-1)]);
    // after 与 latest 不共用
    const both = await call("GET", "events?after=1&latest=2", undefined, C);
    expect(both).toMatchObject({ status: 400, body: { ok: false, code: "invalid" } });
    expect(both.body.message).toContain("latest");
    // 上限与 limit 相同(1000): 直接往本轮塞 1005 条
    const run = (await call("GET", "state", undefined, C)).body.run;
    await pg.query("insert into events (run, ts, type, payload) select $1, now(), 'test_row', '{}'::jsonb from generate_series(1, 1005)", [run]);
    const maxId = Number((await pg.query("select max(id)::int as m from events")).rows[0].m);
    const capped = (await call("GET", "events?latest=5000", undefined, C)).body;
    const cappedIds: number[] = capped.items.map((e: Json) => e.id);
    expect(capped.items).toHaveLength(1000);
    expect(capped.items.every((e: Json) => e.type === "test_row")).toBe(true); // 最近的 1000 条
    expect(cappedIds).toEqual(Array.from({ length: 1000 }, (_, i) => maxId - 999 + i)); // 升序, 最后一条 = 最大 id
    expect(capped.next).toBe(maxId);
    const earliest = (await call("GET", "events?limit=5000", undefined, C)).body;
    expect(earliest.items).toHaveLength(1000);
    expect(earliest.items[0]).toMatchObject({ type: "reset", id: ids[0] }); // limit 取最早的 1000 条
    for (const q of ["latest=", "latest=abc", "latest=0", "limit=", "limit=abc"]) expect((await call("GET", `events?${q}`, undefined, C)).body.items, q).toHaveLength(200); // 缺省 / 非法值回落到默认的 200 条
    // 非整数: 先取整再交给 SQL(以前 2.7 原样进了 LIMIT → 500 server_error; 审查 R3)
    for (const q of ["latest=2.7", "latest=1.5", "limit=2.7", "latest=1e2"]) expect(await call("GET", `events?${q}`, undefined, C), q).toMatchObject({ status: 200, body: { ok: true } });
    expect((await call("GET", "events?latest=2.7", undefined, C)).body.items).toHaveLength(2);
    expect((await call("GET", "events?latest=0.5", undefined, C)).body.items).toHaveLength(1); // 取整为 0 → 夹到 1
    expect((await call("GET", "events?latest=1e2", undefined, C)).body.items).toHaveLength(100); // 100 的科学计数法写法照常
    expect(await call("GET", "vitals?limit=2.7", undefined, C)).toMatchObject({ status: 200, body: { ok: true } }); // vitals 的 limit 同一个钳制
    for (const q of ["latest=5000", "limit=5000"]) expect((await call("GET", `events?${q}`, undefined, F)).status).toBe(403); // 仍然要护理及以上角色
    // 一条事件都没有: items 空, next = after(0)
    await pg.query("delete from events");
    expect((await call("GET", "events?latest=5", undefined, C)).body).toEqual({ ok: true, items: [], next: 0 });
    expect((await call("POST", "reset", {}, A)).body.ok).toBe(true); // 收尾: 回到实时时钟的干净状态
  });

  it("GET /api/events?after= 为小数 / 负小数 / 无穷 / NaN: 先取整、非有限回落 0, 一律 200(以前 2.7 / -1.5 / 1e400 原样进了 bigint 比较而 500; 审查 R4); events/stream 同一个游标(以前小数 after 的查询报错被 catch 吞掉, 流连着却永远不推)", async () => {
    expect((await call("POST", "reset", { clock: "manual" }, A)).body.ok).toBe(true); // 手动时钟: 事件表只随下面的调用变化
    await call("POST", "voice", { text: "帮我拿遥控器" }, A); // 规则认得出: 产生 say / task 等事件(SSE 关心的类型)
    const all = (await call("GET", "events?limit=1000", undefined, C)).body.items as Json[];
    const ids: number[] = all.map((e) => e.id);
    const first = ids[0];
    expect(all.length).toBeLessThan(200); // 事件总数 < 200: 下面不带 after(回落 0)的查询返回"全部"成立
    // 小数取整: after=<first>.7 → first → first 之后的事件; after=<first-0.5> → first-1 → 全部
    expect((await call("GET", `events?after=${first}.7`, undefined, C)).body, `${first}.7`).toEqual({ ok: true, items: all.slice(1), next: ids.at(-1) });
    expect((await call("GET", `events?after=${first - 0.5}`, undefined, C)).body, `${first - 0.5}`).toEqual({ ok: true, items: all, next: ids.at(-1) });
    expect((await call("GET", `events?after=-1.5`, undefined, C)).body).toEqual({ ok: true, items: all, next: ids.at(-1) }); // -1.5 → -1 → 从头
    // 无穷 / NaN: 不再 500, 回落 0(与 after=abc 一致)
    for (const q of ["after=1e400", "after=Infinity", "after=-Infinity", "after=NaN", "after=abc"]) {
      expect(await call("GET", `events?${q}`, undefined, C), q).toEqual({ status: 200, body: { ok: true, items: all, next: ids.at(-1) } });
    }
    // events/stream: 用假定时器推进它的 800 ms 轮询, 读真实推下来的块。游标 first+0.7 → 只推 first 之后、类型属于 SSE 的那几条
    const sseIds = all.filter((e) => ["alert", "emergency_call", "notification", "say", "task"].includes(e.type) && e.id > first).map((e) => e.id);
    expect(sseIds.length).toBeGreaterThan(0);
    vi.useFakeTimers();
    try {
      const res = await dispatch(new Request(`http://x/api/events/stream?after=${first}.7`, { method: "GET", headers: key("cg-secret") }), ["events", "stream"]);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toBe(": connected\n\n");
      await vi.advanceTimersByTimeAsync(1000); // 第一次轮询(查询是真去数据库的, 走真实时间)
      // 读真实推下来的块; 游标没取整时查询报错被 catch 吞掉、什么都不推, 读会永远等 —— 用不受假定时器影响的 AbortSignal.timeout 兜底, 10 s 内没读到就失败
      const within = <T,>(p: Promise<T>): Promise<T> => Promise.race([p, new Promise<never>((_, reject) => { AbortSignal.timeout(10_000).onabort = () => reject(new Error("SSE 10 s 内没有推下事件(游标被吞掉时会这样)")); })]);
      let text = "";
      for (let i = 0; i <= sseIds.length && !sseIds.every((id) => text.includes(`id: ${id}\nevent:`)); i++) text += decoder.decode((await within(reader.read())).value);
      for (const id of sseIds) expect(text, `id ${id}`).toContain(`id: ${id}\nevent: `);
      expect(text).not.toContain(`id: ${first}\n`); // 游标之前的(第一条)不推
      await reader.cancel(); // 触发 cancel() 清掉轮询定时器
    } finally {
      vi.useRealTimers();
    }
    expect((await call("POST", "reset", {}, A)).body.ok).toBe(true); // 收尾: 回到实时时钟的干净状态
  });

  it("管理员令牌: 仿真 / reset / 身份映射(含联系方式) / LLM 切换 / 参数 / 执行器 200", async () => {
    expect((await call("POST", "sim/band", { mode: "mild", device_id: "A01" }, A)).body.ok).toBe(true);
    const reset = await call("POST", "reset", {}, A);
    expect(reset).toMatchObject({ status: 200, body: { ok: true, message: "已重置" } });
    const put = await call("PUT", "identity/A01", { elder_id: "A01", display_name: "管理员改的称呼", family_contact: "女儿 138****0000(演示)" }, A);
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ ok: true, message: expect.any(String), item: { elderId: "A01", displayName: "管理员改的称呼", familyContact: "女儿 138****0000(演示)" } });
    expect((await call("GET", "state?show_names=1", undefined, A)).body.elders.find((e: Json) => e.elderId === "A01").name).toBe("管理员改的称呼");
    const listed = await call("GET", "identity", undefined, A);
    expect(listed).toMatchObject({ status: 200, body: { ok: true, encrypted: true, keySource: "file" } });
    expect(listed.body.items.find((i: Json) => i.elderId === "A01").familyContact).toBe("女儿 138****0000(演示)");
    expect((await call("GET", "state?show_names=1", undefined, C)).body).not.toContain("女儿"); // 护理令牌拿不到联系方式
    expect((await call("DELETE", "identity/A02", undefined, A)).body).toMatchObject({ ok: true });
    expect(names((await call("GET", "state?show_names=1", undefined, A)).body)).toEqual({ A01: "管理员改的称呼", A02: null });
    expect((await call("POST", "reset", {}, A)).body.ok).toBe(true); // reset 补缺: 演示映射 A02 回来, 管理员改过的 A01 不被覆盖
    expect(names((await call("GET", "state?show_names=1", undefined, A)).body)).toEqual({ A01: "管理员改的称呼", A02: "李爷爷" });
    for (const [m, p, b] of [["POST", "llm/mock", {}], ["POST", "llm", { mode: "off" }], ["PATCH", "config", { helpMaxReasks: 2 }], ["POST", "config/reset", {}], ["POST", "robot/mode", { mode: "sim" }], ["GET", "vitals", undefined], ["GET", "export/patrol.jsonl", undefined], ["POST", "sim/step", { seconds: 1 }]] as const) {
      const r = await call(m, p, b, A);
      expect(r.status, `${m} ${p}`).toBe(m === "POST" && p === "sim/step" ? 409 : 200); // 手动时钟没开 → 业务上 409, 不是鉴权问题
    }
    expect((await call("POST", "reset", {}, A)).body.ok).toBe(true); // 手环恢复 normal
    expect((await call("GET", "whoami", undefined, A)).body).toMatchObject({ enforced: true, role: "admin", level: 3, capabilities: { names: true, rawVitals: true, admin: true } });
  });

  it("只配置旧令牌 HOME_CARE_API_TOKEN(向后兼容, ROS bridge 用): 匿名 401; 带旧令牌 = admin", async () => {
    resetEnv();
    vi.stubEnv("HOME_CARE_API_TOKEN", "legacy-token");
    expect((await call("GET", "state")).status).toBe(401);
    expect((await call("GET", "whoami")).body).toMatchObject({ enforced: true, role: "anonymous" });
    expect((await call("POST", "sim/band", { mode: "normal", device_id: "A01" })).status).toBe(401);
    expect((await call("GET", "state", undefined, key("legacy-token"))).body.ok).toBe(true);
    expect((await call("POST", "sim/band", { mode: "normal", device_id: "A01" }, key("legacy-token"))).body.ok).toBe(true);
    expect((await call("GET", "identity", undefined, { authorization: "Bearer legacy-token" })).body.ok).toBe(true);
    expect((await call("GET", "whoami", undefined, key("legacy-token"))).body).toMatchObject({ enforced: true, role: "admin", level: 3 });
    // 旧令牌与新令牌同时配置时各自生效
    vi.stubEnv("HOME_CARE_TOKEN_FAMILY", "fam-secret");
    expect((await call("GET", "whoami", undefined, key("fam-secret"))).body.role).toBe("family");
    expect((await call("GET", "vitals", undefined, key("fam-secret"))).status).toBe(403);
    expect((await call("GET", "vitals", undefined, key("legacy-token"))).status).toBe(200);
  });

  it("GET /api/privacy 公开可见: 匿名 200, 含 identity_encrypted / identity_key_source / roles_enforced=true", async () => {
    const r = await call("GET", "privacy");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, identity_encrypted: true, identity_key_source: "file", roles_enforced: true });
    expect(r.body.notice).toHaveLength(7);
  });
});
