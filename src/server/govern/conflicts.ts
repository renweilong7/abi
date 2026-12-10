/**
 * 依赖冲突扫描：停用一张表 / 一列之前，先看它被谁引用着
 *
 * 设计文档：docs/ai-governance-design.md §6.2 第 3 步（决策 2「标黄预警 + 默认跳过」）
 *
 * 为什么需要它：`fields.enabled = 0` 不是「删除」。它会让这一列从所有检索与执行路径上消失
 * （`tools/access-scope.ts` 只给启用列构建可见范围），但**引用它的治理配置依然指向它**：
 *
 *   - 它是这张表的 `timeDimension`    → 问「本月」时时间截断字段不存在了
 *   - 它是 `grain` 粒度键之一         → 「一行代表什么」的声明引用了不存在的列
 *   - 它在 `defaultFilter` 条件树里   → 强制筛选条件引用不存在的列，SQL 直接报错
 *   - 它有 `business_definition_inputs` 绑定 → 业务口径的输入悬空，口径变成不可用
 *   - 它在 `semantic_relations` 的关联列 / 展示列里 → JOIN 路径或维度退化断裂
 *
 * 这些引用**不会**因为停用而自动清理（也不应该自动清理：悄悄删掉别人的口径绑定比停用更糟）。
 * 所以正确的做法是：扫出来、标黄、默认不勾选，由操作者显式决定。
 *
 * 口径刻意**保守**：宁可多报一条「可能受影响」，也不要漏报一条「确定会坏」。
 * 多报的代价是操作者多看一眼，漏报的代价是线上问数直接出错。
 */
import { db } from "@/server/db";
import {
  businessDefinitionInputs,
  businessDefinitions,
  fields,
  objects,
  semanticRelations,
} from "@/server/db/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import { parseJson } from "@/lib/utils";
import { fieldIdOfColumn } from "@/server/fields/sync";
import { parseGrainKeys } from "./grain";

export type ConflictRule =
  | "timeDimension"
  | "grain"
  | "defaultFilter"
  | "businessDefinition"
  | "semanticRelation";

/** 一条冲突：命中了哪些规则 + 给审批人看的解释 */
export type Conflict = { rules: ConflictRule[]; reasons: string[] };

/** 扫描结果：列 id / 表 id → 冲突 */
export type ConflictScan = {
  columns: Map<string, Conflict>;
  tables: Map<string, Conflict>;
};

export const CONFLICT_RULE_TEXT: Record<ConflictRule, string> = {
  timeDimension: "时间维度",
  grain: "业务粒度键",
  defaultFilter: "表级默认筛选",
  businessDefinition: "业务口径输入",
  semanticRelation: "关联关系",
};

const MAX_REASONS = 4;

/**
 * 扫描一批列在「停用」时会碰到的引用。
 *
 * 入参是**列 id**（外部契约，不带 `fld_` 前缀），内部换算成字段 id 去查绑定与关联。
 */
export async function scanColumnConflicts(columnIds: string[]): Promise<Map<string, Conflict>> {
  const out = new Map<string, Conflict>();
  const ids = [...new Set(columnIds.filter(Boolean))];
  if (ids.length === 0) return out;

  /** 列 id → 字段行 → 所在表 + 列名（一次取回，避免 N+1） */
  const fieldRows = await db
    .select({ id: fields.id, objectId: fields.objectId, key: fields.key })
    .from(fields)
    .where(
      inArray(
        fields.id,
        ids.map((c) => fieldIdOfColumn(c)),
      ),
    );
  const byColumnId = new Map(fieldRows.map((f) => [f.id.replace(/^fld_/, ""), f]));
  const tableIds = [...new Set(fieldRows.map((f) => f.objectId ?? "").filter(Boolean))];

  const tableRows =
    tableIds.length > 0
      ? await db
          .select({
            id: objects.id,
            schemaName: objects.schemaName,
            name: objects.name,
            timeDimension: objects.timeDimension,
            grain: objects.grain,
            defaultFilter: objects.defaultFilter,
          })
          .from(objects)
          .where(inArray(objects.id, tableIds))
      : [];
  const tableById = new Map(tableRows.map((t) => [t.id, t]));

  /** 4. 业务口径输入绑定：fieldId 命中即「这条口径依赖这一列」 */
  const defRows =
    fieldRows.length > 0
      ? await db
          .select({
            fieldId: businessDefinitionInputs.fieldId,
            definitionName: businessDefinitions.name,
            definitionStatus: businessDefinitions.status,
          })
          .from(businessDefinitionInputs)
          .innerJoin(businessDefinitions, eq(businessDefinitions.id, businessDefinitionInputs.definitionId))
          .where(
            and(
              inArray(
                businessDefinitionInputs.fieldId,
                fieldRows.map((f) => f.id),
              ),
              // 已停用的口径不再作为可执行依据，不该拦住字段停用
              eq(businessDefinitions.enabled, 1),
            ),
          )
      : [];
  const defsByField = new Map<string, string[]>();
  for (const d of defRows) {
    if (d.definitionStatus === "deprecated") continue;
    defsByField.set(d.fieldId, [...(defsByField.get(d.fieldId) ?? []), d.definitionName]);
  }

  /** 5. 关联关系：列名出现在本端的关联列，或出现在 lookup 的展示列里 */
  const relRows =
    tableIds.length > 0
      ? await db
          .select()
          .from(semanticRelations)
          .where(
            and(
              eq(semanticRelations.enabled, 1),
              or(inArray(semanticRelations.leftTableId, tableIds), inArray(semanticRelations.rightTableId, tableIds)),
            ),
          )
      : [];
  const relTableIds = [...new Set(relRows.flatMap((r) => [r.leftTableId, r.rightTableId]))];
  const relTableRows =
    relTableIds.length > 0
      ? await db
          .select({ id: objects.id, schemaName: objects.schemaName, name: objects.name })
          .from(objects)
          .where(inArray(objects.id, relTableIds))
      : [];
  const relTableName = new Map(relTableRows.map((t) => [t.id, `${t.schemaName}.${t.name}`]));

  for (const colId of ids) {
    const field = byColumnId.get(colId);
    if (!field || !field.objectId) continue;
    const table = tableById.get(field.objectId);
    if (!table) continue;
    const columnName = field.key;
    const rules: ConflictRule[] = [];
    const reasons: string[] = [];

    // 1. 时间维度
    if (table.timeDimension && table.timeDimension === columnName) {
      rules.push("timeDimension");
      reasons.push(
        `被 ${table.schemaName}.${table.name} 设为时间维度（timeDimension），停用后「本月 / 近7天」类问题会失去时间截断字段`,
      );
    }

    // 2. 业务粒度键
    const grainKeys = parseGrainKeys(table.grain);
    if (grainKeys.includes(columnName)) {
      rules.push("grain");
      reasons.push(`是 ${table.schemaName}.${table.name} 的业务粒度键之一（${grainKeys.join(" + ")}）`);
    }

    // 3. 表级默认筛选
    if (treeReferencesColumn(table.defaultFilter, columnName)) {
      rules.push("defaultFilter");
      reasons.push(
        `被 ${table.schemaName}.${table.name} 的表级默认筛选引用，停用后强制筛选条件会引用不存在的列，查询将报错`,
      );
    }

    // 4. 业务口径输入
    const defNames = [...new Set(defsByField.get(field.id) ?? [])];
    if (defNames.length > 0) {
      rules.push("businessDefinition");
      reasons.push(
        `是业务口径「${defNames.slice(0, 3).join("、")}${defNames.length > 3 ? " 等" : ""}」的输入字段，停用后该口径将不可执行`,
      );
    }

    // 5. 关联关系
    let relHit = false;
    for (const r of relRows) {
      const isLeft = r.leftTableId === field.objectId;
      const otherName = relTableName.get(isLeft ? r.rightTableId : r.leftTableId) ?? "另一张表";
      if (parseJson<string[]>(isLeft ? r.leftColumn : r.rightColumn, []).includes(columnName)) {
        relHit = true;
        reasons.push(`是到 ${otherName} 的关联键，停用后这条 JOIN 路径断裂`);
      } else if (r.role === "lookup" && !isLeft && parseJson<string[]>(r.displayColumns, []).includes(columnName)) {
        relHit = true;
        reasons.push(`是到 ${otherName} 的维度退化展示列，停用后自动带出的列会消失`);
      }
      if (reasons.length > MAX_REASONS) break;
    }
    if (relHit) rules.push("semanticRelation");

    if (rules.length > 0) out.set(colId, { rules, reasons: reasons.slice(0, MAX_REASONS) });
  }
  return out;
}

/**
 * 扫描一批表在「移出问数召回（`objects.enabled = 0`）」时会碰到的引用。
 *
 * 与字段停用的区别：表被移出召回后，它在 `search_assets` / `browse_catalog` /
 * `execute_sql` 里都不可见（`loadVisibleScope` 直接过滤掉），但业务口径仍绑定着它的字段、
 * 关联关系仍以它为端点 —— 这些引用同样不会自动清理。
 */
export async function scanTableConflicts(objectIds: string[]): Promise<Map<string, Conflict>> {
  const out = new Map<string, Conflict>();
  const ids = [...new Set(objectIds.filter(Boolean))];
  if (ids.length === 0) return out;

  const tableRows = await db
    .select({ id: objects.id, schemaName: objects.schemaName, name: objects.name })
    .from(objects)
    .where(inArray(objects.id, ids));
  const nameOf = new Map(tableRows.map((t) => [t.id, `${t.schemaName}.${t.name}`]));

  /** 业务口径：经由输入绑定反推「这条口径用了本表的字段」 */
  const fieldRows = await db
    .select({ id: fields.id, objectId: fields.objectId })
    .from(fields)
    .where(inArray(fields.objectId, ids));
  const objectOfField = new Map(fieldRows.map((f) => [f.id, f.objectId ?? ""]));
  const defRows =
    fieldRows.length > 0
      ? await db
          .select({
            fieldId: businessDefinitionInputs.fieldId,
            definitionName: businessDefinitions.name,
            definitionStatus: businessDefinitions.status,
          })
          .from(businessDefinitionInputs)
          .innerJoin(businessDefinitions, eq(businessDefinitions.id, businessDefinitionInputs.definitionId))
          .where(
            and(
              inArray(
                businessDefinitionInputs.fieldId,
                fieldRows.map((f) => f.id),
              ),
              eq(businessDefinitions.enabled, 1),
            ),
          )
      : [];
  const defsByObject = new Map<string, string[]>();
  for (const d of defRows) {
    if (d.definitionStatus === "deprecated") continue;
    const objectId = objectOfField.get(d.fieldId) ?? "";
    if (!objectId) continue;
    defsByObject.set(objectId, [...(defsByObject.get(objectId) ?? []), d.definitionName]);
  }

  /** 关联关系：任一端是本表 */
  const relRows = await db
    .select()
    .from(semanticRelations)
    .where(
      and(
        eq(semanticRelations.enabled, 1),
        or(inArray(semanticRelations.leftTableId, ids), inArray(semanticRelations.rightTableId, ids)),
      ),
    );

  for (const objectId of ids) {
    const rules: ConflictRule[] = [];
    const reasons: string[] = [];

    const defNames = [...new Set(defsByObject.get(objectId) ?? [])];
    if (defNames.length > 0) {
      rules.push("businessDefinition");
      reasons.push(
        `本表是业务口径「${defNames.slice(0, 3).join("、")}${defNames.length > 3 ? " 等" : ""}」的输入来源，移出召回后该口径的输入在问数里不可见`,
      );
    }

    const rels = relRows.filter((r) => r.leftTableId === objectId || r.rightTableId === objectId);
    if (rels.length > 0) {
      rules.push("semanticRelation");
      const others = [
        ...new Set(rels.map((r) => nameOf.get(r.leftTableId === objectId ? r.rightTableId : r.leftTableId) ?? "其它表")),
      ];
      reasons.push(
        `本表与 ${others.slice(0, 3).join("、")}${others.length > 3 ? " 等" : ""} 存在 ${rels.length} 条启用中的关联关系`,
      );
    }

    if (rules.length > 0) out.set(objectId, { rules, reasons });
  }
  return out;
}

/**
 * 与 `scanColumnConflicts` 同一套规则，但输出给**模型**读的细粒度说明。
 *
 * 提案卡片只需要「命中了哪些规则 + 一句解释」；模型在生成提案前需要知道
 * 「这一列被哪张表的什么配置引用」，才能主动在提案摘要里交代清楚，
 * 而不是等用户在卡片上看到标黄才第一次知道。
 *
 * 键是 `fieldId`（模型拿到的是 columnId，但调用方已经按 `fld_` 前缀换算）。
 */
export async function scanColumnConflictDetail(objectIds: string[]): Promise<Map<string, { usedBy: string[] }>> {
  const out = new Map<string, { usedBy: string[] }>();
  const ids = [...new Set(objectIds.filter(Boolean))];
  if (ids.length === 0) return out;

  const rowFields = await db
    .select({ id: fields.id, objectId: fields.objectId, key: fields.key })
    .from(fields)
    .where(inArray(fields.objectId, ids));
  if (rowFields.length === 0) return out;

  const tableRows = await db
    .select({
      id: objects.id,
      schemaName: objects.schemaName,
      name: objects.name,
      timeDimension: objects.timeDimension,
      grain: objects.grain,
      defaultFilter: objects.defaultFilter,
    })
    .from(objects)
    .where(inArray(objects.id, ids));
  const tableById = new Map(tableRows.map((t) => [t.id, t]));

  const defRows = await db
    .select({ fieldId: businessDefinitionInputs.fieldId, definitionName: businessDefinitions.name })
    .from(businessDefinitionInputs)
    .innerJoin(businessDefinitions, eq(businessDefinitions.id, businessDefinitionInputs.definitionId))
    .where(and(inArray(businessDefinitionInputs.fieldId, rowFields.map((f) => f.id)), eq(businessDefinitions.enabled, 1)));
  const defByField = new Map<string, string[]>();
  for (const d of defRows) defByField.set(d.fieldId, [...(defByField.get(d.fieldId) ?? []), d.definitionName]);

  const relRows = await db
    .select()
    .from(semanticRelations)
    .where(and(eq(semanticRelations.enabled, 1), or(inArray(semanticRelations.leftTableId, ids), inArray(semanticRelations.rightTableId, ids))));

  for (const f of rowFields) {
    if (!f.objectId) continue;
    const t = tableById.get(f.objectId);
    if (!t) continue;
    const usedBy: string[] = [];
    if (t.timeDimension && t.timeDimension === f.key) usedBy.push(`时间维度（${t.schemaName}.${t.name}.timeDimension）`);
    const grain = parseGrainKeys(t.grain);
    if (grain.includes(f.key)) usedBy.push(`业务粒度键（${grain.join(" + ")}）`);
    if (treeReferencesColumn(t.defaultFilter, f.key)) usedBy.push("表级默认筛选");
    for (const name of new Set(defByField.get(f.id) ?? [])) usedBy.push(`业务口径「${name}」的输入字段`);
    for (const r of relRows) {
      const isLeft = r.leftTableId === f.objectId;
      if (parseJson<string[]>(isLeft ? r.leftColumn : r.rightColumn, []).includes(f.key)) {
        usedBy.push(`关联关系（${CONFLICT_RULE_TEXT.semanticRelation}，与其他表 JOIN 时使用）`);
        break;
      }
      if (r.role === "lookup" && !isLeft && parseJson<string[]>(r.displayColumns, []).includes(f.key)) {
        usedBy.push("关联关系的维度退化展示列");
        break;
      }
    }
    if (usedBy.length > 0) out.set(f.id, { usedBy });
  }
  return out;
}

/**
 * 条件树里是否引用了某一列（大小写不敏感）。
 *
 * 只看叶子谓词的 `column`：连接符与括号不改变「引用了哪些列」这个事实。
 * 容忍脏数据：解析失败等于「没引用」，最坏是少报一条冲突，不会让扫描崩掉。
 */
export function treeReferencesColumn(raw: string | unknown | null | undefined, column: string): boolean {
  let v: unknown = raw;
  if (typeof v === "string") {
    if (!v.trim()) return false;
    try {
      v = JSON.parse(v);
    } catch {
      return false;
    }
  }
  if (!v || typeof v !== "object") return false;
  const list = Array.isArray(v) ? v : ((v as { items?: unknown }).items as unknown[] | undefined);
  if (!Array.isArray(list)) return false;

  const want = column.toLowerCase();
  const walk = (items: unknown[]): boolean =>
    items.some((item) => {
      if (!item || typeof item !== "object") return false;
      if (Array.isArray((item as { items?: unknown }).items)) {
        return walk((item as { items: unknown[] }).items);
      }
      const c = (item as { column?: unknown }).column;
      return typeof c === "string" && c.toLowerCase() === want;
    });
  return walk(list);
}
