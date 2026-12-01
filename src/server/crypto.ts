import { createHash, randomBytes, scryptSync, timingSafeEqual, createCipheriv, createDecipheriv } from "node:crypto";

/**
 * 密钥：ABI_SECRET
 *
 * 生产环境（NODE_ENV=production）**必须**显式配置：缺失时直接抛错，而不是回落到一个
 * 写在源码里的默认值——那个默认值是公开的，等于所有数据源密码、API Key 与登录会话
 * 都能被任何人离线解出来。
 *
 * 开发环境保留默认值，避免本地 `npm run dev` 前还要先配环境变量。
 */
const DEV_SECRET = "abi-dev-secret-change-me-in-production";

export function secret(): string {
  const configured = process.env.ABI_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "生产环境必须设置 ABI_SECRET（用于加密数据源密码 / 模型 API Key 与签名登录会话）。" +
        "请生成一段足够长的随机字符串，例如：openssl rand -base64 48",
    );
  }
  return DEV_SECRET;
}

function keyOf(salt: string): Buffer {
  return createHash("sha256").update(secret()).update(salt).digest();
}

/* ------------------------------------------------------------------ 密码 */

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

/* ------------------------------------------------------------------ 可逆加密（保存数据源密码 / API Key） */

const IV_LEN = 12;

export function encrypt(plain: string): string {
  if (!plain) return "";
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", keyOf("enc"), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

export function decrypt(payload: string): string {
  if (!payload) return "";
  if (!payload.startsWith("v1:")) return payload; // 兼容明文（迁移场景）
  const [, iv, tag, data] = payload.split(":");
  const decipher = createDecipheriv("aes-256-gcm", keyOf("enc"), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export function maskSecret(plain: string): string {
  if (!plain) return "";
  if (plain.length <= 6) return "••••••";
  return `${plain.slice(0, 3)}••••••${plain.slice(-4)}`;
}
