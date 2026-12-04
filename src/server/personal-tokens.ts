/**
 * 个人访问令牌（Personal Access Token, PAT）
 *
 * 用途：让外部 Agent（Claude Code / Codex / Cursor …）通过 `Authorization: Bearer <token>`
 * 调用 ABI 的 MCP 端点，而不必从浏览器里手工抄会话 Cookie。
 *
 * ## 设计取舍
 *
 * | 决策 | 理由 |
 * |------|------|
 * | 前缀 `abi_pat_` | 泄密时能被密钥扫描工具（gitleaks / GitHub secret scanning）识别 |
 * | **只存 sha256 哈希** | 数据库泄露也拿不到可用的明文 |
 * | 明文只返回一次 | 行业惯例；之后任何人（包括管理员）都无法再看到 |
 * | 权限**严格继承用户** | 不引入「token 权限 > 用户权限」的越权面；要更小范围就建权限更小的账号 |
 * | 独立吊销 | 会话 Cookie 签死 7 天不可撤销；PAT 必须能一键止损 |
 * | 记录末 4 位 + 名称 | 审计日志里能分辨「是哪个 token 在调用」 |
 *
 * 与 `auth.ts` 的 `createToken` 的区别：那个是**会话签名**（无状态、不可吊销），
 * 这个是**数据库凭证**（有状态、可列举、可吊销、可设有效期）。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "@/server/db";
import { personalTokens, users } from "@/server/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { nowSeconds } from "@/lib/utils";
import type { SessionUser } from "@/server/auth";
import { loadUserById } from "@/server/auth";

/** 令牌前缀：便于识别这是 ABI 的 PAT */
export const PAT_PREFIX = "abi_pat_";
/** 随机部分长度（base64url 字符数） */
const RANDOM_LEN = 40;
/** 默认有效期（天）；0 表示永久 */
export const DEFAULT_TTL_DAYS = 90;
export const MAX_TTL_DAYS = 3650;

export type PatRecord = {
  id: string;
  userId: string;
  name: string;
  /** 末 4 位，仅用于展示与审计 */
  last4: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** 过期时间戳；null 表示永久 */
  expiresAt: number | null;
  revokedAt: number | null;
  /** 创建时的用途备注（如「Claude Code 本地」） */
  note: string;
};

/** 判断一个 Bearer 值是不是 PAT（而不是会话 token） */
export function isPersonalToken(value: string): boolean {
  return value.startsWith(PAT_PREFIX);
}

/**
 * 令牌哈希。
 *
 * 用 sha256 而不是 scrypt/bcrypt：PAT 本身是高熵随机串（40 字符 base64url ≈ 240 bit），
 * 不存在可被暴力枚举的字典空间，不需要慢哈希；而鉴权路径每请求都会调用，慢哈希会成为性能负担。
 */
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * 生成一个新令牌。
 *
 * @returns 明文（**只此一次**）与可落库的记录
 */
export function generateToken(): { plain: string; hash: string; last4: string } {
  const random = randomBytes(48).toString("base64url").slice(0, RANDOM_LEN);
  const plain = `${PAT_PREFIX}${random}`;
  return { plain, hash: hashToken(plain), last4: plain.slice(-4) };
}

export async function createPersonalToken(params: {
  userId: string;
  name: string;
  note?: string;
  /** 有效天数；0 表示永久 */
  ttlDays?: number;
}): Promise<{ token: PatRecord; plain: string }> {
  const { plain, hash, last4 } = generateToken();
  const now = nowSeconds();
  const ttl = params.ttlDays ?? DEFAULT_TTL_DAYS;
  const id = `pat_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

  await db.insert(personalTokens).values({
    id,
    userId: params.userId,
    name: params.name.slice(0, 60) || "未命名令牌",
    tokenHash: hash,
    last4,
    note: (params.note ?? "").slice(0, 200),
    createdAt: now,
    lastUsedAt: null,
    expiresAt: ttl > 0 ? now + ttl * 86400 : null,
    revokedAt: null,
  });

  return {
    plain,
    token: {
      id,
      userId: params.userId,
      name: params.name,
      last4,
      note: params.note ?? "",
      createdAt: now,
      lastUsedAt: null,
      expiresAt: ttl > 0 ? now + ttl * 86400 : null,
      revokedAt: null,
    },
  };
}

/** 列出某个用户的令牌（不含哈希） */
export async function listPersonalTokens(userId: string): Promise<PatRecord[]> {
  const rows = await db
    .select()
    .from(personalTokens)
    .where(eq(personalTokens.userId, userId))
    .orderBy(desc(personalTokens.createdAt));
  return rows.map(toRecord);
}

/** 吊销：保留记录以便审计，不回删 */
export async function revokePersonalToken(id: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select()
    .from(personalTokens)
    .where(and(eq(personalTokens.id, id), eq(personalTokens.userId, userId)))
    .limit(1);
  if (!row || row.revokedAt) return false;
  await db.update(personalTokens).set({ revokedAt: nowSeconds() }).where(eq(personalTokens.id, id));
  return true;
}

export type VerifyResult =
  | { ok: true; user: SessionUser; token: PatRecord }
  | { ok: false; reason: "invalid" | "expired" | "revoked" | "user_inactive" };

/**
 * 校验 PAT 并返回其所属用户（含角色与权限并集）。
 *
 * 校验顺序刻意如此：
 *   1. 先查库拿到记录（无效 → invalid，不区分「不存在」与「格式错」，避免探测）
 *   2. 再判断吊销 / 过期 —— 这两种要给出**不同的**提示，用户才知道该续期还是被撤销了
 *   3. 最后确认账号仍然可用（离职禁用后 token 立即失效）
 */
export async function verifyPersonalToken(token: string): Promise<VerifyResult> {
  const hash = hashToken(token);
  const [row] = await db.select().from(personalTokens).where(eq(personalTokens.tokenHash, hash)).limit(1);
  if (!row) return { ok: false, reason: "invalid" };

  // 常数时间比较，避免时序侧信道（虽然 hash 已等长，仍保留严格写法）
  const a = Buffer.from(hash);
  const b = Buffer.from(row.tokenHash);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "invalid" };

  const now = nowSeconds();
  if (row.revokedAt) return { ok: false, reason: "revoked" };
  if (row.expiresAt && row.expiresAt < now) return { ok: false, reason: "expired" };

  const user = await loadUserById(row.userId);
  if (!user) return { ok: false, reason: "user_inactive" };

  // 记录最近使用时间（失败不阻塞鉴权）
  void db
    .update(personalTokens)
    .set({ lastUsedAt: now })
    .where(eq(personalTokens.id, row.id))
    .catch(() => undefined);

  return { ok: true, user, token: toRecord(row) };
}

/** 令牌是否「有效但即将过期」（用于列表页提醒） */
export function isExpiringSoon(record: PatRecord, withinDays = 14): boolean {
  if (!record.expiresAt) return false;
  const left = record.expiresAt - nowSeconds();
  return left > 0 && left < withinDays * 86400;
}

/** 令牌当前状态（列表页展示用） */
export function tokenStatus(record: PatRecord): "active" | "expired" | "revoked" {
  if (record.revokedAt) return "revoked";
  if (record.expiresAt && record.expiresAt < nowSeconds()) return "expired";
  return "active";
}

function toRecord(row: typeof personalTokens.$inferSelect): PatRecord {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    last4: row.last4,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    note: row.note,
  };
}

/** 确认用户存在且可用（供接口层复用） */
export async function userIsActive(userId: string): Promise<boolean> {
  const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  return Boolean(u && u.status === "active");
}
