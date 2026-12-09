/**
 * 字段服务：`fields` + `native_fields` 的统一读写。
 *
 * 历史（docs/field-entity-design.md → docs/business-definitions-design.md）：
 * 这里曾经同时服务「原生字段」和「派生字段（指标）」，后者带有一整套结构化公式、
 * 依赖展开、类型推导与 SQL 编译。那套模型已被取代：
 *
 *   - 业务语义（含条件、阈值、多步骤规则）表达不成一个公式字段；
 *   - 按名称把指标替换进 SQL 分不清指标引用、物理列名与 SQL 别名。
 *
 * 现在字段**只有原生字段**一种，业务语义是独立的 `business_definitions`
 * （见 `server/govern/business-definitions.ts`）。所有派生字段的读写、编译、
 * 自动展开都已移除；`fields.kind` 作为历史列保留，读取侧恒按原生处理。
 */
import { eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { fields, nativeFields } from "@/server/db/schema";
import type { FieldType } from "./formula";

/** 【历史枚举】现在只有 native；保留是为了兼容老库里的历史行 */
export type FieldKind = "native" | "derived";

export type Field = {
  id: string;
  objectId: string | null;
  key: string;
  kind: FieldKind;
  displayName: string;
  comment: string;
  position: number;
  dataType: FieldType;
  semanticType: string;
  role: "measure" | "dimension" | "none";
  enabled: boolean;
  classification: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  native?: { name: string; isPk: boolean; isNullable: boolean; stats: Record<string, unknown>; syncedComment: string };
};

/** 旧 role 取值 "metric" 统一改名为 "measure"（见 field-entity-design.md §4） */
export function normalizeRole(role: string): "measure" | "dimension" | "none" {
  if (role === "metric" || role === "measure") return "measure";
  if (role === "dimension") return "dimension";
  return "none";
}

function parse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 把一行 fields + 其 native_fields 拼成 Field 视图 */
export function toField(row: typeof fields.$inferSelect, nativeRow?: typeof nativeFields.$inferSelect): Field {
  const base: Field = {
    id: row.id,
    objectId: row.objectId,
    key: row.key,
    kind: row.kind === "derived" ? "derived" : "native",
    displayName: row.displayName,
    comment: row.comment,
    position: row.position,
    dataType: (row.dataType || "string") as FieldType,
    semanticType: row.semanticType,
    role: normalizeRole(row.role),
    enabled: row.enabled === 1,
    classification: row.classification,
    aliases: parse<string[]>(row.aliases, []),
    keywords: parse<string[]>(row.keywords, []),
    tags: parse<string[]>(row.tags, []),
  };
  if (nativeRow) {
    base.native = {
      name: nativeRow.name,
      isPk: nativeRow.isPk === 1,
      isNullable: nativeRow.isNullable === 1,
      stats: parse<Record<string, unknown>>(nativeRow.stats, {}),
      syncedComment: nativeRow.syncedComment,
    };
  }
  return base;
}

/** 读某张表的全部字段 */
export async function loadFieldsOfTable(objectId: string): Promise<Field[]> {
  const rows = await db.select().from(fields).where(eq(fields.objectId, objectId));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const nativeRows = await db.select().from(nativeFields).where(inArray(nativeFields.fieldId, ids));
  const nativeById = new Map(nativeRows.map((r) => [r.fieldId, r]));
  return rows
    .map((r) => toField(r, nativeById.get(r.id)))
    .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key));
}

/** 批量读多张表的字段（召回用） */
export async function loadFieldsOfTables(objectIds: string[]): Promise<Field[]> {
  if (objectIds.length === 0) return [];
  const rows = await db.select().from(fields).where(inArray(fields.objectId, objectIds));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const nativeRows = await db.select().from(nativeFields).where(inArray(nativeFields.fieldId, ids));
  const nativeById = new Map(nativeRows.map((r) => [r.fieldId, r]));
  return rows.map((r) => toField(r, nativeById.get(r.id)));
}

/** 通过 id 批量取字段 */
export async function loadFieldsByIds(ids: string[]): Promise<Map<string, Field>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select().from(fields).where(inArray(fields.id, ids));
  const nativeRows = await db.select().from(nativeFields).where(inArray(nativeFields.fieldId, ids));
  const nativeById = new Map(nativeRows.map((r) => [r.fieldId, r]));
  return new Map(rows.map((r) => [r.id, toField(r, nativeById.get(r.id))]));
}

/** 数据库类型 → 字段的确定性类型 */
export function normalizeDataType(raw: string): FieldType {
  const t = (raw || "").toLowerCase();
  if (/int|serial|bigint|smallint|tinyint|long|number\(\d+\)/.test(t) && !/decimal|numeric/.test(t)) return "integer";
  if (/decimal|numeric|double|float|real|money/.test(t)) return "decimal";
  if (/date|time/.test(t)) return "timestamp";
  if (/bool|bit\(1\)/.test(t)) return "boolean";
  if (/percent/.test(t)) return "percentage";
  return "string";
}

export { eq };

/**
 * 「每张表涉及多少条业务口径」。
 *
 * 口径不归属单张表，归属由**输入绑定的字段**反推；跨表口径会在它涉及的
 * 每一张表上各计一次 —— 这正是「这张表能支撑哪些口径」的含义。
 *
 * 只统计启用且未废弃的口径（与 `search_assets` 的召回口径一致）。
 * 数据来自 `business_definition_inputs`（见 `server/govern/business-definitions.ts`），
 * 不再需要遍历派生字段。
 */
export async function definitionsCountByObject(): Promise<Map<string, number>> {
  const { businessDefinitionInputs, businessDefinitions } = await import("@/server/db/schema");
  const rows = await db
    .select({ objectId: fields.objectId, definitionId: businessDefinitionInputs.definitionId })
    .from(businessDefinitionInputs)
    .innerJoin(fields, eq(fields.id, businessDefinitionInputs.fieldId))
    .innerJoin(businessDefinitions, eq(businessDefinitions.id, businessDefinitionInputs.definitionId))
    .where(eq(businessDefinitions.enabled, 1));

  const deprecated = await db
    .select({ id: businessDefinitions.id })
    .from(businessDefinitions)
    .where(eq(businessDefinitions.status, "deprecated"));
  const skip = new Set(deprecated.map((d) => d.id));

  const out = new Map<string, number>();
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r.objectId || skip.has(r.definitionId)) continue;
    const k = `${r.objectId}|${r.definitionId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.set(r.objectId, (out.get(r.objectId) ?? 0) + 1);
  }
  return out;
}
