import { cookies } from "next/headers";
import { createHmac, timingSafeEqual } from "node:crypto";
import { db } from "@/server/db";
import { users, roles, userRoles } from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { secret } from "@/server/crypto";
import type { Permission } from "@/server/validation";

export const SESSION_COOKIE = "abi_session";
const MAX_AGE = 60 * 60 * 24 * 7;

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  roleIds: string[];
  permissions: Permission[];
};

function sign(payload: string): string {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

export function createToken(userId: string): string {
  const body = Buffer.from(JSON.stringify({ sub: userId, exp: Math.floor(Date.now() / 1000) + MAX_AGE })).toString(
    "base64url",
  );
  return `${body}.${sign(body)}`;
}

/**
 * 校验会话 token。
 *
 * 导出给 MCP 的 Bearer token 复用同一套签名：外部 Agent 用同一个 token
 * 既可以走 Cookie 会话，也能通过 `Authorization: Bearer <token>` 调 MCP，
 * 不必为 Agent 单独维护一套凭证体系。
 */
export function verifyToken(token: string): string | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString()) as { sub?: string; exp?: number };
    if (!parsed.sub || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed.sub;
  } catch {
    return null;
  }
}

export async function setSessionCookie(userId: string) {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, createToken(userId), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: MAX_AGE,
  });
}

export async function clearSessionCookie() {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
}

/** 读取当前登录用户（含角色与权限并集）；未登录返回 null */
export async function getSessionUser(): Promise<SessionUser | null> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return loadUserByToken(token);
}

/** 由会话 token 还原完整用户（含角色与权限并集）；token 无效或用户被停用时返回 null */
export async function loadUserByToken(token: string): Promise<SessionUser | null> {
  const userId = verifyToken(token);
  if (!userId) return null;
  return loadUserById(userId);
}

/**
 * 按用户 id 还原完整用户（含角色与权限并集）。
 *
 * MCP 的两种凭证最终都落到这里：
 *   - 会话 Cookie → verifyToken → loadUserById
 *   - 个人访问令牌 → personal-tokens.verifyPersonalToken → loadUserById
 * 保证「同一个身份，无论用哪种凭证，权限完全一致」。
 */
export async function loadUserById(userId: string): Promise<SessionUser | null> {
  const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!u || u.status !== "active") return null;
  const links = await db.select().from(userRoles).where(eq(userRoles.userId, userId));
  const roleIds = links.map((l) => l.roleId);
  let perms: string[] = [];
  if (roleIds.length > 0) {
    const rs = await db.select().from(roles).where(inArray(roles.id, roleIds));
    for (const r of rs) {
      try {
        perms.push(...(JSON.parse(r.permissions) as string[]));
      } catch {
        /* ignore */
      }
    }
  }
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    isAdmin: u.isAdmin === 1,
    roleIds,
    permissions: Array.from(new Set(perms)) as Permission[],
  };
}

export function can(user: SessionUser | null, permission: Permission): boolean {
  if (!user) return false;
  if (user.isAdmin) return true;
  return user.permissions.includes(permission);
}

export function canAny(user: SessionUser | null, permissions: Permission[]): boolean {
  return permissions.some((p) => can(user, p));
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Route Handler 用：取当前用户，未登录直接抛 401 */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) throw new HttpError(401, "未登录或会话已过期");
  return user;
}

export async function requirePermission(permission: Permission): Promise<SessionUser> {
  const user = await requireUser();
  if (!can(user, permission)) throw new HttpError(403, "没有权限执行该操作");
  return user;
}
