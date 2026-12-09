import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { objects } from "@/server/db/schema";
import { loadRecallableDefinitions } from "@/server/govern/business-definitions";
import { eq } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";

import { logAudit } from "@/server/audit";

/**
 * 语义模型接口（已收敛到表详情）
 *   POST { action: "toggle", objectId, enabled }  纳入 / 移出问数召回
 *
 * 「纳入问数召回」是独立开关，**对所有检索与执行工具生效**（见 tools/access-scope.ts）：
 * 开启即可被问数检索到、可作为关联关系端点；数据授权仍在其之上兜底。
 *
 * 语义是**默认召回、显式排除**（`objects.enabled`，默认 1），与 `fields.enabled` 对称：
 * 「移出」是把它置 0，不再是删除记录——删记录的表达方式只属于过去的 `semantic_tables`，
 * 那种设计下「没有记录」与「默认召回」无法区分，是一次显式建模错误。
 *
 * 同义词（原 `add_term` / `delete_term`）已下线：它是「表的另一个叫法」的独立存储，
 * 与 `objects.aliases` / `fields.aliases` 是完全相同的事，却各有一套表、UI 与读取逻辑。
 * 现在统一到治理资产的别名/关键词字段上，不再有第三个入口。
 */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const [sem, defs] = await Promise.all([
      db.select().from(objects).where(eq(objects.missing, 0)),
      loadRecallableDefinitions(),
    ]);
    return Response.json({
      tables: sem.map((o) => ({ id: o.id, objectId: o.id, name: o.name, enabled: o.enabled === 1 })),
      /**
       * 业务口径：独立资产，**不归属单张表**（归属由输入绑定反推）。
       * 这里只列可召回的口径（启用 + 非废弃），停用的不该出现在下游的候选里。
       */
      businessDefinitions: defs.map((d) => ({ id: d.id, name: d.name, key: d.key, status: d.status })),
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

      /**
       * 直接写 `objects.enabled`：**移出 = 置 0，纳入 = 置 1**，两边都是幂等的 update。
       *
       * 表本身、字段、业务口径绑定、关联关系一律保留——召回只是「参不参与问数」，
       * 与「表还在不在」无关。
       */
      const next = body.enabled === false ? 0 : 1;
      if (obj.enabled !== next) {
        await db.update(objects).set({ enabled: next }).where(eq(objects.id, obj.id));
        await logAudit({
          userId: user.id,
          actorName: user.name,
          action: next === 1 ? "semantic.add" : "semantic.remove",
          targetType: "table",
          targetId: obj.id,
          detail: obj.name,
        });
      }
      return Response.json({ ok: true, enabled: next === 1 });
    }

    return fail(400, "未知操作");
  });
}
