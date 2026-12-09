import { NextRequest } from "next/server";
import { can, requireUser } from "@/server/auth";
import { handle, fail } from "@/server/http";
import { loadFieldsOfTable } from "@/server/fields/store";
import { definitionsUsingField } from "@/server/govern/business-definitions";

/**
 * 字段 API（**只读**，只面向原生字段）
 *
 * 历史：这里曾是「派生字段（指标）」的整套 CRUD —— 新建带结构化公式的指标、
 * 按公式推导类型、循环依赖检测、公式预检（PUT）。那套模型已下线
 * （docs/business-definitions-design.md §5）：
 *
 *   - 业务口径不再是字段，而是独立的 `business_definitions`，见 `/api/business-definitions`；
 *   - 字段的别名 / 关键词 / 标签 / 启停仍由 `/api/field-assets` 维护；
 *   - `fields` 表现在只描述物理列（扫描产物），没有可在这里新建或删除的东西。
 *
 * 保留的只有「读」：表详情页要字段列表，业务口径编辑器要某张表的字段。
 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "metric:read") && !can(user, "ask:use") && !can(user, "catalog:read")) return fail(403, "没有权限");
    const url = new URL(req.url);
    const objectId = url.searchParams.get("objectId");
    const forInput = url.searchParams.get("forInput") === "1";

    if (!objectId) {
      return fail(
        400,
        "缺少 objectId：字段列表按表读取。全库字段选择请用 /api/business-definitions?mode=fieldPicker",
      );
    }

    const fs = await loadFieldsOfTable(objectId);

    /**
     * 反向引用：哪些**业务口径**把这些字段当作输入。
     *
     * 删字段 / 改列之前，治理人员要能看到影响面 —— 口径不会自动改绑，
     * 字段一没，这条口径就失效了（§4）。
     */
    const referring: { id: string; name: string }[] = [];
    const seen = new Set<string>();
    for (const f of fs) {
      for (const d of await definitionsUsingField(f.id)) {
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        referring.push({ id: d.id, name: d.name });
      }
    }

    if (forInput) {
      return Response.json({
        items: fs.filter((f) => f.enabled).map((f) => ({
          id: f.id,
          key: f.key,
          displayName: f.displayName || f.key,
          dataType: f.dataType,
          role: f.role,
          comment: f.comment,
        })),
      });
    }

    return Response.json({
      items: fs.map((f) => ({
        id: f.id,
        key: f.key,
        displayName: f.displayName || f.key,
        comment: f.comment,
        kind: f.kind,
        dataType: f.dataType,
        semanticType: f.semanticType,
        role: f.role,
        enabled: f.enabled,
        classification: f.classification,
        aliases: f.aliases,
        keywords: f.keywords,
        tags: f.tags,
        native: f.native ?? null,
      })),
      /** 本表的字段被哪些业务口径引用（删除 / 改列前的影响面） */
      referencingDefinitions: referring,
    });
  });
}

export async function POST() {
  return fail(405, "字段是扫描产物，不能在此新建。业务口径请用 /api/business-definitions");
}

export async function PATCH() {
  return fail(405, "字段的治理属性请用 /api/field-assets 修改");
}

export async function DELETE() {
  return fail(405, "字段是扫描产物，不能手工删除；源端删列后下一次扫描会自动清理，被口径引用的字段会被停用而非删除");
}
