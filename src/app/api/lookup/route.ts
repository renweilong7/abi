import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { objects, columns, datasources } from "@/server/db/schema";
import { eq, and } from "drizzle-orm";
import { requireUser, can } from "@/server/auth";
import { handle, fail } from "@/server/http";

/** 供前端做表/字段联想（授权列表、编辑指标时选列等） */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const sp = new URL(req.url).searchParams;
    const datasourceId = sp.get("datasourceId");
    const q = (sp.get("q") ?? "").toLowerCase();
    const objectId = sp.get("objectId");

    if (objectId) {
      const includeDisabled = new URL(req.url).searchParams.get("includeDisabled") === "1";
      const cols = await db.select().from(columns).where(eq(columns.objectId, objectId)).orderBy(columns.position);
      // 未勾选的字段不参与下游（指标度量、质量规则、同义词、授权规则…）
      const list = includeDisabled ? cols : cols.filter((c) => c.enabled === 1);
      return Response.json(
        list.map((c) => ({
          name: c.name,
          dataType: c.dataType,
          semanticType: c.semanticType,
          role: c.role,
          displayName: c.displayName,
          comment: c.comment,
        })),
      );
    }

    const rows = await db
      .select()
      .from(objects)
      .where(datasourceId ? and(eq(objects.datasourceId, datasourceId), eq(objects.missing, 0)) : eq(objects.missing, 0))
      .limit(1000);
    const ds = await db.select().from(datasources);
    const dsName = new Map(ds.map((d) => [d.id, d.name]));
    return Response.json(
      rows
        .filter((r) => !q || r.name.toLowerCase().includes(q) || r.displayName.toLowerCase().includes(q) || r.schemaName.toLowerCase().includes(q))
        .map((r) => ({
          id: r.id,
          datasourceId: r.datasourceId,
          datasourceName: dsName.get(r.datasourceId) ?? "",
          schema: r.schemaName,
          name: r.name,
          displayName: r.displayName,
          comment: r.comment,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
  });
}
