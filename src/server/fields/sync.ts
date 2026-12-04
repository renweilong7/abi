/**
 * 扫描时把 `columns` 同步到统一字段实体（`fields` + `native_fields`）
 *
 * 为什么需要同步而不是替换：
 *   派生字段（指标）的输入引用的是 `fields.id`。扫描是幂等的、会反复执行，
 *   所以原生字段必须**稳定复用同一个 field id**，否则每次扫描后所有指标的输入都会失效。
 *
 * 约定：原生字段的 field id 由列 id 推导（`col_xxx` → `fld_xxx`），天然稳定。
 */
import { eq, and } from "drizzle-orm";
import { db } from "@/server/db";
import { fields, nativeFields, derivedFields, columns } from "@/server/db/schema";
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
 * 若该原生字段仍被某个派生字段引用，**保留字段**（标记停用而不是删除），
 * 否则指标的输入会悬空。用户需要到指标中心处理后再删。
 */
export async function deleteNativeFieldOfColumn(columnId: string): Promise<void> {
  const fieldId = fieldIdOfColumn(columnId);
  const [field] = await db.select().from(fields).where(eq(fields.id, fieldId));
  if (!field || field.kind !== "native") return;

  const referrers = await referencedBy(fieldId);
  if (referrers.length > 0) {
    await db.update(fields).set({ enabled: 0 }).where(eq(fields.id, fieldId));
    return;
  }
  await db.delete(nativeFields).where(eq(nativeFields.fieldId, fieldId));
  await db.delete(fields).where(eq(fields.id, fieldId));
}

/** 找出引用了某字段的派生字段 */
export async function referencedBy(fieldId: string): Promise<string[]> {
  const rows = await db.select().from(derivedFields);
  const out: string[] = [];
  for (const r of rows) {
    const inputs = JSON.parse(r.inputs || "[]") as { fieldId?: string }[];
    if (inputs.some((i) => i.fieldId === fieldId)) out.push(r.fieldId);
  }
  return out;
}

/** 把已有 columns 全量同步一次（启动或手动修复用） */
export async function syncAllNativeFields(): Promise<number> {
  const rows = await db.select().from(columns);
  let n = 0;
  for (const c of rows) {
    await upsertNativeField(c.objectId, c.id, {
      name: c.name,
      position: c.position,
      dataType: c.dataType,
      semanticType: c.semanticType,
      role: c.role,
      comment: c.comment,
      displayName: c.displayName,
      classification: c.classification,
      isPk: c.isPk,
      isNullable: c.isNullable,
    });
    n++;
  }
  return n;
}

export { and, eq };
