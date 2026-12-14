/** 字段 action：update（目录属性/召回资产） / set_tags */
import { inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { objects } from "@/server/db/schema";
import { parseJson } from "@/lib/utils";
import { GovernError } from "@/server/govern/audit-meta";
import { getFieldByColumnId, updateColumns } from "@/server/govern/catalog-write";
import { scanColumnConflicts, type Conflict } from "@/server/govern/conflicts";
import { loadFieldTags } from "@/server/govern/field-assets";
import { loadColumnsOfObjects } from "@/server/fields/read";
import type { PatchValue, ProposalItem, RawProposalOp } from "@/server/govern/proposal-types";
import type { ApplyItemsFn, ExpandFn, RevertFn, ReadSnapshotFn } from "./context";
import {
  columnIdOfItem,
  diff,
  itemDesired,
  loadDatasourceNames,
  patchLabel,
  restoreValue,
  sameValue,
  sortConflictsFirst,
} from "./shared";

/* ------------------------------------------------------------------ 映射 */

const FIELD_COLUMN: Record<string, string> = {
  enabled: "enabled",
  displayName: "display_name",
  comment: "comment",
  semanticType: "semantic_type",
  role: "role",
  classification: "classification",
  aliases: "aliases",
  keywords: "keywords",
  tags: "tags",
};

const fieldColumn = (field: string): string => FIELD_COLUMN[field] ?? field;
const fieldFieldOfColumn = (column: string): string =>
  Object.entries(FIELD_COLUMN).find(([, v]) => v === column)?.[0] ?? column;

/* ------------------------------------------------------------------ expand */

type ColumnView = (Awaited<ReturnType<typeof loadColumnsOfObjects>>)[number];

function columnBefore(c: ColumnView): Record<string, PatchValue> {
  return {
    enabled: c.enabled === 1,
    displayName: c.displayName,
    comment: c.comment,
    semanticType: c.semanticType,
    role: c.role,
    classification: c.classification,
    aliases: parseJson<string[]>(c.aliases, []),
    keywords: parseJson<string[]>(c.keywords, []),
    tags: parseJson<string[]>(c.tags, []),
  };
}

function applyColumnPatch(
  before: Record<string, PatchValue>,
  patch: Extract<RawProposalOp, { op: "column.batch_patch" }>["patch"],
): Record<string, PatchValue> {
  const after = { ...before };
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) after[k] = v;
  }
  return after;
}

export const expandColumnOp: ExpandFn = async (opIndex, op) => {
  if (op.op !== "column.set_tags" && op.op !== "column.batch_patch") {
    throw new GovernError(400, `不支持的字段操作：${(op as RawProposalOp).op}`);
  }

  const ids = [...new Set(op.columnIds)];
  const fieldRows = await Promise.all(ids.map((id) => getFieldByColumnId(id)));
  const missing = ids.filter((_, i) => !fieldRows[i]);
  if (missing.length > 0) throw new GovernError(404, `字段不存在：${missing.slice(0, 5).join("、")}`);
  const found = fieldRows as NonNullable<(typeof fieldRows)[number]>[];
  const tableIds = [...new Set(found.map((f) => f.objectId ?? "").filter(Boolean))];
  const tableRows = tableIds.length > 0 ? await db.select().from(objects).where(inArray(objects.id, tableIds)) : [];
  const tableById = new Map(tableRows.map((t) => [t.id, t]));
  const dsNames = await loadDatasourceNames(tableRows.map((t) => t.datasourceId));
  const colViews = tableIds.length > 0 ? await loadColumnsOfObjects(tableIds) : [];
  const colById = new Map(colViews.map((c) => [c.id, c]));

  if (op.op === "column.set_tags") {
    const tagMap = new Map((await loadFieldTags(true)).map((t) => [t.key, t]));
    const wanted = op.tags.map((t) => t.trim()).filter(Boolean);
    const bad = wanted.filter((k) => !tagMap.get(k)?.enabled);
    if (bad.length > 0) throw new GovernError(400, `标签不在词表内或已停用：${bad.join("、")}`);

    const items: ProposalItem[] = [];
    let matched = 0;
    for (const f of found) {
      const col = colById.get(f.id.replace(/^fld_/, ""));
      const table = f.objectId ? tableById.get(f.objectId) : undefined;
      if (!col || !table) continue;
      const before = parseJson<string[]>(col.tags, []);
      const after = op.mode === "replace" ? [...new Set(wanted)] : [...new Set([...before, ...wanted])];
      if (sameValue(before, after)) {
        matched++;
        continue;
      }
      items.push({
        itemId: `${opIndex}:${col.id}`,
        tableName: table.name,
        schemaName: table.schemaName,
        datasourceName: dsNames.get(table.datasourceId),
        columnName: col.name,
        entityType: "column",
        entityId: col.id,
        diffs: [{ field: "tags", before, after }],
      });
    }
    return {
      op: {
        opIndex,
        op: op.op,
        label: `${items.length} 个字段${op.mode === "replace" ? "设置" : "追加"}标签`,
        items: sortConflictsFirst(items),
        skippedAlreadyMatched: matched,
      },
    };
  }

  /** 停用冲突扫描（与表级同一原则：只在「移出召回」时扫） */
  const conflicts = op.patch.enabled === false ? await scanColumnConflicts(ids) : new Map<string, Conflict>();

  /** 标签必须来自词表：这里先报错而不是静默剔除，避免提案与预期不符 */
  if (op.patch.tags && op.patch.tags.length > 0) {
    const tagMap = new Map((await loadFieldTags(true)).map((t) => [t.key, t]));
    const bad = op.patch.tags.filter((k) => !tagMap.get(k)?.enabled);
    if (bad.length > 0) throw new GovernError(400, `标签不在词表内：${bad.join("、")}`);
  }

  const items: ProposalItem[] = [];
  let matched = 0;
  for (const f of found) {
    const col = colById.get(f.id.replace(/^fld_/, ""));
    const table = f.objectId ? tableById.get(f.objectId) : undefined;
    if (!col || !table) continue;
    const before = columnBefore(col);
    const after = applyColumnPatch(before, op.patch);
    const diffs = diff(before, after);
    if (diffs.length === 0) {
      matched++;
      continue;
    }
    const conflict = conflicts.get(col.id);
    items.push({
      itemId: `${opIndex}:${col.id}`,
      tableName: table.name,
      schemaName: table.schemaName,
      datasourceName: dsNames.get(table.datasourceId),
      columnName: col.name,
      diffs,
      conflict: conflict ? { level: "warn", reasons: conflict.reasons } : undefined,
    });
  }
  return {
    op: {
      opIndex,
      op: op.op,
      label: `${items.length} 个字段${patchLabel(op.patch, false)}`,
      items: sortConflictsFirst(items),
      skippedAlreadyMatched: matched,
    },
  };
};

/* ------------------------------------------------------------------ apply */

type ColumnPatchLike = Parameters<typeof updateColumns>[1];

export const applyColumnItems: ApplyItemsFn = async (op, items, override, ctx, snapshots, tx, user, proposalId) => {
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "column.set_tags") {
    for (const it of items) {
      const fieldId = `fld_${columnIdOfItem(it.itemId)}`;
      const field = ctx.fields.get(fieldId);
      if (!field) throw new GovernError(404, `字段 ${it.columnName} 已不存在`);
      const values = itemDesired(it.diffs, override);
      const tags = Array.isArray(values.tags) ? (values.tags as string[]) : [];
      for (const d of it.diffs) {
        snapshots.push({
          entityType: "field",
          entityId: field.id,
          column: fieldColumn(d.field),
          before: d.before,
          after: values[d.field] ?? d.after,
        });
      }
      await updateColumns([columnIdOfItem(it.itemId)], { tags }, user, auditMeta, {
        handle: tx,
        current: ctx.fields,
        tagKeys: tags,
      });
    }
    return;
  }

  if (op.op !== "column.batch_patch") return;

  const patch = itemDesired(op.items[0]?.diffs ?? [], override) as ColumnPatchLike;
  for (const it of items) {
    const fieldId = `fld_${columnIdOfItem(it.itemId)}`;
    const field = ctx.fields.get(fieldId);
    if (!field) throw new GovernError(404, `字段 ${it.columnName} 已不存在`);
    const values = itemDesired(it.diffs, override);
    for (const d of it.diffs) {
      snapshots.push({
        entityType: "field",
        entityId: field.id,
        column: fieldColumn(d.field),
        before: d.before,
        after: values[d.field] ?? d.after,
      });
    }
  }
  await updateColumns(items.map((it) => columnIdOfItem(it.itemId)), patch, user, auditMeta, {
    handle: tx,
    current: ctx.fields,
  });
};

/* ------------------------------------------------------------------ revert / snapshot */

export const revertColumn: RevertFn = async (s, ctx, tx, user, auditMeta) => {
  if (s.entityType !== "field") return undefined;
  const key = fieldFieldOfColumn(s.column);
  await updateColumns([s.entityId.replace(/^fld_/, "")], { [key]: restoreValue(key, s.before) } as never, user, auditMeta, {
    handle: tx,
    current: ctx.fields,
  });
  return 1;
};

export const readColumnSnapshot: ReadSnapshotFn = async (s) => {
  if (s.entityType !== "field") return undefined;
  const row = await getFieldByColumnId(s.entityId.replace(/^fld_/, ""));
  if (!row) return null;
  const field = fieldFieldOfColumn(s.column);
  const raw = (row as unknown as Record<string, unknown>)[field];
  if (field === "enabled") return raw === 1;
  if (field === "aliases" || field === "keywords" || field === "tags") return parseJson<string[]>(String(raw ?? ""), []);
  return raw as PatchValue;
};

export const columnExpanders: Record<string, ExpandFn> = {
  "column.batch_patch": expandColumnOp,
  "column.set_tags": expandColumnOp,
};
export const columnItemAppliers: Record<string, ApplyItemsFn> = {
  "column.batch_patch": applyColumnItems,
  "column.set_tags": applyColumnItems,
};
export const columnReverts: RevertFn[] = [revertColumn];
export const columnReaders: ReadSnapshotFn[] = [readColumnSnapshot];
