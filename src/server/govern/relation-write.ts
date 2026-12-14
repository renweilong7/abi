/**
 * 关联关系写服务（P1）
 *
 * 从 `/api/semantic/relations` 抽出：AI 提案的 apply / revert 与表单走同一套校验、
 * 归一与审计，并且要能注入事务句柄（见 `audit-meta.ts`）。
 *
 * 边界：
 *   - 只做平台元数据的增改，不连源库；`sync_fk` 是扫描期/手动动作，不在 AI 工具里。
 *   - 跨库关联允许，但基数必须显式给（没有物理约束兜底）。
 */
import { and, eq, or } from "drizzle-orm";
import { db } from "@/server/db";
import { objects, semanticRelations } from "@/server/db/schema";
import { newId, nowSeconds, parseJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import { auditDetail, GovernError, type AuditMeta, type DbHandle } from "./audit-meta";
import { loadColumnsOfObjects } from "@/server/fields/read";
import {
  formatCols,
  parseCols,
  sameEdge,
  serializeCols,
  validatePairs,
} from "./relation-cols";
import {
  parseConditions,
  serializeConditions,
  validateConditions,
  type RelationCondition,
} from "./relation-conditions";
import type { SessionUser } from "@/server/auth";

export const CARDINALITIES = ["many_to_one", "one_to_one", "one_to_many", "many_to_many"] as const;
export type RelationCardinality = (typeof CARDINALITIES)[number];
export type RelationJoinType = "left" | "inner";
export type RelationRole = "join" | "lookup";

export type RelationDocument = {
  id: string;
  leftDatasourceId: string;
  leftTableId: string;
  leftColumns: string[];
  rightDatasourceId: string;
  rightTableId: string;
  rightColumns: string[];
  joinType: RelationJoinType;
  cardinality: RelationCardinality;
  enabled: boolean;
  source: "manual" | "foreign_key";
  constraintName: string;
  conditions: RelationCondition[];
  role: RelationRole;
  displayColumns: string[];
  description: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
};

export type RelationPatch = {
  joinType?: RelationJoinType;
  cardinality?: RelationCardinality;
  conditions?: RelationCondition[];
  description?: string;
  enabled?: boolean;
  role?: RelationRole;
  displayColumns?: string[];
};

type RelationRow = typeof semanticRelations.$inferSelect;

function toDocument(row: RelationRow): RelationDocument {
  return {
    id: row.id,
    leftDatasourceId: row.leftDatasourceId,
    leftTableId: row.leftTableId,
    leftColumns: parseCols(row.leftColumn),
    rightDatasourceId: row.rightDatasourceId,
    rightTableId: row.rightTableId,
    rightColumns: parseCols(row.rightColumn),
    joinType: row.joinType === "inner" ? "inner" : "left",
    cardinality: (CARDINALITIES as readonly string[]).includes(row.cardinality)
      ? (row.cardinality as RelationCardinality)
      : "many_to_one",
    enabled: row.enabled === 1,
    source: row.source === "foreign_key" ? "foreign_key" : "manual",
    constraintName: row.constraintName,
    conditions: parseConditions(row.conditions),
    role: row.role === "lookup" ? "lookup" : "join",
    displayColumns: parseJson<string[]>(row.displayColumns, []),
    description: row.description.startsWith("dismissed:") ? "" : row.description,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function relationEdgeLabel(doc: RelationDocument, leftTableName: string, rightTableName: string): string {
  return `${leftTableName}.${formatCols(doc.leftColumns)} → ${rightTableName}.${formatCols(doc.rightColumns)}`;
}

export async function loadRelationDocument(id: string, handle: DbHandle = db): Promise<RelationDocument | null> {
  const [row] = await handle.select().from(semanticRelations).where(eq(semanticRelations.id, id)).limit(1);
  return row ? toDocument(row) : null;
}

export async function loadRelationDocuments(ids: string[], handle: DbHandle = db): Promise<Map<string, RelationDocument>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const rows = await handle.select().from(semanticRelations).where(
    or(...uniq.map((id) => eq(semanticRelations.id, id)))!,
  );
  return new Map(rows.map((r) => [r.id, toDocument(r)]));
}

/** 创建参数（已通过 tool schema 校验） */
export type RelationCreateInput = {
  leftTableId: string;
  leftColumns: string[];
  rightTableId: string;
  rightColumns: string[];
  joinType?: RelationJoinType;
  cardinality?: RelationCardinality;
  conditions?: RelationCondition[];
  description?: string;
};

export async function validateRelationCreate(
  input: RelationCreateInput,
  actor: SessionUser,
): Promise<{ doc: RelationDocument; leftTableName: string; rightTableName: string }> {
  const leftCols = input.leftColumns.map((c) => String(c).trim());
  const rightCols = input.rightColumns.map((c) => String(c).trim());
  const pairError = validatePairs(leftCols, rightCols);
  if (pairError) throw new GovernError(400, pairError);
  if (input.leftTableId === input.rightTableId) throw new GovernError(400, "两端不能是同一张表");

  const [left, right] = await Promise.all([
    db.select().from(objects).where(eq(objects.id, input.leftTableId)).limit(1),
    db.select().from(objects).where(eq(objects.id, input.rightTableId)).limit(1),
  ]);
  if (!left[0] || !right[0]) throw new GovernError(404, "表不存在");
  if (left[0].missing === 1 || right[0].missing === 1) throw new GovernError(400, "源端已删除的表不能建立关联");

  const crossDatasource = left[0].datasourceId !== right[0].datasourceId;
  if (crossDatasource && !input.cardinality) {
    throw new GovernError(
      400,
      "跨库关联必须显式指定基数（many_to_one / one_to_one / one_to_many / many_to_many）：跨库合并没有物理约束兜底，基数错了结果会静默翻倍",
    );
  }

  const cols = await loadColumnsOfObjects([input.leftTableId, input.rightTableId]);
  const leftNames = new Set(cols.filter((c) => c.objectId === input.leftTableId).map((c) => c.name));
  const rightNames = new Set(cols.filter((c) => c.objectId === input.rightTableId).map((c) => c.name));
  const missingLeft = leftCols.filter((c) => !leftNames.has(c));
  const missingRight = rightCols.filter((c) => !rightNames.has(c));
  if (missingLeft.length) throw new GovernError(400, `${left[0].name} 中没有字段：${missingLeft.join("、")}`);
  if (missingRight.length) throw new GovernError(400, `${right[0].name} 中没有字段：${missingRight.join("、")}`);

  const conditions = Array.isArray(input.conditions) ? input.conditions : [];
  const condError = validateConditions(conditions, { LEFT: leftNames, RIGHT: rightNames });
  if (condError) throw new GovernError(400, condError);

  const siblings = await db
    .select()
    .from(semanticRelations)
    .where(
      or(
        and(eq(semanticRelations.leftTableId, input.leftTableId), eq(semanticRelations.rightTableId, input.rightTableId)),
        and(eq(semanticRelations.leftTableId, input.rightTableId), eq(semanticRelations.rightTableId, input.leftTableId)),
      ),
    );
  const dup = siblings.find((r) =>
    sameEdge(
      { leftTableId: input.leftTableId, leftCols, rightTableId: input.rightTableId, rightCols },
      { leftTableId: r.leftTableId, leftCols: parseCols(r.leftColumn), rightTableId: r.rightTableId, rightCols: parseCols(r.rightColumn) },
    ),
  );
  if (dup) {
    throw new GovernError(
      409,
      dup.enabled === 0
        ? "这两张表之间已有一条**停用**的同边关联；请用 relation.toggle 启用，不要重复创建"
        : "这两张表之间已经配置过同边关联",
    );
  }

  const now = nowSeconds();
  const doc: RelationDocument = {
    id: "",
    leftDatasourceId: left[0].datasourceId,
    leftTableId: input.leftTableId,
    leftColumns: leftCols,
    rightDatasourceId: right[0].datasourceId,
    rightTableId: input.rightTableId,
    rightColumns: rightCols,
    joinType: input.joinType === "inner" ? "inner" : "left",
    cardinality: input.cardinality && (CARDINALITIES as readonly string[]).includes(input.cardinality) ? input.cardinality : "many_to_one",
    enabled: true,
    source: "manual",
    constraintName: "",
    conditions,
    role: "join",
    displayColumns: [],
    description: (input.description ?? "").trim().slice(0, 500),
    createdBy: actor.name,
    createdAt: now,
    updatedAt: now,
  };
  return { doc, leftTableName: left[0].name, rightTableName: right[0].name };
}

/** 更新参数：只允许 joinType / cardinality / conditions / description（与表单一致） */
export async function validateRelationPatch(id: string, patch: RelationPatch): Promise<{ current: RelationDocument; patch: RelationPatch }> {
  const current = await loadRelationDocument(id);
  if (!current) throw new GovernError(404, "关联关系不存在");
  if (current.source === "foreign_key") {
    throw new GovernError(400, "源库外键同步来的关系不可编辑，可以先停用再人工新建一条");
  }
  const out: RelationPatch = {};
  if (patch.joinType !== undefined) out.joinType = patch.joinType === "inner" ? "inner" : "left";
  if (patch.cardinality !== undefined) {
    if (!(CARDINALITIES as readonly string[]).includes(patch.cardinality)) throw new GovernError(400, "基数不合法");
    out.cardinality = patch.cardinality;
  }
  if (patch.description !== undefined) out.description = patch.description.trim().slice(0, 500);
  if (patch.conditions !== undefined) {
    const cols = await loadColumnsOfObjects([current.leftTableId, current.rightTableId]);
    const err = validateConditions(patch.conditions, {
      LEFT: new Set(cols.filter((c) => c.objectId === current.leftTableId).map((c) => c.name)),
      RIGHT: new Set(cols.filter((c) => c.objectId === current.rightTableId).map((c) => c.name)),
    });
    if (err) throw new GovernError(400, err);
    out.conditions = patch.conditions;
  }
  if (Object.keys(out).length === 0) throw new GovernError(400, "没有需要更新的属性");
  return { current, patch: out };
}

export async function validateLookup(id: string, displayColumns: string[]): Promise<{ current: RelationDocument; displayColumns: string[] }> {
  const current = await loadRelationDocument(id);
  if (!current) throw new GovernError(404, "关联关系不存在");
  if (!current.enabled) throw new GovernError(400, "请先启用这条关联关系，再声明维度退化");
  if (current.cardinality !== "many_to_one" && current.cardinality !== "one_to_one") {
    throw new GovernError(
      400,
      `只有「多→一 / 一对一」方向的关联才能声明为维度退化（当前是 ${current.cardinality}）。请先调整方向，否则查询行数会被放大。`,
    );
  }
  const wanted = [...new Set(displayColumns.map((c) => String(c).trim()).filter(Boolean))];
  if (wanted.length === 0) throw new GovernError(400, "请至少选择一个要自动带出的展示列");
  const rightCols = await loadColumnsOfObjects([current.rightTableId]);
  const enabled = new Set(rightCols.filter((c) => c.enabled === 1).map((c) => c.name));
  const missing = wanted.filter((c) => !enabled.has(c));
  if (missing.length) throw new GovernError(400, `右表没有这些可用列：${missing.join("、")}`);
  return { current, displayColumns: wanted };
}

/* ------------------------------------------------------------------ 写 */

export async function applyRelationCreate(
  doc: RelationDocument,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<string> {
  const id = newId("rel");
  await handle.insert(semanticRelations).values({
    id,
    leftDatasourceId: doc.leftDatasourceId,
    leftTableId: doc.leftTableId,
    leftColumn: serializeCols(doc.leftColumns),
    rightDatasourceId: doc.rightDatasourceId,
    rightTableId: doc.rightTableId,
    rightColumn: serializeCols(doc.rightColumns),
    joinType: doc.joinType,
    cardinality: doc.cardinality,
    enabled: doc.enabled ? 1 : 0,
    source: doc.source,
    constraintName: doc.constraintName,
    conditions: serializeConditions(doc.conditions),
    role: doc.role,
    displayColumns: JSON.stringify(doc.displayColumns),
    description: doc.description,
    createdBy: doc.createdBy || actor.name,
    createdAt: doc.createdAt || nowSeconds(),
    updatedAt: nowSeconds(),
  });
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "relation.create",
      targetType: "relation",
      targetId: id,
      detail: auditDetail(`${doc.leftTableId}.${formatCols(doc.leftColumns)} → ${doc.rightTableId}.${formatCols(doc.rightColumns)}`, meta),
    },
    handle,
  );
  return id;
}

export async function applyRelationPatch(
  id: string,
  patch: RelationPatch,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<void> {
  const set: Partial<typeof semanticRelations.$inferInsert> = {};
  if (patch.joinType !== undefined) set.joinType = patch.joinType;
  if (patch.cardinality !== undefined) set.cardinality = patch.cardinality;
  if (patch.conditions !== undefined) set.conditions = serializeConditions(patch.conditions);
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.enabled !== undefined) set.enabled = patch.enabled ? 1 : 0;
  if (patch.role !== undefined) set.role = patch.role;
  if (patch.displayColumns !== undefined) set.displayColumns = JSON.stringify(patch.displayColumns);
  if (Object.keys(set).length === 0) return;
  set.updatedAt = nowSeconds();
  await handle.update(semanticRelations).set(set).where(eq(semanticRelations.id, id));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "relation.update",
      targetType: "relation",
      targetId: id,
      detail: auditDetail(Object.keys(set).filter((k) => k !== "updatedAt").join("、"), meta),
    },
    handle,
  );
}

export async function applyRelationLookup(
  id: string,
  displayColumns: string[],
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<void> {
  await handle
    .update(semanticRelations)
    .set({ role: "lookup", displayColumns: JSON.stringify(displayColumns), updatedAt: nowSeconds() })
    .where(eq(semanticRelations.id, id));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "relation.declare_lookup",
      targetType: "relation",
      targetId: id,
      detail: auditDetail(displayColumns.join("、"), meta),
    },
    handle,
  );
}

export async function applyRelationRevokeLookup(
  id: string,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<void> {
  await handle
    .update(semanticRelations)
    .set({ role: "join", displayColumns: "[]", updatedAt: nowSeconds() })
    .where(eq(semanticRelations.id, id));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "relation.revoke_lookup",
      targetType: "relation",
      targetId: id,
      detail: auditDetail("", meta),
    },
    handle,
  );
}

/**
 * 删除：外键同步来的关系只停用并标记 dismissed（与 UI 一致，避免扫描复活）；
 * 人工关系直接删。
 */
export async function applyRelationDelete(
  doc: RelationDocument,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<{ soft: boolean }> {
  const soft = doc.source === "foreign_key";
  if (soft) {
    await handle
      .update(semanticRelations)
      .set({ enabled: 0, description: `dismissed:${doc.constraintName}`, updatedAt: nowSeconds() })
      .where(eq(semanticRelations.id, doc.id));
  } else {
    await handle.delete(semanticRelations).where(eq(semanticRelations.id, doc.id));
  }
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "relation.delete",
      targetType: "relation",
      targetId: doc.id,
      detail: auditDetail(`${formatCols(doc.leftColumns)} → ${formatCols(doc.rightColumns)}${soft ? "（外键关系停用）" : ""}`, meta),
    },
    handle,
  );
  return { soft };
}

/** 事务内可调用的「只写」硬删除（回滚 relation.create 用） */
export async function applyRelationHardDelete(
  id: string,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<void> {
  await handle.delete(semanticRelations).where(eq(semanticRelations.id, id));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "relation.delete",
      targetType: "relation",
      targetId: id,
      detail: auditDetail("撤销新建", meta),
    },
    handle,
  );
}

/** 事务内可调用的「只写」整份恢复（回滚 update / soft delete） */
export async function applyRelationDocument(
  id: string,
  doc: RelationDocument,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<void> {
  await handle
    .update(semanticRelations)
    .set({
      leftDatasourceId: doc.leftDatasourceId,
      leftTableId: doc.leftTableId,
      leftColumn: serializeCols(doc.leftColumns),
      rightDatasourceId: doc.rightDatasourceId,
      rightTableId: doc.rightTableId,
      rightColumn: serializeCols(doc.rightColumns),
      joinType: doc.joinType,
      cardinality: doc.cardinality,
      enabled: doc.enabled ? 1 : 0,
      source: doc.source,
      constraintName: doc.constraintName,
      conditions: serializeConditions(doc.conditions),
      role: doc.role,
      displayColumns: JSON.stringify(doc.displayColumns),
      description: doc.description,
      updatedAt: nowSeconds(),
    })
    .where(eq(semanticRelations.id, id));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "relation.update",
      targetType: "relation",
      targetId: id,
      detail: auditDetail("恢复关系文档", meta),
    },
    handle,
  );
}

/** 事务内可调用的「只写」重建（回滚 hard delete） */
export async function applyRelationInsert(
  doc: RelationDocument,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<string> {
  return applyRelationCreate({ ...doc, id: "" }, actor, meta, handle);
}
