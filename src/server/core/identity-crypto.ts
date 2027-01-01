// 身份映射加密的纯函数(AES-256-GCM): 无 IO, 密钥由调用方(src/server/identity.ts)传入。
// 存储格式 "v1:<iv base64>:<密文 base64>:<tag base64>", 仍是 text 列, 老库无需迁移;
// 不以 "v1:" 开头的值视为旧版明文, 原样返回。AAD 绑定 表 / 行 / 字段: 把密文挪到别的行或别的字段都解不开。
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const IDENTITY_PREFIX = "v1:";
export const IDENTITY_KEY_BYTES = 32;
export type IdentityField = "display_name" | "family_contact";

/** 密钥不可用(环境变量格式不对 / 密钥文件损坏或无法创建)。消息里不含密钥内容, 可以直接回给管理员。 */
export class IdentityKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityKeyError";
  }
}

export const isEncrypted = (v: string | null | undefined): v is string => typeof v === "string" && v.startsWith(IDENTITY_PREFIX);

/** AAD = identity:elder_identity:${elderId}:${field} */
export const aadOf = (elderId: string, field: IdentityField): Buffer => Buffer.from(`identity:elder_identity:${elderId}:${field}`, "utf8");

export const generateIdentityKey = (): Buffer => randomBytes(IDENTITY_KEY_BYTES);

/** 密钥文本: 32 字节的 base64(标准或 url-safe 字母)或 64 位十六进制; 其它一律报错, 不猜。 */
export function parseIdentityKey(raw: string): Buffer {
  const v = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) {
    const key = Buffer.from(v, v.includes("-") || v.includes("_") ? "base64url" : "base64");
    if (key.length === IDENTITY_KEY_BYTES) return key;
  }
  throw new IdentityKeyError("HOME_CARE_IDENTITY_KEY 不合法: 需要 32 字节密钥的 base64(44 个字符)或 64 位十六进制");
}

export function encryptField(key: Buffer, elderId: string, field: IdentityField, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aadOf(elderId, field));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${IDENTITY_PREFIX}${iv.toString("base64")}:${ciphertext.toString("base64")}:${cipher.getAuthTag().toString("base64")}`;
}

/** 解密一条密文; 不以 v1: 开头 → 当作旧版明文原样返回(兼容老库)。校验失败(换了密钥 / 被篡改 / 挪了行或字段 / 格式损坏)抛错。 */
export function decryptField(key: Buffer, elderId: string, field: IdentityField, stored: string): string {
  if (!isEncrypted(stored)) return stored;
  // 密文段可以为空(明文是空串), iv 与 tag 必须有
  const rest = stored.slice(IDENTITY_PREFIX.length).split(":");
  if (rest.length !== 3 || !rest[0] || !rest[2]) throw new Error("身份密文格式不正确");
  const [iv, ciphertext, tag] = rest as [string, string, string];
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAAD(aadOf(elderId, field));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}

/** 读一个字段: 旧版明文原样返回; v1: 密文解不开 → null(不抛错, 调用方按"称呼不可用"处理)。 */
export function readField(key: Buffer, elderId: string, field: IdentityField, stored: string | null): string | null {
  if (stored == null || !isEncrypted(stored)) return stored;
  try {
    return decryptField(key, elderId, field, stored);
  } catch {
    return null;
  }
}
