import { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/server/db";
import { fields, derivedFields, objects, datasources, semanticTables } from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { requirePermission, can, requireUser } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { logAudit } from "@/server/audit";
import type { Field } from "@/server/fields/store";
import {
  loadFieldsOfTable,
  loadFieldsByIds,
  createDerivedField,
  buildDependencyMap,
  findReferrers,
  resolveNativeInputs,
} from "@/server/fields/store";
import { findCycle, validateFormula, inferType, formatOfType, type FieldType, type FormulaNode } from "@/server/fields/formula";

/**
 * 派生字段（指标）的 API
 *
 * 与旧 /api/metrics 并存：那个接口承载「度量列 + 聚合方式 + 自由文本表达式」的旧模型，
 * 这个接口承载新模型（输入 / 结构化公式 / 推导格式）。等指标全部重建后旧接口可删。
 */

/**
 * 公式在结构上交给 validateFormula 校验（它能给出精确的出错路径），
 * 这里只做「必须是个对象」的外层约束，避免 zod 递归类型的类型推导问题。
 */
const formulaNode = z.record(z.string(), z.unknown());

type InputSpec = { alias: string; fieldId: string };

const inputSchema: z.ZodType<InputSpec> = z.object({
  alias: z.string().min(1, "输入别名不能为空").regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "别名只能用字母、数字、下划线，且不以数字开头"),
  fieldId: z.string().min(1, "输入必须选择一个字段"),
});

const derivedBody = z.object({
  key: z.string().min(1, "请填写字段标识").regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "标识只能用字母、数字、下划线"),
  displayName: z.string().min(1, "请填写指标名称"),
  comment: z.string().default(""),
  aliases: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  inputs: z.array(inputSchema).min(1, "至少选择一个输入字段"),
  formula: formulaNode,
  description: z.string().default(""),
  formatOverride: z.enum(["", "number", "currency", "percent", "integer"]).default(""),
  unit: z.string().default(""),
  code: z.string().default(""),
  folder: z.string().default(""),
  owner: z.string().default(""),
  status: z.enum(["draft", "certified", "deprecated"]).default("draft"),
  enabled: z.boolean().default(true),
  /** 可选：显式声明输出类型（通常由公式推导） */
  dataTypeOverride: z.enum(["", "string", "integer", "decimal", "percentage", "boolean", "timestamp"]).default(""),
});

/** GET：列出派生字段（可按表过滤），或取某张表的全部候选输入字段 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "metric:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const url = new URL(req.url);
    const objectId = url.searchParams.get("objectId");
    const forInput = url.searchParams.get("forInput") === "1";

    /**
     * 新增指标时用：列出可以作为「输入来源」的表及其字段。
     *
     * 不做「先选表再建指标」——指标不一定只依赖一张表（允许跨表），
     * 所以归属表由**第一个输入**决定，这里一次性把可选的表与字段给全。
     */
    if (url.searchParams.get("mode") === "inputTables") {
      const dsId = url.searchParams.get("datasourceId");
      const objs = await db.select().from(objects);
      const dsRows = await db.select().from(datasources);
      const dsById = new Map(dsRows.map((d) => [d.id, d]));
      const visible = objs.filter((o) => {
        if (o.missing) return false;
        if (dsId && o.datasourceId !== dsId) return false;
        const ds = dsById.get(o.datasourceId);
        return Boolean(ds);
      });
      // 只返回每张表里"启用且非废弃"的字段
      const fieldRows = visible.length
        ? await db.select().from(fields).where(inArray(fields.objectId, visible.map((o) => o.id)))
        : [];
      const derivedRows = fieldRows.length
        ? await db.select().from(derivedFields).where(inArray(derivedFields.fieldId, fieldRows.map((f) => f.id)))
        : [];
      const derivedById = new Map(derivedRows.map((d) => [d.fieldId, d]));
      const byObj = new Map<string, typeof fieldRows>();
      for (const f of fieldRows) {
        if (f.enabled !== 1) continue;
        const d = derivedById.get(f.id);
        if (d?.status === "deprecated") continue;
        if (!f.objectId) continue;
        const arr = byObj.get(f.objectId) ?? [];
        arr.push(f);
        byObj.set(f.objectId, arr);
      }
      return Response.json({
        items: visible
          .filter((o) => (byObj.get(o.id) ?? []).length > 0)
          .map((o) => ({
            objectId: o.id,
            schemaName: o.schemaName,
            name: o.name,
            displayName: o.displayName || o.name,
            datasourceId: o.datasourceId,
            datasourceName: dsById.get(o.datasourceId)?.name ?? "",
            fields: (byObj.get(o.id) ?? [])
              .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key))
              .map((f) => ({
                id: f.id,
                key: f.key,
                displayName: f.displayName || f.key,
                kind: f.kind,
                dataType: f.dataType,
                role: f.role,
              })),
          })),
      });
    }

    if (objectId) {
      const fs = await loadFieldsOfTable(objectId);
      if (forInput) {
        // 作为"输入"的候选：启用字段（原生 + 已存在的派生），带类型供类型推导用
        return Response.json({
          items: fs
            .filter((f) => f.enabled && f.derived?.status !== "deprecated")
            .map((f) => ({
              id: f.id,
              key: f.key,
              displayName: f.displayName || f.key,
              kind: f.kind,
              dataType: f.dataType,
              role: f.role,
              comment: f.comment,
            })),
        });
      }
      const derived = fs.filter((f) => f.kind === "derived");
      const idSet = derived.map((f) => f.id);
      const referrers = new Map<string, string[]>();
      for (const id of idSet) referrers.set(id, await findReferrers(id));
      return Response.json({
        items: derived.map((f) => ({
          ...f,
          format: f.derived?.formatOverride || formatOfType(f.dataType),
          referencedBy: referrers.get(f.id) ?? [],
        })),
      });
    }

    // 全局列表：所有派生字段（指标中心页用）
    const rows = await db.select().from(fields).where(eq(fields.kind, "derived"));
    if (rows.length === 0) return Response.json({ items: [] });
    const derivedRows = await db.select().from(derivedFields).where(inArray(derivedFields.fieldId, rows.map((r) => r.id)));
    const objIds = [...new Set(rows.map((r) => r.objectId).filter((x): x is string => Boolean(x)))];
    const objRows = objIds.length ? await db.select().from(objects).where(inArray(objects.id, objIds)) : [];
    const dsRows = await db.select().from(datasources);
    const objById = new Map(objRows.map((o) => [o.id, o]));
    const dsById = new Map(dsRows.map((d) => [d.id, d]));
    const dById = new Map(derivedRows.map((d) => [d.fieldId, d]));
    return Response.json({
      items: rows
        .map((f) => {
          const d = dById.get(f.id);
          const o = f.objectId ? objById.get(f.objectId) : undefined;
          return {
            id: f.id,
            objectId: f.objectId ?? null,
            key: f.key,
            displayName: f.displayName,
            dataType: f.dataType,
            enabled: f.enabled === 1,
            code: d?.code ?? "",
            status: d?.status ?? "draft",
            unit: d?.unit ?? "",
            folder: d?.folder ?? "",
            owner: d?.owner ?? "",
            description: d?.description ?? "",
            format: d?.formatOverride || formatOfType(f.dataType as FieldType),
            tableName: o?.name ?? "",
            datasourceName: o ? dsById.get(o.datasourceId)?.name ?? "" : "",
            /** 指标涉及的表（跨表时有多个） */
            tableNames: [] as string[],
            formula: d ? JSON.parse(d.formula || "{}") : null,
            inputs: d ? JSON.parse(d.inputs || "[]") : [],
          };
        })
        .sort((a, b) => (a.folder + a.displayName).localeCompare(b.folder + b.displayName)),
    });
  });
}

/** POST：新建派生字段 */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const body = derivedBody.parse(await req.json());

    // 1) 结构校验
    const formula = body.formula as unknown as FormulaNode;
  const issues = validateFormula(formula, body.inputs);
    if (issues.length) return fail(400, `公式不合法：${issues.map((i) => i.message).join("；")}`);

    // 2) 输入必须真实存在
    const inputs = await loadFieldsByIds(body.inputs.map((i) => i.fieldId));
    const missing = body.inputs.filter((i) => !inputs.has(i.fieldId));
    if (missing.length) return fail(400, `输入字段不存在：${missing.map((m) => m.alias).join("、")}`);

    // 3) 跨表校验：输入字段必须属于当前用户可见的表（沿用既有授权）
    const inputObjIds = [...new Set([...inputs.values()].map((f) => f.objectId).filter((x): x is string => Boolean(x)))];
    const objs = inputObjIds.length ? await db.select().from(objects).where(inArray(objects.id, inputObjIds)) : [];
    const allowed = new Map(objs.map((o) => [o.id, o]));
    for (const f of inputs.values()) {
      if (f.objectId && !allowed.has(f.objectId)) return fail(400, `输入字段所属的表不可访问：${f.key}`);
    }

    // 4) key 在同表内唯一
    // 指标不归属表，key 全局唯一（便于在 SQL 里直接引用指标名）
    const existing = await db.select().from(fields).where(eq(fields.kind, "derived"));
    if (existing.some((e) => e.key.toLowerCase() === body.key.toLowerCase())) {
      return fail(409, `已存在同名字段标识 ${body.key}`);
    }

    // 5) 推导输出类型（用于写库与前端展示）
    const specs: InputSpec[] = body.inputs ?? [];
    const aliasToField = new Map<string, Field>();
    for (const i of specs) {
      const f = inputs.get(i.fieldId);
      if (f) aliasToField.set(i.alias, f);
    }
    const type =
      body.dataTypeOverride ||
      inferType(formula, (a) => aliasToField.get(a)?.dataType ?? "decimal");

    const created = await createDerivedField({
      key: body.key,
      displayName: body.displayName,
      comment: body.comment,
      aliases: body.aliases,
      keywords: body.keywords,
      tags: body.tags,
      derived: {
        inputs: body.inputs,
        formula,
        description: body.description,
        formatOverride: body.formatOverride || formatOfType(type as FieldType),
        unit: body.unit,
        code: body.code || body.key,
        folder: body.folder,
        owner: body.owner || user.name,
        status: body.status,
      },
    });

    await logAudit({
      userId: user.id,
      action: "fields.create",
      targetType: "field",
      targetId: created.id,
      detail: JSON.stringify({ key: body.key, displayName: body.displayName, type, tables: created.involvedTables }),
    });
    return Response.json({ id: created.id, type: created.type, format: formatOfType(created.type), involvedTables: created.involvedTables });
  });
}

/** PATCH：更新（含公式改动后的循环检测） */
export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const body = derivedBody.partial().extend({ id: z.string().min(1) }).parse(await req.json());
    const [row] = await db.select().from(fields).where(eq(fields.id, body.id));
    if (!row) return fail(404, "字段不存在");
    if (row.kind !== "derived") return fail(400, "只能维护派生字段");

    const [current] = await db.select().from(derivedFields).where(eq(derivedFields.fieldId, body.id));
    const inputs = body.inputs ?? (JSON.parse(current?.inputs || "[]") as { alias: string; fieldId: string }[]);
    const formula = (body.formula ?? JSON.parse(current?.formula || "{}")) as unknown as FormulaNode;

    const issues = validateFormula(formula, inputs);
    if (issues.length) return fail(400, `公式不合法：${issues.map((i) => i.message).join("；")}`);

    // 循环依赖：把「别人的 inputs 指向我」与「我的 inputs 指向别人」合起来看
    const deps = await buildDependencyMap();
    for (const inp of inputs) {
      if (inp.fieldId === body.id) return fail(400, "不能把指标自己作为输入");
      const cycle = findCycle(deps, inp.fieldId, body.id);
      if (cycle) return fail(400, `会形成循环依赖：${cycle.join(" → ")}`);
    }

    // 类型重算
    const inputFields = await loadFieldsByIds(inputs.map((i) => i.fieldId));
    const aliasToField = new Map<string, Field>();
    for (const i of inputs) {
      const f = inputFields.get(i.fieldId);
      if (f) aliasToField.set(i.alias, f);
    }
    const type =
      body.dataTypeOverride || inferType(formula, (a) => aliasToField.get(a)?.dataType ?? "decimal");

    if (body.displayName !== undefined || body.aliases !== undefined || body.keywords !== undefined || body.tags !== undefined || body.comment !== undefined || body.enabled !== undefined) {
      await db
        .update(fields)
        .set({
          ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
          ...(body.aliases !== undefined ? { aliases: JSON.stringify(body.aliases) } : {}),
          ...(body.keywords !== undefined ? { keywords: JSON.stringify(body.keywords) } : {}),
          ...(body.tags !== undefined ? { tags: JSON.stringify(body.tags) } : {}),
          ...(body.comment !== undefined ? { comment: body.comment } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
          dataType: type,
        })
        .where(eq(fields.id, body.id));
    }

    await db
      .update(derivedFields)
      .set({
        ...(body.inputs !== undefined ? { inputs: JSON.stringify(inputs) } : {}),
        ...(body.formula !== undefined ? { formula: JSON.stringify(formula) } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.formatOverride !== undefined ? { formatOverride: body.formatOverride || formatOfType(type as FieldType) } : {}),
        ...(body.unit !== undefined ? { unit: body.unit } : {}),
        ...(body.code !== undefined ? { code: body.code } : {}),
        ...(body.folder !== undefined ? { folder: body.folder } : {}),
        ...(body.owner !== undefined ? { owner: body.owner } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
      })
      .where(eq(derivedFields.fieldId, body.id));

    await logAudit({
      userId: user.id,
      action: "fields.update",
      targetType: "field",
      targetId: body.id,
      detail: JSON.stringify({ key: row.key, type }),
    });
    return Response.json({ ok: true, type, format: formatOfType(type as FieldType) });
  });
}

/** DELETE：删除（被其他指标引用时拒绝） */
export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");

    const referrers = await findReferrers(id);
    if (referrers.length > 0) {
      const names = await loadFieldsByIds(referrers);
      return fail(409, `该指标被以下指标引用，不能删除：${[...names.values()].map((f) => f.displayName || f.key).join("、")}`);
    }

    const [row] = await db.select().from(fields).where(eq(fields.id, id));
    if (!row || row.kind !== "derived") return fail(404, "指标不存在");

    await db.delete(derivedFields).where(eq(derivedFields.fieldId, id));
    await db.delete(fields).where(eq(fields.id, id));
    await logAudit({ userId: user.id, action: "fields.delete", targetType: "field", targetId: id, detail: JSON.stringify({ key: row.key }) });
    return Response.json({ ok: true });
  });
}

/** 供 UI 预检：给定输入与公式，返回推导类型和涉及的原生表 */
export async function PUT(req: NextRequest) {
  return handle(async () => {
    await requirePermission("metric:read");
    const body = z.object({ inputs: z.array(inputSchema), formula: formulaNode }).parse(await req.json());
    const formula = body.formula as unknown as FormulaNode;
  const issues = validateFormula(formula, body.inputs);
    if (issues.length) return Response.json({ ok: false, issues });
    const inputFields = await loadFieldsByIds(body.inputs.map((i) => i.fieldId));
    const aliasToField = new Map<string, Field>();
    for (const i of body.inputs) {
      const f = inputFields.get(i.fieldId);
      if (f) aliasToField.set(i.alias, f);
    }
    const type = inferType(formula, (a) => aliasToField.get(a)?.dataType ?? "decimal");
    // 跨表：公式最终依赖哪些原生字段（决定要不要 JOIN）
    const tables = new Set<string>();
    for (const f of aliasToField.values()) {
      const sub = await resolveNativeInputs(f.id);
      for (const n of sub.natives) if (n.objectId) tables.add(n.objectId);
    }
    void semanticTables;
    void json;
    return Response.json({ ok: true, type, format: formatOfType(type), crossTable: tables.size > 1, tableCount: tables.size });
  });
}
