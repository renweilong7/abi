import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { semanticTables, objects } from "@/server/db/schema";
import { loadAllDerivedFields } from "@/server/fields/store";
import { eq } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { newId, nowSeconds, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";

/**
 * 语义模型接口（已收敛到表详情）
 *   POST { action: "toggle", objectId, enabled }  纳入 / 移出问数召回
 *
 * 「纳入问数召回」是独立开关，**对所有检索与执行工具生效**（见 tools/access-scope.ts）：
 * 开启即可被问数检索到、可作为关联关系端点；数据授权仍在其之上兜底。
 *
 * 同义词（原 `add_term` / `delete_term`）已下线：它是「表的另一个叫法」的独立存储，
 * 与 `objects.aliases` / `fields.aliases` 是完全相同的事，却各有一套表、UI 与读取逻辑。
 * 现在统一到治理资产的别名/关键词字段上，不再有第三个入口。
 */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const [sem, mets] = await Promise.all([
      db.select().from(semanticTables),
      loadAllDerivedFields(),
    ]);
    return Response.json({
      tables: sem.map((s) => ({ id: s.id, objectId: s.objectId, name: s.name, enabled: s.enabled === 1 })),
      /** 指标的唯一形态是派生字段（不归属单张表，归属由输入字段决定） */
      metrics: mets.map((m) => ({ id: m.id, name: m.displayName || m.key, key: m.key, status: m.derived?.status ?? "draft" })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await json<{
      action: "toggle";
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

    return fail(400, "未知操作");
  });
}
