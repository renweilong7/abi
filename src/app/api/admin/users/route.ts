import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { users, roles, userRoles, scopes, datasourceGrants, datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { requirePermission, requireUser, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { userInput, roleInput, scopeInput, ALL_PERMISSIONS } from "@/server/validation";
import { hashPassword } from "@/server/crypto";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";

/* 用户列表 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    const sp = new URL(req.url).searchParams;
    const what = sp.get("what") ?? "users";

    if (what === "roles") {
      const rs = await db.select().from(roles);
      return Response.json(
        rs.map((r) => ({
          id: r.id,
          key: r.key,
          name: r.name,
          description: r.description,
          permissions: parseJson<string[]>(r.permissions, []),
          isSystem: r.isSystem === 1,
        })),
      );
    }

    if (what === "scopes") {
      if (!can(user, "user:write") && !can(user, "user:read")) return fail(403, "没有权限");
      const ss = await db.select().from(scopes);
      return Response.json(
        ss.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          rowRules: parseJson(s.rowRules, []),
          columnRules: parseJson(s.columnRules, []),
        })),
      );
    }

    if (what === "grants") {
      if (!can(user, "user:read")) return fail(403, "没有权限");
      const g = await db.select().from(datasourceGrants);
      return Response.json(g);
    }

    if (!can(user, "user:read")) return fail(403, "没有权限查看用户");
    const us = await db.select().from(users);
    const links = await db.select().from(userRoles);
    const rs = await db.select().from(roles);
    const roleName = new Map(rs.map((r) => [r.id, r.name]));
    return Response.json(
      us.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        status: u.status,
        isAdmin: u.isAdmin === 1,
        createdAt: u.createdAt,
        roleIds: links.filter((l) => l.userId === u.id).map((l) => l.roleId),
        roleNames: links.filter((l) => l.userId === u.id).map((l) => roleName.get(l.roleId) ?? "?"),
      })),
    );
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const actor = await requirePermission("user:write");
    const body = await json<Record<string, unknown> & { action?: string }>(req);

    if (body.action === "role") {
      const input = roleInput.parse(body);
      const id = newId("role");
      try {
        await db.insert(roles).values({
          id,
          key: input.key,
          name: input.name,
          description: input.description,
          permissions: toJson(input.permissions.filter((p) => (ALL_PERMISSIONS as string[]).includes(p))),
          isSystem: 0,
          createdAt: nowSeconds(),
        });
      } catch {
        return fail(409, `角色标识「${input.key}」已存在`);
      }
      await logAudit({ userId: actor.id, actorName: actor.name, action: "role.create", targetType: "role", targetId: id, detail: input.name });
      return Response.json({ id }, { status: 201 });
    }

    if (body.action === "scope") {
      const input = scopeInput.parse(body);
      const id = newId("scope");
      await db.insert(scopes).values({
        id,
        name: input.name,
        description: input.description,
        rowRules: toJson(input.rowRules),
        columnRules: toJson(input.columnRules),
        createdAt: nowSeconds(),
      });
      await logAudit({ userId: actor.id, actorName: actor.name, action: "scope.create", targetType: "scope", targetId: id, detail: input.name });
      return Response.json({ id }, { status: 201 });
    }

    if (body.action === "grant") {
      const g = body as unknown as {
        subjectType: "user" | "role";
        subjectId: string;
        datasourceId: string;
        tablePattern?: string;
        effect?: "allow" | "deny";
        scopeId?: string | null;
      };
      if (!g.subjectType || !g.subjectId || !g.datasourceId) return fail(400, "参数不完整");
      const id = newId("grant");
      await db.insert(datasourceGrants).values({
        id,
        subjectType: g.subjectType,
        subjectId: g.subjectId,
        datasourceId: g.datasourceId,
        tablePattern: g.tablePattern || "*",
        effect: g.effect || "allow",
        scopeId: g.scopeId || null,
      });
      await logAudit({ userId: actor.id, actorName: actor.name, action: "grant.create", targetType: "grant", targetId: id, detail: `${g.tablePattern || "*"}` });
      return Response.json({ id }, { status: 201 });
    }

    const input = userInput.parse(body);
    if (!input.password) return fail(400, "请设置初始密码");
    const id = newId("usr");
    const existed = await db.select().from(users).where(eq(users.email, input.email));
    if (existed.length > 0) return fail(409, "该邮箱已存在");
    await db.insert(users).values({
      id,
      email: input.email.toLowerCase(),
      name: input.name,
      passwordHash: hashPassword(input.password),
      status: input.status,
      isAdmin: input.isAdmin ? 1 : 0,
      createdAt: nowSeconds(),
    });
    for (const rid of input.roleIds) {
      await db.insert(userRoles).values({ userId: id, roleId: rid });
    }
    await logAudit({ userId: actor.id, actorName: actor.name, action: "user.create", targetType: "user", targetId: id, detail: input.email });
    return Response.json({ id }, { status: 201 });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const actor = await requirePermission("user:write");
    const body = await json<Record<string, unknown> & { action?: string; id?: string }>(req);
    if (!body.id) return fail(400, "缺少 id");

    if (body.action === "role") {
      const input = roleInput.partial().parse(body);
      const [r] = await db.select().from(roles).where(eq(roles.id, body.id)).limit(1);
      if (!r) return fail(404, "角色不存在");
      if (r.isSystem === 1 && input.key && input.key !== r.key) return fail(400, "系统角色的标识不可修改");
      await db
        .update(roles)
        .set({
          ...(input.key !== undefined && r.isSystem === 0 ? { key: input.key } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.permissions !== undefined
            ? { permissions: toJson(input.permissions.filter((p) => (ALL_PERMISSIONS as string[]).includes(p))) }
            : {}),
        })
        .where(eq(roles.id, body.id));
      return Response.json({ ok: true });
    }

    if (body.action === "scope") {
      const input = scopeInput.partial().parse(body);
      await db
        .update(scopes)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.rowRules !== undefined ? { rowRules: toJson(input.rowRules) } : {}),
          ...(input.columnRules !== undefined ? { columnRules: toJson(input.columnRules) } : {}),
        })
        .where(eq(scopes.id, body.id));
      return Response.json({ ok: true });
    }

    const input = userInput.partial().parse(body);
    const [u] = await db.select().from(users).where(eq(users.id, body.id)).limit(1);
    if (!u) return fail(404, "用户不存在");
    if (u.id === actor.id && input.status === "disabled") return fail(400, "不能禁用自己");
    await db
      .update(users)
      .set({
        ...(input.email !== undefined ? { email: input.email.toLowerCase() } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.isAdmin !== undefined ? { isAdmin: input.isAdmin ? 1 : 0 } : {}),
        ...(input.password ? { passwordHash: hashPassword(input.password) } : {}),
      })
      .where(eq(users.id, u.id));
    if (input.roleIds !== undefined) {
      await db.delete(userRoles).where(eq(userRoles.userId, u.id));
      for (const rid of input.roleIds) await db.insert(userRoles).values({ userId: u.id, roleId: rid });
    }
    await logAudit({ userId: actor.id, actorName: actor.name, action: "user.update", targetType: "user", targetId: u.id, detail: u.email });
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const actor = await requirePermission("user:write");
    const sp = new URL(req.url).searchParams;
    const id = sp.get("id");
    const what = sp.get("what") ?? "user";
    if (!id) return fail(400, "缺少 id");
    if (what === "role") {
      const [r] = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
      if (r?.isSystem === 1) return fail(400, "系统内置角色不可删除");
      await db.delete(userRoles).where(eq(userRoles.roleId, id));
      await db.delete(datasourceGrants).where(eq(datasourceGrants.subjectId, id));
      await db.delete(roles).where(eq(roles.id, id));
    } else if (what === "scope") {
      await db.update(datasourceGrants).set({ scopeId: null }).where(eq(datasourceGrants.scopeId, id));
      await db.update(datasources).set({ defaultScopeId: null }).where(eq(datasources.defaultScopeId, id));
      await db.delete(scopes).where(eq(scopes.id, id));
    } else if (what === "grant") {
      await db.delete(datasourceGrants).where(eq(datasourceGrants.id, id));
    } else {
      if (id === actor.id) return fail(400, "不能删除自己");
      await db.delete(userRoles).where(eq(userRoles.userId, id));
      await db.delete(datasourceGrants).where(eq(datasourceGrants.subjectId, id));
      await db.delete(users).where(eq(users.id, id));
    }
    await logAudit({ userId: actor.id, actorName: actor.name, action: `${what}.delete`, targetType: what, targetId: id });
    return Response.json({ ok: true });
  });
}
