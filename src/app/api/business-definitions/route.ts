import { NextRequest } from "next/server";
import { z } from "zod";
import { can, requireUser, requirePermission } from "@/server/auth";
import { handle, fail } from "@/server/http";
import { logAudit } from "@/server/audit";
import {
  createDefinition,
  deleteDefinition,
  loadAllDefinitions,
  loadDefinition,
  loadFieldPicker,
  isExecutable,
  patchDefinition,
  updateDefinition,
  DefinitionValidationError,
  unavailableReason,
  type DefinitionDraft,
} from "@/server/govern/business-definitions";

/**
 * 业务口径 API（docs/business-definitions-design.md §6 阶段 B）
 *
 *   GET    /api/business-definitions                      列出全部口径（含停用 / 废弃 + 失效提示）
 *   GET    /api/business-definitions?mode=fieldPicker      字段选择器：数据源 → 表 → 字段（跨数据源）
 *   GET    /api/business-definitions?id=bd_xxx             单条口径
 *   POST   /api/business-definitions                       新建
 *   PATCH  /api/business-definitions                       局部更新（启停 / 认证 / 复核标记）
 *   PUT    /api/business-definitions                       整份更新
 *   DELETE /api/business-definitions?id=bd_xxx             删除
 *
 * 与旧的 `/api/fields`（派生字段）的关键区别：这里**没有任何公式字段**。
 * `definition` 是一段文本，服务端不解析、不编译、不生成 SQL。
 *
 * 权限沿用 `metric:read` / `metric:write`：它们是「维护治理口径」的既有权限位，
 * 口径是它在语义上的继任者。新建权限键只会让所有存量角色重新配置一遍。
 */

const inputSchema = z.object({
  alias: z.string().min(1, "输入变量名不能为空"),
  fieldId: z.string().min(1, "输入必须选择一个来源字段"),
});

const draftBody = z.object({
  key: z.string().min(1, "请填写稳定标识").max(64),
  name: z.string().min(1, "请填写口径名称"),
  definition: z.string().min(1, "请填写业务定义"),
  aliases: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
  status: z.enum(["draft", "certified", "deprecated"]).default("draft"),
  version: z.string().default(""),
  /** Unix 秒；0 = 未设置 */
  effectiveFrom: z.number().int().min(0).default(0),
  owner: z.string().default(""),
  inputs: z.array(inputSchema).default([]),
});

function toDraft(body: z.infer<typeof draftBody>): DefinitionDraft {
  return {
    key: body.key,
    name: body.name,
    definition: body.definition,
    aliases: body.aliases,
    keywords: body.keywords,
    tags: body.tags,
    enabled: body.enabled,
    status: body.status,
    version: body.version,
    effectiveFrom: body.effectiveFrom,
    owner: body.owner,
    inputs: body.inputs,
  };
}

/** 校验错误统一转成 400 + 逐条 issues，让 UI 能一次显示全部问题 */
function validationResponse(e: unknown) {
  if (e instanceof DefinitionValidationError) {
    return Response.json({ error: e.message, issues: e.issues }, { status: 400 });
  }
  throw e;
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "metric:read") && !can(user, "ask:use") && !can(user, "catalog:read")) return fail(403, "没有权限");
    const url = new URL(req.url);

    if (url.searchParams.get("mode") === "fieldPicker") {
      return Response.json({ items: await loadFieldPicker() });
    }

    const id = url.searchParams.get("id");
    if (id) {
      const one = await loadDefinition(id);
      if (!one) return fail(404, "业务口径不存在");
      return Response.json({
        item: one,
        available: isExecutable(one),
        unavailableReason: unavailableReason(one),
      });
    }

    const all = await loadAllDefinitions();
    return Response.json({
      items: all.map((d) => ({
        ...d,
        /** 能否作为可执行依据（启用 + 非废弃 + 全部绑定可解析） */
        available: isExecutable(d),
        unavailableReason: unavailableReason(d),
      })),
      canWrite: can(user, "metric:write"),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const body = draftBody.parse(await req.json());
    try {
      const id = await createDefinition(toDraft(body));
      await logAudit({
        userId: user.id,
        action: "business_definitions.create",
        targetType: "business_definition",
        targetId: id,
        detail: JSON.stringify({ key: body.key, name: body.name, inputs: body.inputs.length }),
      });
      return Response.json({ ok: true, id });
    } catch (e) {
      return validationResponse(e);
    }
  });
}

/** 局部更新：只改启停 / 认证状态 / 复核标记，不要求整份草稿 */
const patchBody = z.object({
  id: z.string().min(1),
  enabled: z.boolean().optional(),
  status: z.enum(["draft", "certified", "deprecated"]).optional(),
  reviewNeeded: z.boolean().optional(),
});

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const body = patchBody.parse(await req.json());
    const one = await loadDefinition(body.id);
    if (!one) return fail(404, "业务口径不存在");
    await patchDefinition(body.id, {
      enabled: body.enabled,
      status: body.status,
      reviewNeeded: body.reviewNeeded,
    });
    await logAudit({
      userId: user.id,
      action: "business_definitions.patch",
      targetType: "business_definition",
      targetId: body.id,
      detail: JSON.stringify({ enabled: body.enabled, status: body.status, reviewNeeded: body.reviewNeeded }),
    });
    return Response.json({ ok: true });
  });
}

export async function PUT(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const body = draftBody.extend({ id: z.string().min(1) }).parse(await req.json());
    try {
      await updateDefinition(body.id, toDraft(body));
      await logAudit({
        userId: user.id,
        action: "business_definitions.update",
        targetType: "business_definition",
        targetId: body.id,
        detail: JSON.stringify({ key: body.key, name: body.name, inputs: body.inputs.length }),
      });
      return Response.json({ ok: true });
    } catch (e) {
      return validationResponse(e);
    }
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    const one = await loadDefinition(id);
    if (!one) return fail(404, "业务口径不存在");
    await deleteDefinition(id);
    await logAudit({
      userId: user.id,
      action: "business_definitions.delete",
      targetType: "business_definition",
      targetId: id,
      detail: JSON.stringify({ key: one.key, name: one.name }),
    });
    return Response.json({ ok: true });
  });
}
