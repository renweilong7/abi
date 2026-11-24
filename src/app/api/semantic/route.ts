import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { semanticTables, semanticTerms, objects, metrics } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { newId, nowSeconds, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";

/**
 * 语义模型接口（已收敛到表详情）
 *   POST { action: "toggle", objectId, enabled }  纳入 / 移出问数召回
 *   POST { action: "add_term", term, targetType, targetRef, datasourceId }  新增同义词
 *   POST { action: "delete_term", id }             删除同义词
 * 「纳入问数召回」是独立开关：开启即被问数检索到、可作为关联关系端点，
 * 不要求先配时间维度或指标；数据授权仍在其之上兜底。
 * 表关联已下线：不再维护 JOIN 关系，跨表查询由模型按同名字段推断。
 */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const [sem, terms, mets] = await Promise.all([
      db.select().from(semanticTables),
      db.select().from(semanticTerms),
      db.select().from(metrics),
    ]);
    return Response.json({
      tables: sem.map((s) => ({ id: s.id, objectId: s.objectId, name: s.name, enabled: s.enabled === 1 })),
      terms: terms.map((t) => ({ id: t.id, term: t.term, targetType: t.targetType, targetRef: t.targetRef, datasourceId: t.datasourceId })),
      metrics: mets.map((m) => ({ id: m.id, name: m.name, semanticTableId: m.semanticTableId })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await json<{
      action: "toggle" | "add_term" | "delete_term";
      objectId?: string;
      enabled?: boolean;
      id?: string;
      term?: string;
      targetType?: "table" | "column" | "metric";
      targetRef?: string;
      datasourceId?: string;
    }>(req);

    if (body.action === "toggle") {
      const user = await requirePermission("catalog:write");
      if (!body.objectId) return fail(400, "缺少 objectId");
      const [obj] = await db.select().from(objects).where(eq(objects.id, body.objectId)).limit(1);
      if (!obj) return fail(404, "表不存在");
      const [existing] = await db.select().from(semanticTables).where(eq(semanticTables.objectId, obj.id)).limit(1);
      // 移出召回：删除语义层记录（表本身、目录元数据、指标绑定都保留）
      if (body.enabled === false) {
        if (existing) await db.delete(semanticTables).where(eq(semanticTables.id, existing.id));
        await logAudit({ userId: user.id, actorName: user.name, action: "semantic.remove", targetType: "table", targetId: obj.id, detail: obj.name });
        return Response.json({ ok: true, enabled: false });
      }
      // 纳入召回：幂等；已存在但被停用的记录重新置为 enabled=1
      if (existing && existing.enabled !== 1) {
        await db.update(semanticTables).set({ enabled: 1 }).where(eq(semanticTables.id, existing.id));
        await logAudit({ userId: user.id, actorName: user.name, action: "semantic.add", targetType: "table", targetId: obj.id, detail: obj.name });
        return Response.json({ ok: true, enabled: true });
      }
      if (!existing) {
        await db.insert(semanticTables).values({
          id: newId("sem"),
          datasourceId: obj.datasourceId,
          objectId: obj.id,
          name: obj.name,
          config: toJson({}),
          enabled: 1,
          note: "",
          createdAt: nowSeconds(),
        });
        await logAudit({ userId: user.id, actorName: user.name, action: "semantic.add", targetType: "table", targetId: obj.id, detail: obj.name });
      }
      return Response.json({ ok: true, enabled: true });
    }

    if (body.action === "add_term") {
      await requirePermission("catalog:write");
      if (!body.term || !body.targetType || !body.targetRef) return fail(400, "参数不完整");
      const id = newId("ster");
      await db.insert(semanticTerms).values({
        id,
        datasourceId: body.datasourceId ?? null,
        term: body.term,
        targetType: body.targetType,
        targetRef: body.targetRef,
        weight: 1,
      });
      return Response.json({ id }, { status: 201 });
    }

    if (body.action === "delete_term") {
      await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      await db.delete(semanticTerms).where(eq(semanticTerms.id, body.id));
      return Response.json({ ok: true });
    }

    return fail(400, "未知操作");
  });
}
