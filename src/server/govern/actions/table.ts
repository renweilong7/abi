/** 表级 action：update_metadata / set_domain / set_time_dimension / set_recall */
import { eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { parseJson } from "@/lib/utils";
import { GovernError } from "@/server/govern/audit-meta";
import { loadColumnsOfObjects } from "@/server/fields/read";
import {
  getTable,
  setDefaultFilter,
  setGrain,
  setTableDomain,
  setTableRecallEnabled,
  setTimeDimension,
  tagNumeric,
  updateTablePatch,
} from "@/server/govern/catalog-write";
import { assignTablesToDomain, getDomain } from "@/server/govern/domains";
import { scanTableConflicts, type Conflict } from "@/server/govern/conflicts";
import { checkPredicates, conditionTreeSql, groupSize, parseConditionTree, type PredicateGroup } from "@/server/govern/predicate";
import { formatGrainKeys, parseGrainKeys, validateGrainKeys } from "@/server/govern/grain";
import type { PatchValue, ProposalItem, RawProposalOp } from "@/server/govern/proposal-types";
import type { ApplyItemsFn, ApplyTargetFn, ExpandFn, RevertFn, ReadSnapshotFn } from "./context";
import {
  assertDomain,
  diff,
  itemDesired,
  loadDatasourceNames,
  objectIdOfItem,
  patchLabel,
  restoreValue,
  sortConflictsFirst,
} from "./shared";

/* ------------------------------------------------------------------ 映射 */

const OBJECT_COLUMN: Record<string, string> = {
  displayName: "display_name",
  description: "description",
  owner: "owner",
  aliases: "aliases",
  keywords: "keywords",
  certified: "certified",
  enabled: "enabled",
  timeDimension: "time_dimension",
  domainId: "domain_id",
  defaultFilter: "default_filter",
  grain: "grain",
  grainNote: "grain_note",
};

const objectColumn = (field: string): string => OBJECT_COLUMN[field] ?? field;
const objectFieldOfColumn = (column: string): string =>
  Object.entries(OBJECT_COLUMN).find(([, v]) => v === column)?.[0] ?? column;

/* ------------------------------------------------------------------ expand */

function tableBefore(r: typeof objects.$inferSelect): Record<string, PatchValue> {
  return {
    displayName: r.displayName,
    description: r.description,
    owner: r.owner,
    aliases: parseJson<string[]>(r.aliases, []),
    keywords: parseJson<string[]>(r.keywords, []),
    certified: r.certified === 1,
    enabled: r.enabled === 1,
    timeDimension: r.timeDimension,
  };
}

function applyTablePatch(
  before: Record<string, PatchValue>,
  patch: Extract<RawProposalOp, { op: "table.batch_patch" }>["patch"],
): Record<string, PatchValue> {
  const after = { ...before };
  if (patch.displayName !== undefined) after.displayName = patch.displayName;
  if (patch.description !== undefined) after.description = patch.description;
  if (patch.owner !== undefined) after.owner = patch.owner;
  if (patch.aliases !== undefined) after.aliases = patch.aliases;
  if (patch.keywords !== undefined) after.keywords = patch.keywords;
  if (patch.certified !== undefined) after.certified = patch.certified;
  if (patch.enabled !== undefined) after.enabled = patch.enabled;
  if (patch.timeDimension !== undefined) after.timeDimension = patch.timeDimension.trim();
  return after;
}

export const expandTableOp: ExpandFn = async (opIndex, op) => {
  if (op.op === "table.batch_patch") {
    const ids = [...new Set(op.objectIds)];
    const rows = await db.select().from(objects).where(inArray(objects.id, ids));
    const missing = ids.filter((id) => !rows.some((r) => r.id === id));
    if (missing.length > 0) throw new GovernError(404, `表不存在：${missing.slice(0, 5).join("、")}`);
    const dsNames = await loadDatasourceNames(rows.map((r) => r.datasourceId));

    // timeDimension 必须是本表字段：先批量校验，避免展开到一半才发现前 30 张表白算
    if (op.patch.timeDimension) {
      for (const r of rows) {
        const cols = await loadColumnsOfObjects([r.id]);
        if (!cols.some((c) => c.name === op.patch.timeDimension)) {
          throw new GovernError(
            400,
            `表 ${r.name} 没有字段 ${op.patch.timeDimension}。timeDimension 必须是本表字段，请按表分别提交`,
          );
        }
      }
    }
    if (op.patch.aliases && op.patch.aliases.length > 10) throw new GovernError(400, "表别名最多 10 个");
    if (op.patch.keywords && op.patch.keywords.length > 20) throw new GovernError(400, "表关键词最多 20 个");

    const conflicts = op.patch.enabled === false ? await scanTableConflicts(ids) : new Map<string, Conflict>();

    const items: ProposalItem[] = [];
    let matched = 0;
    for (const r of rows) {
      const before = tableBefore(r);
      const after = applyTablePatch(before, op.patch);
      const diffs = diff(before, after);
      if (diffs.length === 0) {
        matched++;
        continue;
      }
      const conflict = conflicts.get(r.id);
      items.push({
        itemId: `${opIndex}:${r.id}`,
        tableName: r.name,
        schemaName: r.schemaName,
        datasourceName: dsNames.get(r.datasourceId),
        diffs,
        conflict: conflict ? { level: "warn", reasons: conflict.reasons } : undefined,
      });
    }
    return {
      op: {
        opIndex,
        op: op.op,
        label: `${items.length} 张表${patchLabel(op.patch, true)}`,
        items: sortConflictsFirst(items),
        skippedAlreadyMatched: matched,
      },
    };
  }

  if (op.op === "table.set_domain") {
    const next = (op.domainId ?? "").trim();
    if (next) await assertDomain(next);
    const dom = next ? await getDomain(next) : null;
    const ids = [...new Set(op.objectIds)];
    const rows = await db.select().from(objects).where(inArray(objects.id, ids));
    const missing = ids.filter((id) => !rows.some((r) => r.id === id));
    if (missing.length > 0) throw new GovernError(404, `表不存在：${missing.slice(0, 5).join("、")}`);
    const dsNames = await loadDatasourceNames(rows.map((r) => r.datasourceId));

    const items: ProposalItem[] = [];
    let matched = 0;
    for (const r of rows) {
      if (r.domainId === next) {
        matched++;
        continue;
      }
      items.push({
        itemId: `${opIndex}:${r.id}`,
        tableName: r.name,
        schemaName: r.schemaName,
        datasourceName: dsNames.get(r.datasourceId),
        entityType: "table",
        entityId: r.id,
        diffs: [{ field: "domainId", before: r.domainId, after: next }],
      });
    }
    return {
      op: {
        opIndex,
        op: op.op,
        label: `${items.length} 张表归入业务域「${dom?.name ?? "未归类"}」`,
        items: sortConflictsFirst(items),
        skippedAlreadyMatched: matched,
      },
    };
  }

  if (op.op === "table.set_default_filter") {
    const table = (await db.select().from(objects).where(eq(objects.id, op.objectId)).limit(1))[0];
    if (!table) throw new GovernError(404, `表不存在：${op.objectId}`);
    const cols = (await loadColumnsOfObjects([op.objectId])).filter((c) => c.enabled === 1);
    const tree = parseConditionTree(op.filter);
    const err = checkPredicates(tree, new Set(cols.map((c) => c.name)));
    if (err) throw new GovernError(400, err);
    tagNumeric(tree, new Map(cols.map((c) => [c.name, c.dataType])));
    const ds = (await db.select({ type: datasources.type }).from(datasources).where(eq(datasources.id, table.datasourceId)).limit(1))[0];
    const dialect = (ds?.type === "postgresql" ? "postgres" : ds?.type ?? "postgres") as "clickhouse" | "mysql" | "postgres" | "sqlite";
    const sql = groupSize(tree) ? conditionTreeSql(tree, "", true, dialect) : "";
    const currentTree = parseConditionTree(table.defaultFilter);
    const before: Record<string, PatchValue> = { filter: groupSize(currentTree) ? JSON.stringify(currentTree) : "" };
    const after: Record<string, PatchValue> = { filter: groupSize(tree) ? JSON.stringify(tree) : "" };
    const diffs = diff(before, after);
    return {
      op: {
        opIndex,
        op: op.op,
        label: groupSize(tree) ? `配置表级默认筛选 ${table.name}` : `清除表级默认筛选 ${table.name}`,
        target: {
          targetId: table.id,
          entityType: "table",
          label: table.name,
          before,
          after,
          diffs,
        },
        items: [],
        skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        detail: {
          note: groupSize(tree) ? `WHERE ${sql}` : "清除后下游使用这张表时不再自动带任何行条件",
          items: [`${groupSize(tree)} 条条件`],
          filterTree: tree,
        },
      },
    };
  }

  if (op.op === "table.set_grain") {
    const table = (await db.select().from(objects).where(eq(objects.id, op.objectId)).limit(1))[0];
    if (!table) throw new GovernError(404, `表不存在：${op.objectId}`);
    const cols = (await loadColumnsOfObjects([op.objectId])).filter((c) => c.enabled === 1);
    let keys: string[] = [];
    if (op.grain.length > 0) {
      const r = validateGrainKeys(op.grain, new Set(cols.map((c) => c.name)));
      if (r.err) throw new GovernError(400, r.err);
      keys = r.keys;
    }
    const before: Record<string, PatchValue> = {
      grain: parseGrainKeys(table.grain).join(" + ") || "（未设置）",
      grainNote: table.grainNote,
    };
    const after: Record<string, PatchValue> = {
      grain: keys.join(" + ") || "（未设置）",
      grainNote: op.grainNote.trim(),
    };
    const diffs = diff(before, after);
    return {
      op: {
        opIndex,
        op: op.op,
        label: keys.length > 0 ? `配置业务粒度 ${table.name}` : `清除业务粒度 ${table.name}`,
        target: {
          targetId: table.id,
          entityType: "table",
          label: table.name,
          before,
          after,
          diffs,
        },
        items: [],
        skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        detail: {
          note: keys.length > 0 ? `一行 = ${keys.map((k) => `一个 ${k}`).join(" + ")}` : "清除后这张表不再声明业务粒度",
          items: [formatGrainKeys(keys)].filter(Boolean),
          grain: keys,
          grainNote: op.grainNote.trim(),
        },
      },
    };
  }

  throw new GovernError(400, `不支持的表操作：${(op as RawProposalOp).op}`);
};

/* ------------------------------------------------------------------ apply */

function pickText(patch: Record<string, PatchValue>): {
  displayName?: string;
  description?: string;
  owner?: string;
  aliases?: string[];
  keywords?: string[];
  certified?: boolean;
} {
  const out: Record<string, unknown> = {};
  if (typeof patch.displayName === "string") out.displayName = patch.displayName;
  if (typeof patch.description === "string") out.description = patch.description;
  if (typeof patch.owner === "string") out.owner = patch.owner;
  if (Array.isArray(patch.aliases)) out.aliases = patch.aliases;
  if (Array.isArray(patch.keywords)) out.keywords = patch.keywords;
  if (typeof patch.certified === "boolean") out.certified = patch.certified;
  return out as never;
}

export const applyTableTarget: ApplyTargetFn = async (op, _override, ctx, snapshots, tx, user, proposalId) => {
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "table.set_default_filter") {
    const table = ctx.tables.get(op.target!.targetId);
    if (!table) throw new GovernError(404, "表已不存在（可能在生成提案后被删除）");
    const tree = op.detail?.filterTree as PredicateGroup | undefined;
    if (!tree) throw new GovernError(500, "提案缺少默认筛选条件树");
    await setDefaultFilter(table.id, tree, user, auditMeta, { handle: tx, current: table, prevalidatedTree: tree });
    snapshots.push({
      entityType: "object",
      entityId: table.id,
      column: "default_filter",
      before: table.defaultFilter,
      after: JSON.stringify(tree),
    });
    return 1;
  }

  if (op.op === "table.set_grain") {
    const table = ctx.tables.get(op.target!.targetId);
    if (!table) throw new GovernError(404, "表已不存在（可能在生成提案后被删除）");
    const grain = (op.detail?.grain as string[] | undefined) ?? [];
    const grainNote = String(op.detail?.grainNote ?? "");
    const beforeGrain = table.grain;
    const beforeNote = table.grainNote;
    await setGrain(table.id, { grain, grainNote }, user, auditMeta, {
      handle: tx,
      current: table,
      skipColumnValidation: true,
    });
    if (beforeGrain !== JSON.stringify(grain)) {
      snapshots.push({ entityType: "object", entityId: table.id, column: "grain", before: beforeGrain, after: JSON.stringify(grain) });
    }
    if (beforeNote !== grainNote) {
      snapshots.push({ entityType: "object", entityId: table.id, column: "grain_note", before: beforeNote, after: grainNote });
    }
    return 1;
  }

  return 0;
};

export const applyTableItems: ApplyItemsFn = async (op, items, override, ctx, snapshots, tx, user, proposalId) => {
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "table.set_domain") {
    const domainId = String(items[0]?.diffs.find((d) => d.field === "domainId")?.after ?? "");
    for (const it of items) {
      const id = objectIdOfItem(it.itemId);
      const before = it.diffs.find((d) => d.field === "domainId")?.before ?? "";
      snapshots.push({ entityType: "object", entityId: id, column: "domain_id", before: String(before), after: domainId });
    }
    await assignTablesToDomain(domainId, items.map((it) => objectIdOfItem(it.itemId)), user, auditMeta, tx);
    return;
  }

  if (op.op !== "table.batch_patch") return;

  const desired = itemDesired(op.items[0]?.diffs ?? [], override);
  const textPatch = pickText(desired);
  const enabled = typeof desired.enabled === "boolean" ? desired.enabled : undefined;
  const timeDimension = typeof desired.timeDimension === "string" ? desired.timeDimension : undefined;

  for (const it of items) {
    const id = objectIdOfItem(it.itemId);
    const cur = ctx.tables.get(id);
    if (!cur) throw new GovernError(404, `表 ${it.tableName} 已不存在`);
    const itemValues = itemDesired(it.diffs, override);
    for (const d of it.diffs) {
      snapshots.push({
        entityType: "object",
        entityId: id,
        column: objectColumn(d.field),
        before: d.before,
        after: itemValues[d.field] ?? d.after,
      });
    }
    if (Object.keys(textPatch).length > 0) {
      await updateTablePatch(id, textPatch, user, auditMeta, { handle: tx, current: cur });
    }
    if (timeDimension !== undefined) {
      await setTimeDimension(id, timeDimension, user, auditMeta, { handle: tx, current: cur, columnNames: ctx.columnNames.get(id) });
    }
    if (enabled !== undefined) {
      await setTableRecallEnabled(id, enabled, user, auditMeta, { handle: tx, current: cur });
    }
  }
};

/* ------------------------------------------------------------------ revert / snapshot */

export const revertTable: RevertFn = async (s, ctx, tx, user, auditMeta) => {
  if (s.entityType !== "object") return undefined;

  if (s.column === "domain_id") {
    await setTableDomain(s.entityId, String(s.before ?? ""), user, auditMeta, { handle: tx, current: ctx.tables.get(s.entityId) });
    return 1;
  }

  const field = objectFieldOfColumn(s.column);
  const cur = ctx.tables.get(s.entityId);
  if (field === "defaultFilter") {
    await setDefaultFilter(s.entityId, null, user, auditMeta, {
      handle: tx,
      current: cur,
      prevalidatedTree: parseConditionTree(s.before),
    });
    return 1;
  }
  if (field === "grain") {
    await setGrain(s.entityId, { grain: parseGrainKeys(String(s.before ?? "")) }, user, auditMeta, {
      handle: tx,
      current: cur,
      skipColumnValidation: true,
    });
    return 1;
  }
  if (field === "grainNote") {
    await setGrain(s.entityId, { grainNote: String(s.before ?? "") }, user, auditMeta, { handle: tx, current: cur });
    return 1;
  }
  if (field === "enabled") {
    await setTableRecallEnabled(s.entityId, s.before === true || s.before === 1, user, auditMeta, { handle: tx, current: cur });
    return 1;
  }
  if (field === "timeDimension") {
    await setTimeDimension(s.entityId, String(s.before ?? ""), user, auditMeta, { handle: tx, current: cur });
    return 1;
  }
  await updateTablePatch(s.entityId, { [field]: restoreValue(field, s.before) } as never, user, auditMeta, {
    handle: tx,
    current: cur,
  });
  return 1;
};

export const readTableSnapshot: ReadSnapshotFn = async (s) => {
  if (s.entityType !== "object") return undefined;
  const row = await getTable(s.entityId);
  if (!row) return null;
  const field = objectFieldOfColumn(s.column);
  const raw = (row as unknown as Record<string, unknown>)[field];
  if (field === "enabled" || field === "certified") return raw === 1;
  if (field === "aliases" || field === "keywords") return parseJson<string[]>(String(raw ?? ""), []);
  return raw as PatchValue;
};

export const tableExpanders: Record<string, ExpandFn> = {
  "table.batch_patch": expandTableOp,
  "table.set_domain": expandTableOp,
  "table.set_default_filter": expandTableOp,
  "table.set_grain": expandTableOp,
};
export const tableTargetAppliers: Record<string, ApplyTargetFn> = {
  "table.set_default_filter": applyTableTarget,
  "table.set_grain": applyTableTarget,
};
export const tableItemAppliers: Record<string, ApplyItemsFn> = {
  "table.batch_patch": applyTableItems,
  "table.set_domain": applyTableItems,
};
export const tableReverts: RevertFn[] = [revertTable];
export const tableReaders: ReadSnapshotFn[] = [readTableSnapshot];
