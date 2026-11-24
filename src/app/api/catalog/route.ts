import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { objects, columns, datasources } from "@/server/db/schema";
import { and, eq, like, or, sql, inArray } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { guessDomain } from "@/server/govern/profile";

/** 数据目录列表：支持按数据源 / 关键字 / 业务域 / 认证状态过滤，并遵守数据授权 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限查看数据目录");
    const sp = new URL(req.url).searchParams;
    const datasourceId = sp.get("datasourceId");
    const q = (sp.get("q") ?? "").trim();
    const domain = sp.get("domain") ?? "";
    const certified = sp.get("certified");
    const limit = Math.min(Number(sp.get("limit") ?? 200), 500);

    const dsList = await db.select().from(datasources);
    const clauses = [eq(objects.missing, 0)];
    if (datasourceId) clauses.push(eq(objects.datasourceId, datasourceId));
    if (domain) clauses.push(eq(objects.domain, domain));
    if (certified === "1") clauses.push(eq(objects.certified, 1));
    if (q) {
      clauses.push(
        or(
          like(objects.name, `%${q}%`),
          like(objects.displayName, `%${q}%`),
          like(objects.comment, `%${q}%`),
          like(objects.description, `%${q}%`),
        )!,
      );
    }
    const rows = await db.select().from(objects).where(and(...clauses)).limit(limit);
    const ids = rows.map((r) => r.id);
    const colRows = ids.length ? await db.select().from(columns).where(inArray(columns.objectId, ids)) : [];
    const colCount = new Map<string, number>();
    for (const c of colRows) colCount.set(c.objectId, (colCount.get(c.objectId) ?? 0) + 1);

    // 授权过滤
    const plans = new Map<string, Awaited<ReturnType<typeof accessPlanFor>>>();
    for (const d of dsList) {
      plans.set(d.id, await accessPlanFor(user, d.id, { datasourceDefaultScopeId: d.defaultScopeId }));
    }
    const dsName = new Map(dsList.map((d) => [d.id, d.name]));
    const dsType = new Map(dsList.map((d) => [d.id, d.type]));

    const visible = rows.filter((r) => {
      const plan = plans.get(r.datasourceId);
      return plan ? tableAllowed(plan, `${r.schemaName}.${r.name}`, r.name) : false;
    });

    return Response.json({
      total: rows.length,
      visible: visible.length,
      domains: Array.from(new Set(rows.map((r) => r.domain).filter(Boolean))).sort(),
      items: visible.map((r) => ({
        id: r.id,
        datasourceId: r.datasourceId,
        datasourceName: dsName.get(r.datasourceId) ?? "",
        sourceType: dsType.get(r.datasourceId) ?? "",
        schema: r.schemaName,
        name: r.name,
        kind: r.kind,
        displayName: r.displayName,
        comment: r.comment,
        domain: r.domain,
        sensitivity: r.sensitivity,
        certified: r.certified === 1,
        rowCount: r.rowCount,
        sizeBytes: r.sizeBytes,
        columnCount: colCount.get(r.id) ?? 0,
        popularity: r.popularity,
        lastSyncedAt: r.lastSyncedAt,
      })),
    });
  });
}

/** 维护表的业务信息（中文名、描述、业务域、敏感级别、是否认证） */
export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("catalog:write");
    const body = await json<{
      id: string;
      displayName?: string;
      description?: string;
      domain?: string;
      sensitivity?: "public" | "internal" | "confidential" | "restricted";
      certified?: boolean;
      owner?: string;
    }>(req);
    if (!body.id) return fail(400, "缺少 id");
    await db
      .update(objects)
      .set({
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.domain !== undefined ? { domain: body.domain } : {}),
        ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity } : {}),
        ...(body.certified !== undefined ? { certified: body.certified ? 1 : 0 } : {}),
        ...(body.owner !== undefined ? { owner: body.owner } : {}),
      })
      .where(eq(objects.id, body.id));
    return Response.json({ ok: true, by: user.name });
  });
}

/** 批量自动补全业务域（基于表名/注释启发式） */
export async function PUT(req: NextRequest) {
  return handle(async () => {
    await requirePermission("catalog:write");
    const body = await json<{ datasourceId?: string }>(req);
    const rows = await db
      .select()
      .from(objects)
      .where(body.datasourceId ? eq(objects.datasourceId, body.datasourceId) : sql`1=1`);
    let updated = 0;
    for (const r of rows) {
      if (r.domain) continue;
      const d = guessDomain(r.name, r.comment);
      if (d) {
        await db.update(objects).set({ domain: d }).where(eq(objects.id, r.id));
        updated++;
      }
    }
    return Response.json({ updated });
  });
}
