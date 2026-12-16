/** 关联关系 action：create / update / toggle / declare_lookup / revoke_lookup / delete */
import { inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { objects } from "@/server/db/schema";
import { GovernError } from "@/server/govern/audit-meta";
import {
  applyRelationCreate,
  applyRelationDelete,
  applyRelationDocument,
  applyRelationHardDelete,
  applyRelationInsert,
  applyRelationLookup,
  applyRelationPatch,
  applyRelationRevokeLookup,
  loadRelationDocument,
  relationEdgeLabel,
  validateLookup,
  validateRelationCreate,
  validateRelationPatch,
  type RelationDocument,
  type RelationPatch,
} from "@/server/govern/relation-write";
import { onCondition, type RelationCondition } from "@/server/govern/relation-conditions";
import type { PatchValue } from "@/server/govern/proposal-types";
import type { ApplyTargetFn, ExpandFn, RevertFn, ReadSnapshotFn } from "./context";
import { diff } from "./shared";

/* ------------------------------------------------------------------ 展示 */

function conditionText(c: RelationCondition): string {
  const vals = c.values.join(", ");
  if (c.op === "IS NULL" || c.op === "IS NOT NULL") return `${c.side}.${c.column} ${c.op}`;
  if (c.op === "IN" || c.op === "NOT IN") return `${c.side}.${c.column} ${c.op} (${vals})`;
  return `${c.side}.${c.column} ${c.op} ${vals}`;
}

function relationView(doc: RelationDocument, leftName: string, rightName: string): Record<string, PatchValue> {
  return {
    edge: relationEdgeLabel(doc, leftName, rightName),
    joinType: doc.joinType,
    cardinality: doc.cardinality,
    conditions: doc.conditions.map(conditionText),
    role: doc.role,
    displayColumns: doc.displayColumns,
    enabled: doc.enabled,
    description: doc.description,
  };
}

async function tableNames(ids: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const rows = await db.select({ id: objects.id, name: objects.name }).from(objects).where(inArray(objects.id, uniq));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function loadWithNames(id: string): Promise<{ doc: RelationDocument; leftName: string; rightName: string }> {
  const doc = await loadRelationDocument(id);
  if (!doc) throw new GovernError(404, `关联关系不存在：${id}`);
  const names = await tableNames([doc.leftTableId, doc.rightTableId]);
  return { doc, leftName: names.get(doc.leftTableId) ?? doc.leftTableId, rightName: names.get(doc.rightTableId) ?? doc.rightTableId };
}

function onText(doc: RelationDocument, leftName: string, rightName: string): string {
  return onCondition(leftName, doc.leftColumns, rightName, doc.rightColumns, doc.conditions, false);
}

/** 快照里不记 updatedAt：apply 会刷新它，回滚冲突不该因为它而永远失败 */
function snapshotDoc(doc: RelationDocument): string {
  return JSON.stringify({ ...doc, updatedAt: 0 });
}

/* ------------------------------------------------------------------ expand */

export const expandRelationOp: ExpandFn = async (opIndex, op) => {
  if (op.op === "relation.create") {
    const { doc, leftTableName, rightTableName } = await validateRelationCreate(
      {
        leftTableId: op.leftTableId,
        leftColumns: op.leftColumns,
        rightTableId: op.rightTableId,
        rightColumns: op.rightColumns,
        joinType: op.joinType,
        cardinality: op.cardinality,
        conditions: op.conditions,
        description: op.description,
      },
      // validateRelationCreate 只用 actor.name 填 createdBy；事务里会重新取当前用户
      { name: "" } as never,
    );
    const after = relationView(doc, leftTableName, rightTableName);
    const before: Record<string, PatchValue> = {
      edge: "",
      joinType: "left",
      cardinality: "many_to_one",
      conditions: [],
      role: "join",
      displayColumns: [],
      enabled: true,
      description: "",
    };
    return {
      op: {
        opIndex,
        op: op.op,
        label: `新建关联 ${leftTableName}.${doc.leftColumns.join("+")} → ${rightTableName}.${doc.rightColumns.join("+")}`,
        target: {
          targetId: "",
          entityType: "relation",
          label: `${leftTableName} → ${rightTableName}`,
          before,
          after,
          diffs: diff(before, after),
        },
        items: [],
        skippedAlreadyMatched: 0,
        detail: {
          note: `ON ${onText(doc, leftTableName, rightTableName)}`,
          items: [`基数：${doc.cardinality}`, `连接：${doc.joinType.toUpperCase()} JOIN`],
          draft: doc,
        },
      },
    };
  }

  if (op.op === "relation.update") {
    const { current, patch } = await validateRelationPatch(op.relationId, {
      joinType: op.joinType,
      cardinality: op.cardinality,
      conditions: op.conditions,
      description: op.description,
    });
    const names = await tableNames([current.leftTableId, current.rightTableId]);
    const leftName = names.get(current.leftTableId) ?? current.leftTableId;
    const rightName = names.get(current.rightTableId) ?? current.rightTableId;
    const afterDoc: RelationDocument = {
      ...current,
      ...patch,
      conditions: patch.conditions ?? current.conditions,
      description: patch.description ?? current.description,
    };
    const before = relationView(current, leftName, rightName);
    const after = relationView(afterDoc, leftName, rightName);
    const diffs = diff(before, after);
    return {
      op: {
        opIndex,
        op: op.op,
        label: diffs.length > 0 ? `修改关联 ${leftName} → ${rightName}` : `关联 ${leftName} → ${rightName}（无变化）`,
        target: {
          targetId: current.id,
          entityType: "relation",
          label: `${leftName} → ${rightName}`,
          before,
          after,
          diffs,
        },
        items: [],
        skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        detail: {
          note: `ON ${onText(afterDoc, leftName, rightName)}`,
          items: [`基数：${afterDoc.cardinality}`, `连接：${afterDoc.joinType.toUpperCase()} JOIN`],
          beforeDocument: snapshotDoc(current),
          afterDocument: snapshotDoc(afterDoc),
        },
      },
    };
  }

  if (op.op === "relation.toggle") {
    const { doc, leftName, rightName } = await loadWithNames(op.relationId);
    const before = relationView(doc, leftName, rightName);
    const after = { ...before, enabled: op.enabled };
    const diffs = diff(before, after);
    return {
      op: {
        opIndex,
        op: op.op,
        label: `${op.enabled ? "启用" : "停用"}关联 ${leftName} → ${rightName}`,
        target: { targetId: doc.id, entityType: "relation", label: `${leftName} → ${rightName}`, before, after, diffs },
        items: [],
        skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        detail: { note: `ON ${onText(doc, leftName, rightName)}` },
      },
    };
  }

  if (op.op === "relation.declare_lookup") {
    const { current, displayColumns } = await validateLookup(op.relationId, op.displayColumns);
    const names = await tableNames([current.leftTableId, current.rightTableId]);
    const leftName = names.get(current.leftTableId) ?? current.leftTableId;
    const rightName = names.get(current.rightTableId) ?? current.rightTableId;
    const before = relationView(current, leftName, rightName);
    const after = { ...before, role: "lookup", displayColumns };
    return {
      op: {
        opIndex,
        op: op.op,
        label: `声明维度退化 ${leftName} → ${rightName}`,
        target: { targetId: current.id, entityType: "relation", label: `${leftName} → ${rightName}`, before, after, diffs: diff(before, after) },
        items: [],
        skippedAlreadyMatched: 0,
        detail: { note: `lookup 会自动带出：${displayColumns.join("、")}` },
      },
    };
  }

  if (op.op === "relation.revoke_lookup") {
    const { doc, leftName, rightName } = await loadWithNames(op.relationId);
    if (doc.role !== "lookup") throw new GovernError(400, "这条关联不是维度退化，无需撤销");
    const before = relationView(doc, leftName, rightName);
    const after = { ...before, role: "join", displayColumns: [] };
    return {
      op: {
        opIndex,
        op: op.op,
        label: `撤销维度退化 ${leftName} → ${rightName}`,
        target: { targetId: doc.id, entityType: "relation", label: `${leftName} → ${rightName}`, before, after, diffs: diff(before, after) },
        items: [],
        skippedAlreadyMatched: 0,
      },
    };
  }

  if (op.op === "relation.delete") {
    const { doc, leftName, rightName } = await loadWithNames(op.relationId);
    const edge = relationEdgeLabel(doc, leftName, rightName);
    if (op.confirm.trim() !== edge) {
      throw new GovernError(400, `确认串不匹配：要删除的是「${edge}」，confirm 必须与 edge 完全一致`);
    }
    return {
      op: {
        opIndex,
        op: op.op,
        label: `删除关联 ${edge}`,
        target: {
          targetId: doc.id,
          entityType: "relation",
          label: edge,
          before: { edge, source: doc.source },
          after: { edge: null, source: doc.source },
          diffs: [{ field: "__delete", before: edge, after: null }],
        },
        items: [],
        skippedAlreadyMatched: 0,
        detail: {
          note: `删除后这条 JOIN 路径不再可用；${doc.source === "foreign_key" ? "外键同步来的关系会被停用并标记为非人工关系。" : "人工关系会被删除。"}`,
          items: [`ON ${onText(doc, leftName, rightName)}`],
          deleteDoc: doc,
        },
      },
    };
  }

  throw new GovernError(400, `不支持的关联关系操作：${(op as { op: string }).op}`);
};

/* ------------------------------------------------------------------ apply */

export const applyRelationTarget: ApplyTargetFn = async (op, override, ctx, snapshots, tx, user, proposalId) => {
  const after = { ...(op.target?.after ?? {}), ...(override ?? {}) } as Record<string, PatchValue>;
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "relation.create") {
    const draft = op.detail?.draft as RelationDocument | undefined;
    if (!draft) throw new GovernError(500, "提案缺少关联关系草稿");
    const doc = typeof override?.description === "string" ? { ...draft, description: override.description } : draft;
    const id = await applyRelationCreate(doc, user, auditMeta, tx);
    snapshots.push({ entityType: "relation", entityId: id, column: "__created", before: null, after: id });
    return 1;
  }

  if (op.op === "relation.update") {
    const beforeDocument = op.detail?.beforeDocument;
    const afterDocumentRaw = op.detail?.afterDocument;
    if (typeof beforeDocument !== "string" || typeof afterDocumentRaw !== "string") {
      throw new GovernError(500, "提案缺少关联关系文档快照");
    }
    // detail 里只存了 before/after 文档；update 的 patch 从 after 文档反推
    const beforeDoc = JSON.parse(beforeDocument) as RelationDocument;
    const afterDoc = JSON.parse(afterDocumentRaw) as RelationDocument;
    // 卡片允许就地改说明；微调必须进入写入值与快照，否则回滚会判成冲突
    if (typeof override?.description === "string") afterDoc.description = override.description;
    const afterDocument = snapshotDoc(afterDoc);
    const actual: RelationPatch = {};
    if (afterDoc.joinType !== beforeDoc.joinType) actual.joinType = afterDoc.joinType;
    if (afterDoc.cardinality !== beforeDoc.cardinality) actual.cardinality = afterDoc.cardinality;
    if (JSON.stringify(afterDoc.conditions) !== JSON.stringify(beforeDoc.conditions)) actual.conditions = afterDoc.conditions;
    if (afterDoc.description !== beforeDoc.description) actual.description = afterDoc.description;
    await applyRelationPatch(op.target!.targetId, actual, user, auditMeta, tx);
    snapshots.push({
      entityType: "relation",
      entityId: op.target!.targetId,
      column: "__document",
      before: beforeDocument,
      after: afterDocument,
    });
    return 1;
  }

  if (op.op === "relation.toggle") {
    const enabled = Boolean(after.enabled);
    await applyRelationPatch(op.target!.targetId, { enabled }, user, auditMeta, tx);
    snapshots.push({
      entityType: "relation",
      entityId: op.target!.targetId,
      column: "enabled",
      before: op.target!.before.enabled ?? null,
      after: enabled,
    });
    return 1;
  }

  if (op.op === "relation.declare_lookup") {
    const displayColumns = (after.displayColumns as string[]) ?? [];
    await applyRelationLookup(op.target!.targetId, displayColumns, user, auditMeta, tx);
    snapshots.push(
      { entityType: "relation", entityId: op.target!.targetId, column: "role", before: op.target!.before.role ?? "join", after: "lookup" },
      {
        entityType: "relation",
        entityId: op.target!.targetId,
        column: "display_columns",
        before: op.target!.before.displayColumns ?? [],
        after: displayColumns,
      },
    );
    return 1;
  }

  if (op.op === "relation.revoke_lookup") {
    await applyRelationRevokeLookup(op.target!.targetId, user, auditMeta, tx);
    snapshots.push(
      { entityType: "relation", entityId: op.target!.targetId, column: "role", before: op.target!.before.role ?? "lookup", after: "join" },
      {
        entityType: "relation",
        entityId: op.target!.targetId,
        column: "display_columns",
        before: op.target!.before.displayColumns ?? [],
        after: [],
      },
    );
    return 1;
  }

  if (op.op === "relation.delete") {
    const doc = op.detail?.deleteDoc as RelationDocument | undefined;
    if (!doc) throw new GovernError(500, "提案缺少关联关系删除快照");
    const current = ctx.relations.get(doc.id);
    if (!current) throw new GovernError(404, "关联关系已不存在（可能在生成提案后被删除）");
    const names = await tableNames([current.leftTableId, current.rightTableId]);
    const edge = relationEdgeLabel(
      current,
      names.get(current.leftTableId) ?? current.leftTableId,
      names.get(current.rightTableId) ?? current.rightTableId,
    );
    if (op.target?.before.edge !== edge) {
      throw new GovernError(409, "关联关系在提案生成后已被修改，请重新生成删除提案");
    }
    const { soft } = await applyRelationDelete(current, user, auditMeta, tx);
    snapshots.push({
      entityType: "relation",
      entityId: current.id,
      column: "__deleted",
      before: JSON.stringify({ doc: current, soft }),
      after: null,
    });
    return 1;
  }

  return 0;
};

/* ------------------------------------------------------------------ revert / snapshot */

export const revertRelation: RevertFn = async (s, _ctx, tx, user, auditMeta) => {
  if (s.entityType !== "relation") return undefined;

  if (s.column === "__created") {
    await applyRelationHardDelete(s.entityId, user, auditMeta, tx);
    return 1;
  }
  if (s.column === "__deleted") {
    const payload = JSON.parse(String(s.before ?? "{}")) as { doc: RelationDocument; soft: boolean };
    if (payload.soft) {
      await applyRelationDocument(s.entityId, payload.doc, user, auditMeta, tx);
    } else {
      await applyRelationInsert(payload.doc, user, auditMeta, tx);
    }
    return 1;
  }
  if (s.column === "__document") {
    const doc = JSON.parse(String(s.before ?? "{}")) as RelationDocument;
    await applyRelationDocument(s.entityId, doc, user, auditMeta, tx);
    return 1;
  }
  if (s.column === "enabled") {
    await applyRelationPatch(s.entityId, { enabled: s.before === true || s.before === 1 }, user, auditMeta, tx);
    return 1;
  }
  if (s.column === "role") {
    await applyRelationPatch(s.entityId, { role: s.before === "lookup" ? "lookup" : "join" }, user, auditMeta, tx);
    return 1;
  }
  if (s.column === "display_columns") {
    const cols = Array.isArray(s.before) ? (s.before as string[]) : JSON.parse(String(s.before ?? "[]"));
    await applyRelationPatch(s.entityId, { displayColumns: cols }, user, auditMeta, tx);
    return 1;
  }
  return 1;
};

export const readRelationSnapshot: ReadSnapshotFn = async (s) => {
  if (s.entityType !== "relation") return undefined;
  const doc = await loadRelationDocument(s.entityId);
  if (!doc) return null;
  if (s.column === "__document") return snapshotDoc(doc);
  if (s.column === "enabled") return doc.enabled;
  if (s.column === "role") return doc.role;
  if (s.column === "display_columns") return doc.displayColumns;
  if (s.column === "__deleted") return null;
  const raw = (doc as unknown as Record<string, unknown>)[s.column];
  return (raw ?? null) as PatchValue;
};

export const relationExpanders: Record<string, ExpandFn> = {
  "relation.create": expandRelationOp,
  "relation.update": expandRelationOp,
  "relation.toggle": expandRelationOp,
  "relation.declare_lookup": expandRelationOp,
  "relation.revoke_lookup": expandRelationOp,
  "relation.delete": expandRelationOp,
};
export const relationTargetAppliers: Record<string, ApplyTargetFn> = {
  "relation.create": applyRelationTarget,
  "relation.update": applyRelationTarget,
  "relation.toggle": applyRelationTarget,
  "relation.declare_lookup": applyRelationTarget,
  "relation.revoke_lookup": applyRelationTarget,
  "relation.delete": applyRelationTarget,
};
export const relationReverts: RevertFn[] = [revertRelation];
export const relationReaders: ReadSnapshotFn[] = [readRelationSnapshot];
