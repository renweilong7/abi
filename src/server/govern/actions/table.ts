/** 表级 action：update_metadata / set_domain / set_time_dimension / set_recall */
import { inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { objects } from "@/server/db/schema";
import { parseJson } from "@/lib/utils";
import { GovernError } from "@/server/govern/audit-meta";
import { loadColumnsOfObjects } from "@/server/fields/read";
import {
  getTable,
  setTableDomain,
  setTableRecallEnabled,
  setTimeDimension,
  updateTablePatch,
} from "@/server/govern/catalog-write";
import { assignTablesToDomain, getDomain } from "@/server/govern/domains";
import { scanTableConflicts, type Conflict } from "@/server/govern/conflicts";
import type { PatchValue, ProposalItem, RawProposalOp } from "@/server/govern/proposal-types";
import type { ApplyItemsFn, ExpandFn, RevertFn, ReadSnapshotFn } from "./context";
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
};
export const tableItemAppliers: Record<string, ApplyItemsFn> = {
  "table.batch_patch": applyTableItems,
  "table.set_domain": applyTableItems,
};
export const tableReverts: RevertFn[] = [revertTable];
export const tableReaders: ReadSnapshotFn[] = [readTableSnapshot];
