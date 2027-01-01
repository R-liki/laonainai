// 身份映射(identity.elder_identity: 编号 ↔ 称呼 / 家属联系方式)的读写。加密在这里做, 明文只在内存里出现。
// - 密钥: HOME_CARE_IDENTITY_KEY(base64 / hex 的 32 字节)优先; 没设就用密钥文件(默认 <cwd>/.secrets/identity.key),
//   文件不存在时独占创建(wx, 0o600), 多进程同时首次启动也只有一个生成、其余读现成的。
// - 读: 解不开(换了密钥 / 被改动)→ 该行视为"称呼不可用"(null), 只提示一次, 不影响其它接口; 旧版明文原样返回。
// - 惰性迁移: ensureIdentityEncrypted() 把老库里的明文加密回写(幂等, 进程内成功一次后不再查库)。
// - 业务表 / 事件 / 日志里只出现编号(A01/A02); identity_changed / identity_deleted 事件只带 elderId。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import * as T from "@/db/schema";
import { IDENTITY_SEED } from "./core/config";
import { encryptField, IDENTITY_KEY_BYTES, IdentityKeyError, isEncrypted, parseIdentityKey, readField, type IdentityField } from "./core/identity-crypto";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface IdentityItem { elderId: string; displayName: string | null; familyContact: string | null; /** 仍是旧版明文(还没被 ensureIdentityEncrypted 加密) */ legacy: boolean }

const ENV_KEY = "HOME_CARE_IDENTITY_KEY";
const ENV_KEY_FILE = "HOME_CARE_IDENTITY_KEY_FILE";
/** 读到空 / 半截文件(别的进程正在写)时: 每 50 ms 重读一次, 最多等 1 s */
const KEY_RETRIES = 20;
const KEY_WAIT_MS = 1000;
const KEY_RETRY_MS = 50;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const envKey = () => process.env[ENV_KEY]?.trim();
const keyFile = () => process.env[ENV_KEY_FILE]?.trim() || path.join(process.cwd(), ".secrets", "identity.key");
const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;

// ---------- 提示: 每类问题只说一次, 日志里不出现明文称呼 / 联系方式 / 密钥

const warned = new Set<string>();
function warnOnce(kind: string, detail: unknown) {
  if (warned.has(kind)) return;
  warned.add(kind);
  console.warn(`[identity] ${detail instanceof Error ? detail.message : detail}`);
}
const decryptFailed = (elderId: string) => warnOnce("decrypt_failed", `有身份映射无法解密(${elderId} 的密文不是用当前密钥加密, 或已被改动): 这些行只显示编号, 由管理员重新填写即可恢复`);

// ---------- 密钥

/** 密钥来源(只看配置, 不生成文件): env 优先, 其次文件; 都没有 → null(尚未初始化)。 */
export function identityKeySource(): "env" | "file" | null {
  if (envKey()) return "env";
  return existsSync(keyFile()) ? "file" : null;
}

/** 文件内容: 原始 32 字节, 或 base64 / hex 文本(openssl rand -base64 32 > 文件 也行); 其它一律不认。 */
function keyFromFileBytes(buf: Buffer): Buffer | null {
  if (buf.length === IDENTITY_KEY_BYTES) return buf;
  const text = buf.toString("utf8").trim();
  if (!/^[A-Za-z0-9+/_=-]+$/.test(text)) return null;
  try {
    return parseIdentityKey(text);
  } catch {
    return null;
  }
}

const CORRUPT_KEY = (file: string) => new IdentityKeyError(`密钥文件 ${file} 不是 32 字节密钥(可能没写完或已损坏): 请删除它让系统重新生成(原密文将无法解密), 或用 ${ENV_KEY} 指定原密钥`);

/** 读密钥文件。读到空 / 半截内容: 文件是刚建的 → 多半是别的进程正在写, 每隔 50 ms 重读, 最多等 KEY_WAIT_MS;
 *  放了之久还是这样 = 损坏, 直接报错(不每次干等)。文件不存在抛 ENOENT, 由调用方去创建。 */
async function readKeyFile(file: string): Promise<Buffer> {
  for (let i = 0; ; i++) {
    let buf: Buffer;
    try {
      buf = await readFile(file);
    } catch (err) {
      if (errno(err) === "ENOENT") throw err;
      throw new IdentityKeyError(`无法读取密钥文件 ${file}: ${(err as Error).message}`);
    }
    const key = keyFromFileBytes(buf);
    if (key) return key;
    const ageMs = Date.now() - (await stat(file).catch(() => ({ mtimeMs: 0 }))).mtimeMs;
    // 0 字节且不是刚建的: 上次启动在"创建"与"写入"之间被杀, 留下了空文件。按"不存在"处理, 让 createKeyFile 删掉重建
    if (buf.length === 0 && ageMs > KEY_WAIT_MS) throw Object.assign(new Error("empty key file"), { code: "ENOENT" });
    if (ageMs > KEY_WAIT_MS || i >= KEY_RETRIES) throw CORRUPT_KEY(file);
    await sleep(KEY_RETRY_MS);
  }
}

/** 独占创建: 多个进程同时首次启动时只有一个写入成功, 其余得到 EEXIST 去读现成的。写失败就删掉自己建的空文件。
 *  已存在的文件若是放了很久的 0 字节文件(上次启动被杀留下的空壳), 删掉重建。 */
async function createKeyFile(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const openExclusive = () => open(file, "wx", 0o600);
  const fh = await openExclusive().catch(async (err: unknown) => {
    if (errno(err) !== "EEXIST") throw err;
    const st = await stat(file).catch(() => null);
    if (!st || st.size !== 0 || Date.now() - st.mtimeMs <= KEY_WAIT_MS) return null; // 别的进程刚抢先创建, 正在写: 去读现成的
    await unlink(file).catch(() => {});
    return openExclusive().catch(() => null);
  });
  if (!fh) return; // 别的进程抢先创建了
  try {
    await fh.writeFile(randomBytes(IDENTITY_KEY_BYTES));
  } catch (err) {
    await fh.close().catch(() => {});
    await unlink(file).catch(() => {});
    throw err;
  }
  await fh.close();
}

/** 解析当前密钥(每次都重新看环境变量, 换密钥立即生效)。失败抛 IdentityKeyError。 */
async function resolveKey(): Promise<{ source: "env" | "file"; key: Buffer }> {
  const fromEnv = envKey();
  if (fromEnv) return { source: "env", key: parseIdentityKey(fromEnv) };
  const file = keyFile();
  try {
    return { source: "file", key: await readKeyFile(file) };
  } catch (err) {
    if (errno(err) !== "ENOENT") throw err;
  }
  await createKeyFile(file); // 不存在 → 独占创建; 被别的进程抢先了 → 读现成的
  return { source: "file", key: await readKeyFile(file) };
}

const isLegacy = (r: { displayName: string; familyContact: string | null }) => !isEncrypted(r.displayName) || (r.familyContact != null && !isEncrypted(r.familyContact));
const identityRows = () => db.select().from(T.elderIdentity).orderBy(asc(T.elderIdentity.elderId));

// ---------- 读

/** 管理员接口用: 解密后的称呼与联系方式(解不开 → null), 按编号排序。密钥不可用 → 抛 IdentityKeyError。 */
export async function identityItems(): Promise<IdentityItem[]> {
  const { key } = await resolveKey();
  return (await identityRows()).map((r) => {
    const displayName = readField(key, r.elderId, "display_name", r.displayName);
    const familyContact = readField(key, r.elderId, "family_contact", r.familyContact);
    if (displayName === null || (r.familyContact != null && familyContact === null)) decryptFailed(r.elderId);
    return { elderId: r.elderId, displayName, familyContact, legacy: isLegacy(r) };
  });
}

/** 编号 → 称呼(只含解得开的行), 给 ?show_names=1 用。密钥不可用或解不开 → 该行跳过 + 提示一次, 不影响其它接口。 */
export async function identityMap(): Promise<Record<string, string>> {
  let key: Buffer;
  try {
    key = (await resolveKey()).key;
  } catch (err) {
    warnOnce("key_unavailable", err);
    return {};
  }
  const names: Record<string, string> = {};
  for (const r of await db.select().from(T.elderIdentity)) {
    const name = readField(key, r.elderId, "display_name", r.displayName);
    if (name === null) decryptFailed(r.elderId);
    else names[r.elderId] = name;
  }
  return names;
}

/** 公开的隐私说明用: 只读, 不建表、不生成密钥。 */
export async function privacyStatus(): Promise<{ identity_encrypted: boolean; identity_key_source: "env" | "file" | null }> {
  const keySource = identityKeySource();
  if (!keySource) return { identity_encrypted: false, identity_key_source: null };
  try {
    const rows = await db.select({ displayName: T.elderIdentity.displayName, familyContact: T.elderIdentity.familyContact }).from(T.elderIdentity);
    return { identity_encrypted: rows.every((r) => !isLegacy(r)), identity_key_source: keySource };
  } catch (err) {
    warnOnce("status_failed", `无法读取身份映射状态: ${(err as Error).message}`);
    return { identity_encrypted: false, identity_key_source: keySource };
  }
}

// ---------- 写(管理员接口)

export async function putIdentity(run: number, v: { elderId: string; displayName: string; familyContact: string | null }): Promise<IdentityItem> {
  const { key } = await resolveKey(); // 密钥不可用 → IdentityKeyError, 路由回给管理员
  const enc = (field: IdentityField, text: string) => encryptField(key, v.elderId, field, text);
  const row = { elderId: v.elderId, displayName: enc("display_name", v.displayName), familyContact: v.familyContact == null ? null : enc("family_contact", v.familyContact) };
  await db.transaction(async (tx) => {
    await tx.insert(T.elderIdentity).values(row).onConflictDoUpdate({ target: T.elderIdentity.elderId, set: row });
    // 事件只带编号, 不带明文
    await tx.insert(T.events).values({ run, ts: new Date(), type: "identity_changed", payload: { elderId: v.elderId } });
  });
  return { elderId: v.elderId, displayName: v.displayName, familyContact: v.familyContact, legacy: false };
}

/** 删除映射(之后只显示编号); 不存在 → false。 */
export async function deleteIdentity(run: number, elderId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const deleted = await tx.delete(T.elderIdentity).where(eq(T.elderIdentity.elderId, elderId)).returning({ elderId: T.elderIdentity.elderId });
    if (!deleted.length) return false;
    await tx.insert(T.events).values({ run, ts: new Date(), type: "identity_deleted", payload: { elderId } });
    return true;
  });
}

/** 初始化 / 换轮时补演示映射(只补缺不覆盖), 直接写密文。密钥不可用就跳过并提示一次, 不影响引擎。 */
export async function seedIdentity(tx: Tx): Promise<void> {
  let key: Buffer;
  try {
    key = (await resolveKey()).key;
  } catch (err) {
    warnOnce("key_unavailable", err);
    return;
  }
  const enc = (elderId: string, field: IdentityField, text: string) => encryptField(key, elderId, field, text);
  await tx.insert(T.elderIdentity).values(IDENTITY_SEED.map((s) => ({ elderId: s.elderId, displayName: enc(s.elderId, "display_name", s.displayName), familyContact: s.familyContact ? enc(s.elderId, "family_contact", s.familyContact) : null }))).onConflictDoNothing();
}

// ---------- 惰性迁移

/** 比较并交换: 只在字段仍是读到的旧值时回写, 不会覆盖并发的管理员修改。 */
async function reencrypt(elderId: string, field: IdentityField, plaintext: string, key: Buffer): Promise<void> {
  const col = field === "display_name" ? T.elderIdentity.displayName : T.elderIdentity.familyContact;
  const value = encryptField(key, elderId, field, plaintext);
  await db.update(T.elderIdentity).set(field === "display_name" ? { displayName: value } : { familyContact: value }).where(and(eq(T.elderIdentity.elderId, elderId), eq(col, plaintext)));
}

async function migrateIdentity(): Promise<void> {
  const { key } = await resolveKey();
  for (const r of await db.select().from(T.elderIdentity)) {
    if (!isEncrypted(r.displayName)) await reencrypt(r.elderId, "display_name", r.displayName, key);
    if (r.familyContact != null && !isEncrypted(r.familyContact)) await reencrypt(r.elderId, "family_contact", r.familyContact, key);
  }
}

let migration: Promise<void> | null = null;

/** 惰性迁移: 把老库里的明文称呼 / 联系方式加密回写。幂等; 进程内成功一次后不再查库, 失败则下次调用重试(只提示一次)。
 *  force: 强制再查一次(运维用 SQL 导入老数据后调用); withEngine / resetAll 里按进程内 memoize 调用, 永不抛错。 */
export function ensureIdentityEncrypted(force = false): Promise<void> {
  if (migration && !force) return migration;
  const p: Promise<void> = migrateIdentity().catch((err) => {
    if (migration === p) migration = null;
    warnOnce("migrate_failed", err);
  });
  migration = p;
  return p;
}
