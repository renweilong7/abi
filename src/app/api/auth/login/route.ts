import { NextRequest, NextResponse } from "next/server";
import { db } from "@/server/db";
import { users, roles, userRoles } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { verifyPassword } from "@/server/crypto";
import { setSessionCookie } from "@/server/auth";
import { handle, fail, json } from "@/server/http";
import { logAudit } from "@/server/audit";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await json<{ email?: string; password?: string }>(req);
    const email = (body.email ?? "").trim().toLowerCase();
    const password = body.password ?? "";
    if (!email || !password) return fail(400, "请输入邮箱和密码");

    const [u] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    if (!u || !verifyPassword(password, u.passwordHash)) {
      return fail(401, "邮箱或密码不正确");
    }
    if (u.status !== "active") return fail(403, "账号已被禁用，请联系管理员");

    await setSessionCookie(u.id);
    const links = await db.select().from(userRoles).where(eq(userRoles.userId, u.id));
    const rs = links.length ? await db.select().from(roles) : [];
    await logAudit({ userId: u.id, actorName: u.name, action: "login", targetType: "user", targetId: u.id, ip: req.headers.get("x-forwarded-for") ?? "" });
    return NextResponse.json({ ok: true, roles: rs.map((r) => r.name) });
  });
}
