/**
 * 扫描时写入统一字段实体（`fields` + `native_fields`）
 *
 * 为什么需要稳定的 id 而不是每次重建：
 *   派生字段（指标）的输入引用的是 `fields.id`。扫描是幂等的、会反复执行，
 *   所以原生字段必须**稳定复用同一个 field id**，否则每次扫描后所有指标的输入都会失效。
 *
 * 约定：原生字段的 field id 由列 id 推导（`xxx` → `fld_xxx`），天然稳定。
 * 列 id 是扫描期生成的裸 UUID，本函数是它的唯一生产者与持有者。
 */
import { eq, and } from "drizzle-orm";
import { db } from "@/server/db";
import { businessDefinitionInputs, fields, nativeFields } from "@/server/db/schema";
import { normalizeRole, normalizeDataType } from "./store";

export type ColumnValues = {
  name: string;
  position: number;
  dataType: string;
  semanticType: string;
  role: string;
  comment: string;
  displayName: string;
  classification: string;
  isPk: number;
  isNullable: number;
};

/** 列 id → 字段 id（稳定映射，扫描反复执行也不会变） */
export function fieldIdOfColumn(columnId: string): string {
  return `fld_${columnId.replace(/^col_/, "")}`;
}

/**
 * 新增或更新一个原生字段。
 *
 * 人工维护的属性（中文名 / 别名 / 关键词 / 标签）**不被扫描覆盖**：
 * 扫描只负责物理事实（列名、类型、位置、约束、注释）。
 */
export async function upsertNativeField(objectId: string, columnId: string, values: ColumnValues): Promise<string> {
  const fieldId = fieldIdOfColumn(columnId);
  const [existing] = await db.select().from(fields).where(eq(fields.id, fieldId));
  if (existing) {
    /**
     * 已存在的字段：只刷新**物理事实**，人工维护的治理属性
     * （中文名 / 注释 / 敏感级 / 别名 / 关键词 / 标签）一律不动。
     *
     * 别名 / 关键词 / 标签完全不在本函数的写入范围内：它们只能由治理 UI 写，
     * 扫描无权覆盖。此前这里曾从 `columns` 回填这三项，那是在迁移过渡期为了让
     * 两套存储对齐；`columns` 已删除后不再需要，也不应再引入第二个写入源。
     */
    await db
      .update(fields)
      .set({
        key: values.name,
        position: values.position,
        dataType: normalizeDataType(values.dataType),
        semanticType: values.semanticType,
        role: normalizeRole(values.role),
        // 人工编辑过的注释/中文名/敏感级优先保留
        comment: existing.comment || values.comment,
        displayName: existing.displayName || values.displayName,
        classification: existing.classification !== "none" ? existing.classification : values.classification,
      })
      .where(eq(fields.id, fieldId));
  } else {
    await db.insert(fields).values({
      id: fieldId,
      objectId,
      key: values.name,
      kind: "native",
      displayName: values.displayName,
      comment: values.comment,
      position: values.position,
      dataType: normalizeDataType(values.dataType),
      semanticType: values.semanticType,
      role: normalizeRole(values.role),
      enabled: 1,
      classification: values.classification,
      aliases: "[]",
      keywords: "[]",
      tags: "[]",
    });
  }

  const [nf] = await db.select().from(nativeFields).where(eq(nativeFields.fieldId, fieldId));
  if (nf) {
    await db
      .update(nativeFields)
      .set({ name: values.name, isPk: values.isPk, isNullable: values.isNullable })
      .where(eq(nativeFields.fieldId, fieldId));
  } else {
    await db.insert(nativeFields).values({
      fieldId,
      name: values.name,
      isPk: values.isPk,
      isNullable: values.isNullable,
      stats: "{}",
      syncedComment: "",
    });
  }
  return fieldId;
}

/**
 * 源端删列时清理字段。
 *
 * 若该原生字段仍被某条**业务口径**的输入绑定引用，**保留字段**（标记停用而不是删除），
 * 否则口径的绑定会悬空。口径不会被自动改绑（docs/business-definitions-design.md §4），
 * 因此这里宁可留一个停用字段，让人在治理页重新选字段。
 */
export async function deleteNativeFieldOfColumn(columnId: string): Promise<void> {
  const fieldId = fieldIdOfColumn(columnId);
  const [field] = await db.select().from(fields).where(eq(fields.id, fieldId));
  if (!field || field.kind !== "native") return;

  if (await isReferencedByDefinition(fieldId)) {
    await db.update(fields).set({ enabled: 0 }).where(eq(fields.id, fieldId));
    return;
  }
  await db.delete(nativeFields).where(eq(nativeFields.fieldId, fieldId));
  await db.delete(fields).where(eq(fields.id, fieldId));
}

/** 该字段是否被任何业务口径的输入绑定引用 */
export async function isReferencedByDefinition(fieldId: string): Promise<boolean> {
  const rows = await db
    .select({ id: businessDefinitionInputs.id })
    .from(businessDefinitionInputs)
    .where(eq(businessDefinitionInputs.fieldId, fieldId))
    .limit(1);
  return rows.length > 0;
}

export { and, eq };
