/**
 * 字段读取的唯一入口（`columns` → `fields` 迁移的收口层）
 *
 * 为什么需要这一层：
 *
 * `columns` 是第一代表（物理列目录 + 字段治理属性），`fields` 是第二代表
 * （docs/field-entity-design.md，把指标建模成「派生字段」，让它和原生字段同构地进入召回）。
 * 该设计文档 §3 明确写着「`columns` 表 → 拆成 `fields` + `native_fields`」，
 * §6 也排了 P1 建模型 → P5 删除 `columns` 的完整阶段。
 *
 * 但迁移停在 P2：读取侧一半读 `columns`、一半读 `fields`，写入侧两边各写各的。
 * 后果不是理论风险——`role` 一度出现 713 列 `columns='metric'` 而 `fields='measure'` 的分叉，
 * 同一字段在两个工具里被判读成不同东西（和已删除的 `objects.domain` 是同一种病）。
 *
 * 本模块把「读一列」收敛到**一个**出口：统一从 `fields`（权威源）读，投影成历史上
 * `columns` 的形状，让读取方不必一次改完就能切到唯一权威。
 * 最终形态由 db/migrate.ts 的 `dropColumnsTable()` 完成：删除 `columns` 表。
 *
 * **写入约定**：治理属性（中文名 / 注释 / 别名 / 关键词 / 标签 / 敏感级 / 角色）一律写 `fields`；
 * `columns` 只作为扫描产物的物理列目录，不再承载治理信息。
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { fields, nativeFields } from "@/server/db/schema";

/**
 * 一列（原生字段）的视图。
 *
 * 字段名沿用 `columns` 的列名，是为了让现有读取方**零改动**切换——
 * 迁移期不要求调用方同时改字段名与数据源两件事。
 */
export type ColumnView = {
  id: string;
  objectId: string;
  name: string;
  position: number;
  dataType: string;
  semanticType: string;
  role: string;
  enabled: number;
  comment: string;
  displayName: string;
  classification: string;
  /** 物理约束，来自 native_fields */
  isPk: number;
  isNullable: number;
  stats: string;
  /** JSON 字符串，与 columns 的存储形态一致 */
  aliases: string;
  keywords: string;
  tags: string;
};

/**
 * 读若干张表的原生字段（权威源：`fields` + `native_fields`）。
 *
 * 返回的 `id` 是**列 id**（`col_xxx`）而不是字段 id（`fld_xxx`）：
 * 现有代码、权限规则、`columnRules`、`semantic_terms.targetRef` 全都以列 id 为准，
 * 保持这个外部契约不变，才能让本层成为透明替换。
 */
export async function loadColumnsOfObjects(objectIds: string[]): Promise<ColumnView[]> {
  if (objectIds.length === 0) return [];
  const rows = await db
    .select({ f: fields, n: nativeFields })
    .from(fields)
    .innerJoin(nativeFields, eq(nativeFields.fieldId, fields.id))
    .where(and(inArray(fields.objectId, objectIds), eq(fields.kind, "native")));

  return rows
    .map(({ f, n }) => toColumnView(f, n))
    .sort((a, b) => a.objectId.localeCompare(b.objectId) || a.position - b.position);
}

/** 读全部原生字段（标签使用统计、全局计数等确实需要全量的场景） */
export async function loadAllColumns(): Promise<ColumnView[]> {
  const rows = await db
    .select({ f: fields, n: nativeFields })
    .from(fields)
    .innerJoin(nativeFields, eq(nativeFields.fieldId, fields.id))
    .where(eq(fields.kind, "native"));
  return rows
    .map(({ f, n }) => toColumnView(f, n))
    .sort((a, b) => a.objectId.localeCompare(b.objectId) || a.position - b.position);
}

/** 字段 id → 列 id（`fld_xxx` → `xxx`），与 sync.ts 的 `fieldIdOfColumn` 互为逆运算。
 *
 * 注意列 id **没有** `col_` 前缀：历史数据里 `columns.id` 就是裸 UUID
 * （如 `1af092c65651cab2cd`），`fields.id` 只比它多一个 `fld_` 前缀。
 * 早期 fixture 里出现过 `col_xxx` 的写法，但真实库不是这样——不要按前缀拼。
 */
export function columnIdOfField(fieldId: string): string {
  return fieldId.replace(/^fld_/, "");
}

type FieldRow = typeof fields.$inferSelect;
type NativeRow = typeof nativeFields.$inferSelect;

function toColumnView(f: FieldRow, n: NativeRow | null | undefined): ColumnView {
  return {
    id: columnIdOfField(f.id),
    objectId: f.objectId ?? "",
    name: n?.name ?? f.key,
    position: f.position,
    dataType: f.dataType,
    semanticType: f.semanticType,
    role: f.role,
    enabled: f.enabled,
    comment: f.comment,
    displayName: f.displayName,
    classification: f.classification,
    isPk: n?.isPk ?? 0,
    isNullable: n?.isNullable ?? 1,
    stats: n?.stats ?? "{}",
    aliases: f.aliases,
    keywords: f.keywords,
    tags: f.tags,
  };
}
