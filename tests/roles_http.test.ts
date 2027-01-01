// M5 身份映射加密 + 角色分级: HTTP 集成测试。不经 HTTP 服务器, 进程内直接调用 dispatch()(与 src/app/api/[...path]/route.ts 做的事相同)。
// 需要专用测试库(全新的空库, 首次自动建表; 会清空它的业务数据与身份映射):
//   HOME_CARE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/app_db npx vitest run tests/roles_http.test.ts
// 注意: 不调用 /api/events/stream(SSE 流会挂住; 它的最低角色在 tests/identity.test.ts 的路由表里查)。
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
/** 每个用例从干净的环境开始: 没有任何令牌(演示模式), 密钥文件指向临时目录。不要直接传给 beforeEach: vitest 会把上下文当第一个参数传进来。 */
function resetEnv() {
  vi.unstubAllEnvs();
  vi.stubEnv("DATABASE_URL", TEST_URL!);
  vi.stubEnv("HOME_CARE_IDENTITY_KEY_FILE", keyFile);
  for (const t of TOKENS) vi.stubEnv(t, ""); // 清掉 shell 里可能带的令牌
}
/** 预期会有的提示: 静音并统计 */
function quietWarn() {
  return vi.spyOn(console, "warn").mockImplementation(() => {});
}

beforeAll(async () => {
  // @/db 在模块加载时读 DATABASE_URL: 必须在动态 import 之前 stub
  vi.stubEnv("DATABASE_URL", TEST_URL!);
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
  await pg?.end();
  const { pool } = await import("@/db");
  await pool.end();
  await rm(dir, { recursive: true, force: true });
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
