/**
 * 治理提案服务：生成 / 预览 / 应用 / 回滚
 *
 * 设计文档：docs/ai-governance-design.md §6.2（生成）与 §7（执行与回滚）
 *
 * 三条不可让步的规则：
 *
 *   1. **提案 ≠ 执行**。`createProposal` 只写 `status = "pending"` 的行，
 *      任何资产表（domains / objects / fields / datasources）零改动。
 *   2. **写逻辑单一来源**。apply / revert 只调 `server/govern/{domains,catalog-write}.ts`
 *      里的函数 —— 与前端表单走同一套校验、归一与审计。这里不写任何 `db.update(objects)`。
 *   3. **快照在 apply 时才采集**。生成提案到点确认之间可能隔很久，期间别人改过的值
 *      不该被「回滚成提案生成时的样子」——那不是撤销这次变更，是撤销别人的变更。
 *
 * 状态机与抢占（每个转换都靠条件 UPDATE，天然防双击）：
 *
 *   pending --(UPDATE … SET status='applying' WHERE status='pending')--> applying
 *   applying --成功--> applied（写快照 + 审计）   applying --失败--> pending（写 errorMessage）
 *   applied  --(SET status='reverting' … 不存在：revert 用 applied→reverted 的条件 UPDATE)--> reverted
 */
import { db } from "@/server/db";
import {
  datasources,
  fields,
  governanceProposals,
  objects,
} from "@/server/db/schema";
import { and, desc, eq, inArray } from "drizzle-orm";
import { newId, nowSeconds, parseJson } from "@/lib/utils";
import type { SessionUser } from "@/server/auth";
import { can } from "@/server/auth";
import type { GovernError as GovernErrorType } from "./audit-meta";
import { GovernError, type DbHandle } from "./audit-meta";
import {
  assignTablesToDomain,
  createDomain,
  deleteDomain,
  getDomain,
  loadDomainTables,
  loadDomainsByIds,
  setDatasourceDefaultDomain,
  updateDomain,
  type DomainRow,
} from "./domains";
import {
  getFieldByColumnId,
  getTable,
  loadFieldsByIds,
  loadTablesByIds,
  setTableRecallEnabled,
  setTableDomain,
  setTimeDimension,
  updateColumns,
  updateTablePatch,
  type FieldRow,
  type TableRow,
} from "./catalog-write";
import { scanColumnConflicts, scanTableConflicts, CONFLICT_RULE_TEXT, type Conflict } from "./conflicts";
import type {
  PatchDiff,
  PatchValue,
  ProposalItem,
  ProposalOp,
  ProposalPatch,
  ProposalPreview,
  ProposalSnapshot,
  ProposalStatus,
  ProposalUserEdits,
  ProposalView,
  ProposeGovernanceInput,
  RawProposalOp,
} from "./proposal-types";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { fieldIdOfColumn } from "@/server/fields/sync";

/* ------------------------------------------------------------------ 读 */

type ProposalRow = typeof governanceProposals.$inferSelect;

function hydrate(row: ProposalRow): {
  operations: ProposalOp[];
  preview: ProposalPreview;
  snapshots: ProposalSnapshot[];
  userEdits: ProposalUserEdits;
  view: (opts: { user: SessionUser }) => ProposalView;
} {
  const operations = parseJson<ProposalOp[]>(row.operationsJson, []);
  const preview = parseJson<ProposalPreview>(row.previewJson, emptyPreview());
  const snapshots = parseJson<ProposalSnapshot[]>(row.beforeSnapshotJson, []);
  const userEdits = parseJson<ProposalUserEdits>(row.userEditsJson, {});
  return {
    operations,
    preview,
    snapshots,
    userEdits,
    view: ({ user }) => toView(row, operations, preview, userEdits, user),
  };
}

/** 把数据库行投影成前端 / 工具的视图（不含快照：审批人不需要看历史值） */
function toView(
  row: ProposalRow,
  operations: ProposalOp[],
  preview: ProposalPreview,
  userEdits: ProposalUserEdits,
  user: SessionUser,
): ProposalView {
  return {
    id: row.id,
    conversationId: row.conversationId,
    turnId: row.turnId,
    title: row.title,
    summary: row.summary,
    status: row.status as ProposalStatus,
    operations,
    preview,
    userEdits,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    revertedAt: row.revertedAt,
    canApprove: canApprove(user, row),
  };
}

/** 谁能审批 / 撤销：本人或管理员，且**当前仍具备** `catalog:write`（防止提案生成后权限被收回） */
function canApprove(user: SessionUser, row: { userId: string }): boolean {
  if (!can(user, "catalog:write")) return false;
  return row.userId === user.id || user.isAdmin;
}

function emptyPreview(): ProposalPreview {
  return { headline: "", counts: { tables: 0, columns: 0, domains: 0, datasources: 0 }, conflictCount: 0, skippedAlreadyMatchedCount: 0, warnings: [] };
}

export async function getProposalRow(id: string): Promise<ProposalRow | null> {
  const [row] = await db.select().from(governanceProposals).where(eq(governanceProposals.id, id)).limit(1);
  return row ?? null;
}

export async function getProposalView(id: string, user: SessionUser): Promise<ProposalView | null> {
  const row = await getProposalRow(id);
  if (!row) return null;
  // 读也要校验归属：提案里有表名、字段名乃至业务边界描述，不该跨用户泄露
  if (row.userId !== user.id && !user.isAdmin) return null;
  return hydrate(row).view({ user });
}

/** 一个会话里的全部提案（历史对话回放时按轮次挂到卡片上） */
export async function listProposalsOfConversation(conversationId: string, user: SessionUser): Promise<ProposalView[]> {
  const rows = await db
    .select()
    .from(governanceProposals)
    .where(eq(governanceProposals.conversationId, conversationId))
    .orderBy(desc(governanceProposals.createdAt));
  return rows.filter((r) => r.userId === user.id || user.isAdmin).map((r) => hydrate(r).view({ user }));
}

/* ------------------------------------------------------------------ 生成：展开 + 幂等剔除 + 冲突扫描 */

export type ExpandedProposal = {
  operations: ProposalOp[];
  preview: ProposalPreview;
  /** 没有任何有效变更：调用方直接告诉模型「无需修改」，不建卡片 */
  empty: boolean;
};

/**
 * 把模型给的「语法糖」展开成审批人能逐行看的清单。
 *
 * 展开时顺带做完三件事（设计文档 §6.2 第 2、3 步）：
 *   - 存在性与可见性校验（**幂等剔除**：已经是目标值的进 `skippedAlreadyMatched`）
 *   - 依赖冲突扫描（命中的项挂 `conflict`，前端据此默认不勾选）
 *   - 影响面摘要（卡片顶部那句话）
 *
 * 这里是**只读**的：不写任何资产表。真正的写在 `applyProposal`。
 */
export async function expandProposal(raw: ProposeGovernanceInput): Promise<ExpandedProposal> {
  const operations: ProposalOp[] = [];
  const warnings: string[] = [];
  const counts = { tables: 0, columns: 0, domains: 0, datasources: 0 };
  let conflictCount = 0;
  let skipped = 0;
  /** 影响面分段描述，如「停用 73 个字段」「2 个域」 */
  const parts: string[] = [];

  for (let opIndex = 0; opIndex < raw.operations.length; opIndex++) {
    const op = raw.operations[opIndex];
    const expanded = await expandOne(opIndex, op);
    operations.push(expanded.op);
    if (expanded.warnings?.length) warnings.push(...expanded.warnings);
    skipped += expanded.op.skippedAlreadyMatched;
    for (const it of expanded.op.items) {
      if (it.conflict) conflictCount++;
    }
    counts.tables += expanded.op.items.length && (op.op === "table.batch_patch" || op.op === "domain.assign_tables") ? expanded.op.items.length : 0;
    counts.columns += op.op === "column.batch_patch" ? expanded.op.items.length : 0;
    counts.domains += op.op === "domain.create" || op.op === "domain.update" ? 1 : 0;
    counts.datasources += op.op === "domain.set_datasource_default" ? 1 : 0;
    if (expanded.op.items.length > 0 || (expanded.op.target?.diffs.length ?? 0) > 0) parts.push(expanded.op.label);
  }

  if (conflictCount > 0) {
    warnings.push(`${conflictCount} 项存在依赖引用冲突，已标黄并**默认不勾选**；请逐条核对后决定是否纳入`);
  }

  /**
   * 「有变更」的计数必须把**域级操作**算进来。
   *
   * 域级操作（domain.create / update / set_datasource_default）没有明细行 ——
   * 它本身就是一行。只看 `items.length` 会把「完善业务域说明」判成空提案，
   * 而那正是设计文档 §9 场景 A 的核心用法。判据统一为「target 有 diff」。
   */
  const effectiveCount =
    operations.reduce((n, o) => n + o.items.length, 0) +
    operations.filter((o) => o.items.length === 0 && (o.target?.diffs.length ?? 0) > 0).length;
  const headline = buildHeadline(parts, effectiveCount, skipped);
  return {
    operations,
    preview: {
      headline,
      counts,
      conflictCount,
      skippedAlreadyMatchedCount: skipped,
      warnings,
    },
    empty: effectiveCount === 0,
  };
}

/** 展开单个操作 */
async function expandOne(opIndex: number, op: RawProposalOp): Promise<{ op: ProposalOp; warnings?: string[] }> {
  switch (op.op) {
    case "domain.create": {
      // 域还没建：before 全为空（卡片上「新建」是自然表达，不需要伪造 before）
      const after: Record<string, PatchValue> = {
        name: op.name,
        description: op.description ?? "",
        coreEntities: op.coreEntities ?? [],
        enabled: op.enabled !== false,
      };
      const softWarnings = domainTextWarnings(after);
      return {
        op: {
          opIndex,
          op: op.op,
          label: `新建业务域「${op.name}」`,
          target: {
            targetId: "",
            before: { name: "", description: "", coreEntities: [], enabled: true },
            after,
            diffs: diff(beforeOf({ name: "", description: "", coreEntities: [], enabled: true }, after), after),
          },
          items: [],
          skippedAlreadyMatched: 0,
        },
        warnings: softWarnings,
      };
    }

    case "domain.update": {
      const cur = await getDomain(op.domainId);
      if (!cur) throw new GovernError(404, `业务域不存在：${op.domainId}`);
      const before: Record<string, PatchValue> = {
        name: cur.name,
        description: cur.description,
        coreEntities: parseJson<string[]>(cur.coreEntities, []),
        enabled: cur.enabled === 1,
      };
      const after: Record<string, PatchValue> = { ...before };
      if (op.name !== undefined) after.name = op.name.trim();
      if (op.description !== undefined) after.description = op.description.trim();
      if (op.coreEntities !== undefined) after.coreEntities = cleanEntities(op.coreEntities);
      if (op.enabled !== undefined) after.enabled = op.enabled;
      const diffs = diff(before, after);
      return {
        op: {
          opIndex,
          op: op.op,
          label: diffs.length > 0 ? `完善业务域「${cur.name}」` : `业务域「${cur.name}」（无变化）`,
          target: { targetId: cur.id, before, after, diffs },
          // 域级操作不参与逐行反选：它就是一行，反选等于整条取消，交给「取消提案」更清楚
          items: [],
          skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        },
      };
    }

    case "domain.set_datasource_default": {
      const [ds] = await db.select().from(datasources).where(eq(datasources.id, op.datasourceId)).limit(1);
      if (!ds) throw new GovernError(404, `数据源不存在：${op.datasourceId}`);
      const next = (op.domainId ?? "").trim();
      if (next) await assertDomain(next);
      const before: Record<string, PatchValue> = { defaultDomainId: ds.defaultDomainId };
      const after: Record<string, PatchValue> = { defaultDomainId: next };
      const diffs = diff(before, after);
      const dom = next ? await getDomain(next) : null;
      return {
        op: {
          opIndex,
          op: op.op,
          label: `${ds.name} 的默认业务域 → ${dom?.name ?? "无默认域"}`,
          target: { targetId: ds.id, before, after, diffs },
          items: [],
          skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        },
      };
    }

    case "domain.assign_tables": {
      const next = (op.domainId ?? "").trim();
      if (next) await assertDomain(next);
      const dom = next ? await getDomain(next) : null;
      const ids = [...new Set(op.objectIds)];
      const rows = await db
        .select({ id: objects.id, domainId: objects.domainId, schemaName: objects.schemaName, name: objects.name, datasourceId: objects.datasourceId })
        .from(objects)
        .where(inArray(objects.id, ids));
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
          diffs: [{ field: "domainId", before: r.domainId, after: next }],
        });
      }
      return {
        op: {
          opIndex,
          op: op.op,
          label: `${items.length} 张表归入业务域「${dom?.name ?? "未归类"}」`,
          items,
          skippedAlreadyMatched: matched,
        },
      };
    }

    case "table.batch_patch": {
      const ids = [...new Set(op.objectIds)];
      const rows = await db.select().from(objects).where(inArray(objects.id, ids));
      const missing = ids.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length > 0) throw new GovernError(404, `表不存在：${missing.slice(0, 5).join("、")}`);
      const dsNames = await loadDatasourceNames(rows.map((r) => r.datasourceId));

      // timeDimension 必须是本表字段：先批量校验，避免展开到一半才发现前 30 张表白算
      const colsPerTable = new Map<string, Set<string>>();
      if (op.patch.timeDimension) {
        for (const r of rows) {
          const cols = await loadColumnsOfObjects([r.id]);
          colsPerTable.set(r.id, new Set(cols.map((c) => c.name)));
        }
        const bad = rows.filter((r) => !colsPerTable.get(r.id)?.has(op.patch.timeDimension!));
        if (bad.length > 0) {
          throw new GovernError(
            400,
            `${bad.length} 张表没有字段 ${op.patch.timeDimension}：${bad.slice(0, 3).map((b) => b.name).join("、")}${
              bad.length > 3 ? " 等" : ""
            }。timeDimension 必须是本表字段，请按表分别提交`,
          );
        }
      }
      if (op.patch.aliases && (op.patch.aliases?.length ?? 0) > 10) {
        throw new GovernError(400, "表别名最多 10 个");
      }
      if (op.patch.keywords && (op.patch.keywords?.length ?? 0) > 20) {
        throw new GovernError(400, "表关键词最多 20 个");
      }

      /**
       * **停用冲突扫描**：只有「移出问数召回」才需要看引用；
       * 改中文名 / 描述 / 别名不会让任何下游断掉，不该被误报成风险。
       */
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

    case "column.batch_patch": {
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

      /** 停用冲突扫描（与表级同一原则：只在「移出召回」时扫） */
      const conflicts = op.patch.enabled === false ? await scanColumnConflicts(ids) : new Map<string, Conflict>();

      /** 标签必须来自词表：这里先报错而不是静默剔除，避免提案与预期不符 */
      if (op.patch.tags && op.patch.tags.length > 0) {
        const { loadFieldTags } = await import("./field-assets");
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
    }
  }
}

/** 冲突行置顶（设计文档 §9 场景 B 第 4 步「将该行置顶且 defaultSelected=false」） */
function sortConflictsFirst(items: ProposalItem[]): ProposalItem[] {
  return [...items].sort((a, b) => Number(Boolean(b.conflict)) - Number(Boolean(a.conflict)));
}

function buildHeadline(parts: string[], effectiveCount: number, skipped: number): string {
  if (effectiveCount === 0) {
    return skipped > 0 ? `所有目标已是目标状态（${skipped} 项无需修改）` : "没有可执行的变更";
  }
  const head = parts.slice(0, 3).join("；");
  return `${head}（共 ${effectiveCount} 项）${skipped > 0 ? `，另有 ${skipped} 项本已满足目标值` : ""}`;
}

/* ------------------------------------------------------------------ 展开用的小工具 */

function tableBefore(r: typeof objects.$inferSelect): Record<string, PatchValue> {
  return {
    displayName: r.displayName,
    description: r.description,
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
  if (patch.aliases !== undefined) after.aliases = patch.aliases;
  if (patch.keywords !== undefined) after.keywords = patch.keywords;
  if (patch.certified !== undefined) after.certified = patch.certified;
  if (patch.enabled !== undefined) after.enabled = patch.enabled;
  if (patch.timeDimension !== undefined) after.timeDimension = patch.timeDimension.trim();
  return after;
}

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

/** 逐字段比对，只保留**真的变了**的字段（Diff 要干净：一键提案里 90% 的行只有一个字段变了） */
function diff(before: Record<string, PatchValue>, after: Record<string, PatchValue>): PatchDiff[] {
  const out: PatchDiff[] = [];
  for (const key of Object.keys(after)) {
    const b = before[key];
    const a = after[key];
    if (sameValue(b, a)) continue;
    out.push({ field: key, before: b ?? null, after: a ?? null });
  }
  return out;
}

function sameValue(a: PatchValue | undefined, b: PatchValue | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
  return false;
}

/** 保留 before 里没被 patch 覆盖的字段，便于 `diff` 做统一比较 */
function beforeOf(before: Record<string, PatchValue>, after: Record<string, PatchValue>): Record<string, PatchValue> {
  const out: Record<string, PatchValue> = {};
  for (const k of Object.keys(after)) out[k] = before[k] ?? null;
  return out;
}

function cleanEntities(list: string[]): string[] {
  return [...new Set(list.map((s) => s.trim()).filter(Boolean))].slice(0, 12);
}

function patchLabel(patch: Record<string, unknown>, isTable: boolean): string {
  const keys = Object.keys(patch);
  const names: Record<string, string> = {
    enabled: "是否纳入问数",
    displayName: "中文名",
    description: "描述",
    aliases: "别名",
    keywords: "关键词",
    certified: "认证状态",
    timeDimension: "时间维度",
    comment: "注释",
    semanticType: "语义类型",
    role: "角色",
    classification: "敏感级",
    tags: "标签",
  };
  const shown = keys.slice(0, 3).map((k) => names[k] ?? k).join("、");
  const more = keys.length > 3 ? " 等" : "";
  if (isTable && keys.length === 1 && keys[0] === "enabled") return " 移出问数召回";
  if (!isTable && keys.length === 1 && keys[0] === "enabled") return " 取消召回";
  return ` 更新 ${shown}${more}`;
}

async function loadDatasourceNames(ids: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const rows = await db.select({ id: datasources.id, name: datasources.name }).from(datasources).where(inArray(datasources.id, uniq));
  return new Map(rows.map((d) => [d.id, d.name]));
}

async function assertDomain(domainId: string): Promise<void> {
  const d = await getDomain(domainId);
  if (!d) throw new GovernError(404, `业务域不存在：${domainId}`);
}

/**
 * 域文本的软性检查：不阻止提交，只在预览里提醒。
 *
 * 域说明的价值全在边界上（「做什么 /【不含】什么」），一句话的空说明对模型几乎没有用；
 * 但这毕竟是内容质量问题，不该让一次批量提案整个失败 —— 所以是 warning 不是 error。
 */
function domainTextWarnings(after: Record<string, PatchValue>): string[] {
  const w: string[] = [];
  const desc = String(after.description ?? "");
  if (!desc.trim()) w.push("域说明为空：模型只能看到一个域名，建议写清做什么与【不含】什么");
  else if (!desc.includes("不含")) w.push("域说明里没有【不含】边界：相邻域的数据容易被误算进来");
  if ((after.coreEntities as string[]).length === 0) w.push("没有核心实体：「这个域在谈什么」缺少抓手");
  return w;
}

/* ------------------------------------------------------------------ 落库 */

/** 生成并保存一份 pending 提案 */
export async function createProposal(params: {
  input: ProposeGovernanceInput;
  conversationId: string;
  turnId: string;
  user: SessionUser;
}): Promise<{ row: ProposalRow; expanded: ExpandedProposal }> {
  const expanded = await expandProposal(params.input);
  if (expanded.empty) throw new GovernError(400, "无需修改：所有目标已满足条件");

  const id = newId("prop");
  const row: ProposalRow = {
    id,
    conversationId: params.conversationId,
    turnId: params.turnId,
    userId: params.user.id,
    title: params.input.title.slice(0, 80),
    summary: params.input.summary.slice(0, 500),
    status: "pending",
    operationsJson: JSON.stringify(expanded.operations),
    previewJson: JSON.stringify(expanded.preview),
    beforeSnapshotJson: "[]",
    userEditsJson: "{}",
    errorMessage: "",
    createdAt: nowSeconds(),
    resolvedAt: null,
    revertedAt: null,
  };
  await db.insert(governanceProposals).values(row);
  return { row, expanded };
}

/* ------------------------------------------------------------------ 审批：apply / reject / revert */

export type ApplyOptions = {
  /** 用户反选掉的行（`ProposalItem.itemId`） */
  excludedItemIds?: string[];
  /** 卡内微调：键是 `opIndex`（字符串），值是要覆盖的字段 */
  overrides?: Record<string, ProposalPatch>;
};

export type ApplyResult = {
  proposalId: string;
  status: "applied";
  appliedCount: number;
  skippedCount: number;
  conflictsIncluded: number;
};

/**
 * 应用提案：二次校验 → 抢占状态 → 事务内采集快照 + 应用变更 → 写审计 → 标 applied。
 *
 * **幂等**：`UPDATE … SET status='applying' WHERE id=? AND status='pending'` 抢占，
 * 双击提交时第二次抢不到，直接返回「已在处理中」而不是再执行一遍。
 *
 * **原子**：快照与变更在同一个事务里 —— 中途失败时资产表回滚、状态回 `pending`，
 * 不会留下「改了一半、快照只有前一半」的状态（那样 rollback 会覆盖别人的值）。
 */
export async function applyProposal(
  id: string,
  user: SessionUser,
  opts: ApplyOptions = {},
): Promise<ApplyResult> {
  const row = await getProposalRow(id);
  if (!row) throw new GovernError(404, "提案不存在");
  assertApprovable(user, row);
  if (row.status !== "pending") {
    throw new GovernError(409, row.status === "applied" ? "该提案已应用，如需回退请点「撤销」" : `该提案当前状态为 ${row.status}，无法应用`);
  }

  // 抢占：并发 / 双击时只有一个请求能把它从 pending 推到 applying
  const claimed = await db
    .update(governanceProposals)
    .set({ status: "applying" })
    .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "pending")))
    .returning({ id: governanceProposals.id });
  if (claimed.length === 0) throw new GovernError(409, "该提案正在被处理，请勿重复提交");

  const { operations } = hydrate(row);
  const excluded = new Set(opts.excludedItemIds ?? []);
  const overrides = opts.overrides ?? {};

  const snapshots: ProposalSnapshot[] = [];
  let appliedCount = 0;
  let skippedCount = 0;
  let conflictsIncluded = 0;

  try {
    /**
     * **先在事务外把要用到的行全部读好**。
     *
     * 为什么不能在校验里读：libsql 的事务从写语句开始才拿写锁，而连接上的普通读
     * 走的是另一条隐式事务 —— 在写事务进行中插入一条读，会得到 `SQLITE_BUSY: database is locked`。
     * 服务层函数因此都接受可选的「已知当前行」参数：事务内只写不读。
     */
    const ctx = await collectApplyContext(operations, excluded, overrides);

    const summary = await db.transaction(async (tx) => {
      for (const op of operations) {
        const ov = overrides[String(op.opIndex)] as Record<string, PatchValue> | undefined;
        // 域级操作没有明细节：整条要么执行、要么被用户排除（`op:<opIndex>`）
        if (op.items.length === 0) {
          if (excluded.has(`op:${op.opIndex}`)) {
            skippedCount++;
            continue;
          }
          const n = await applyTargetOperation(op, ov, ctx, snapshots, tx, user, id);
          appliedCount += n;
          continue;
        }
        const selected = op.items.filter((it) => !excluded.has(it.itemId));
        skippedCount += op.items.length - selected.length;
        conflictsIncluded += selected.filter((it) => it.conflict).length;
        if (selected.length === 0) continue;
        await applyItems(op, selected, ov, ctx, snapshots, tx, user, id);
        appliedCount += selected.length;
      }
      if (appliedCount === 0) throw new GovernError(400, "没有选中任何一项变更，提案未应用");
      return { appliedCount, skippedCount, conflictsIncluded };
    });

    // 事务提交之后才标 applied：中断在中间时状态仍是 applying，便于排查
    await db
      .update(governanceProposals)
      .set({
        status: "applied",
        beforeSnapshotJson: JSON.stringify(snapshots),
        userEditsJson: JSON.stringify({ excludedItemIds: [...excluded], overrides: overrides as never }),
        resolvedAt: nowSeconds(),
        errorMessage: "",
      })
      .where(eq(governanceProposals.id, id));

    return { proposalId: id, status: "applied", ...summary };
  } catch (e) {
    /**
     * 失败要把状态放回 pending（并记原因），否则提案卡会永远停在「应用失败」且不能再点。
     * 事务已回滚，资产表没有任何改动。
     */
    const gErr = e as GovernErrorType | Error;
    await db
      .update(governanceProposals)
      .set({ status: "pending", errorMessage: String(gErr.message ?? "应用失败").slice(0, 500) })
      .where(eq(governanceProposals.id, id));
    throw e;
  }
}

/**
 * 事务外预读：apply 要用到的每一行（表、字段、域、数据源的当前值）。
 *
 * 顺便做「生成提案之后目标被删了」的检查 —— 在事务外就明确报错，比写一半才发现更干净。
 */
type ApplyContext = {
  tables: Map<string, TableRow>;
  fields: Map<string, FieldRow>;
  domains: Map<string, DomainRow>;
  datasources: Map<string, typeof datasources.$inferSelect>;
  columnNames: Map<string, Set<string>>;
};

async function collectApplyContext(
  operations: ProposalOp[],
  excluded: Set<string>,
  overrides: Record<string, unknown>,
): Promise<ApplyContext> {
  const tableIds: string[] = [];
  const fieldIds: string[] = [];
  const domainIds: string[] = [];
  const datasourceIds: string[] = [];

  for (const op of operations) {
    if (op.items.length === 0) {
      if (excluded.has(`op:${op.opIndex}`)) continue;
      if (op.op === "domain.create") continue;
      if (op.op === "domain.update") domainIds.push(op.target!.targetId);
      if (op.op === "domain.set_datasource_default") datasourceIds.push(op.target!.targetId);
      continue;
    }
    const selected = op.items.filter((it) => !excluded.has(it.itemId));
    if (op.op === "column.batch_patch") {
      for (const it of selected) fieldIds.push(fieldIdOfColumn(columnIdOfItem(it.itemId)));
      // 标签词表在写之前要校验，但不读库里的行；这里只需字段行本身
    } else {
      for (const it of selected) tableIds.push(objectIdOfItem(it.itemId));
    }
  }
  // 字段所在的表也要读（快照与 timeDimension 校验要用列名）
  const fieldRows = await loadFieldsByIds(fieldIds);
  for (const f of fieldRows.values()) if (f.objectId) tableIds.push(f.objectId);

  const tables = await loadTablesByIds(tableIds);
  const domains = await loadDomainsByIds(domainIds);
  for (const id of domainIds) if (!domains.has(id)) throw new GovernError(404, `业务域已不存在：${id}`);

  const dsRows = datasourceIds.length
    ? await db.select().from(datasources).where(inArray(datasources.id, datasourceIds))
    : [];
  const dsMap = new Map(dsRows.map((d) => [d.id, d]));
  for (const id of datasourceIds) if (!dsMap.has(id)) throw new GovernError(404, `数据源已不存在：${id}`);

  /** 每张表有哪些列（timeDimension 校验用；一次取全，事务内不再读） */
  const columnNames = new Map<string, Set<string>>();
  const tablesNeedingColumns = operations
    .filter((op) => op.op === "table.batch_patch")
    .flatMap((op) => op.items.filter((it) => !excluded.has(it.itemId)).map((it) => objectIdOfItem(it.itemId)));
  if (tablesNeedingColumns.length > 0) {
    const views = await loadColumnsOfObjects([...new Set(tablesNeedingColumns)]);
    for (const c of views) {
      columnNames.set(c.objectId, (columnNames.get(c.objectId) ?? new Set()).add(c.name));
    }
  }
  void overrides;
  return { tables, fields: fieldRows, domains, datasources: dsMap, columnNames };
}

/** 域级 / 数据源级操作（一行即全部，无明细）。只写不读（行已由 `collectApplyContext` 读好）。 */
async function applyTargetOperation(
  op: ProposalOp,
  override: Record<string, PatchValue> | undefined,
  ctx: ApplyContext,
  snapshots: ProposalSnapshot[],
  tx: DbHandle,
  user: SessionUser,
  proposalId: string,
): Promise<number> {
  const after = { ...(op.target?.after ?? {}), ...(override ?? {}) } as Record<string, PatchValue>;
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "domain.create") {
    const created = await createDomain(
      {
        name: String(after.name ?? ""),
        description: String(after.description ?? ""),
        coreEntities: (after.coreEntities as string[]) ?? [],
        enabled: after.enabled !== false,
      },
      user,
      auditMeta,
      tx,
    );
    // 新建对象没有 before：撤销时它会被删掉（见 revertOne 的 `__created` 分支）
    snapshots.push({ entityType: "domain", entityId: created.id, column: "__created", before: null, after: created.key });
    return 1;
  }

  if (op.op === "domain.update") {
    const cur = ctx.domains.get(op.target!.targetId);
    if (!cur) throw new GovernError(404, "业务域已不存在（可能在生成提案后被删除）");
    const patch: { name?: string; description?: string; coreEntities?: string[]; enabled?: boolean } = {};
    if (after.name !== undefined && after.name !== op.target!.before.name) patch.name = String(after.name);
    if (after.description !== undefined && after.description !== op.target!.before.description) {
      patch.description = String(after.description);
    }
    if (after.coreEntities !== undefined) patch.coreEntities = cleanEntities(after.coreEntities as string[]);
    if (after.enabled !== undefined && after.enabled !== op.target!.before.enabled) patch.enabled = Boolean(after.enabled);
    if (Object.keys(patch).length === 0) return 0;

    for (const key of ["name", "description", "coreEntities", "enabled"] as const) {
      if (patch[key] === undefined) continue;
      snapshots.push({
        entityType: "domain",
        entityId: cur.id,
        column: domainColumn(key),
        before: op.target!.before[key] ?? null,
        after: patch[key] as PatchValue,
      });
    }
    // 卡内微调可能改动词条：`updateDomain` 会用同一套 cleanCoreEntities 归一，快照取值同源
    await updateDomain(cur.id, patch, user, auditMeta, { handle: tx, current: cur });
    return 1;
  }

  if (op.op === "domain.set_datasource_default") {
    const ds = ctx.datasources.get(op.target!.targetId);
    if (!ds) throw new GovernError(404, "数据源已不存在");
    const next = String(after.defaultDomainId ?? "");
    if (ds.defaultDomainId === next) return 0;
    snapshots.push({
      entityType: "datasource",
      entityId: ds.id,
      column: "default_domain_id",
      before: ds.defaultDomainId,
      after: next,
    });
    await setDatasourceDefaultDomain(ds.id, next, user, auditMeta, tx);
    return 1;
  }
  return 0;
}

/**
 * 批量明细行：逐类调用服务层（表级 / 字段级 / 归属）。
 *
 * 快照用的 after **必须来自将要写进库的那份值**（`itemDesired`），而不是原始提案：
 * 用户在卡片里改过描述、或某种归一会让值变样时两者会不同 ——
 * 用原始值做快照，撤销时就会把「用户改过的版本」判成冲突。
 */
async function applyItems(
  op: ProposalOp,
  items: ProposalItem[],
  override: Record<string, PatchValue> | undefined,
  ctx: ApplyContext,
  snapshots: ProposalSnapshot[],
  tx: DbHandle,
  user: SessionUser,
  proposalId: string,
): Promise<void> {
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "domain.assign_tables") {
    const domainId = String(items[0].diffs.find((d) => d.field === "domainId")?.after ?? "");
    for (const it of items) {
      const id = objectIdOfItem(it.itemId);
      const before = it.diffs.find((d) => d.field === "domainId")?.before ?? "";
      snapshots.push({ entityType: "object", entityId: id, column: "domain_id", before: String(before), after: domainId });
    }
    await assignTablesToDomain(
      domainId,
      items.map((it) => objectIdOfItem(it.itemId)),
      user,
      auditMeta,
      tx,
    );
    return;
  }

  if (op.op === "table.batch_patch") {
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
      // 文本类 / 时间维度 / 是否纳入问数各走各的服务函数：三者的校验与审计都只有一份
      if (Object.keys(textPatch).length > 0) {
        await updateTablePatch(id, textPatch, user, auditMeta, { handle: tx, current: cur });
      }
      if (timeDimension !== undefined) {
        await setTimeDimension(id, timeDimension, user, auditMeta, {
          handle: tx,
          current: cur,
          columnNames: ctx.columnNames.get(id),
        });
      }
      if (enabled !== undefined) {
        await setTableRecallEnabled(id, enabled, user, auditMeta, { handle: tx, current: cur });
      }
    }
    return;
  }

  if (op.op === "column.batch_patch") {
    const patch = itemDesired(op.items[0]?.diffs ?? [], override) as ColumnPatchLike;
    for (const it of items) {
      const fieldId = fieldIdOfColumn(columnIdOfItem(it.itemId));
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
    await updateColumns(
      items.map((it) => columnIdOfItem(it.itemId)),
      patch,
      user,
      auditMeta,
      { handle: tx, current: ctx.fields },
    );
    return;
  }
}

/** 合成一次写入的字段值：以 item 的 after 为底，叠加卡内微调（键与 `PatchDiff.field` 同名） */
function itemDesired(diffs: PatchDiff[], override: Record<string, PatchValue> | undefined): Record<string, PatchValue> {
  const out: Record<string, PatchValue> = {};
  for (const d of diffs) out[d.field] = d.after;
  return { ...out, ...(override ?? {}) };
}

type ColumnPatchLike = Parameters<typeof updateColumns>[1];

/** 取消提案 */
export async function rejectProposal(id: string, user: SessionUser, reason?: string): Promise<{ proposalId: string }> {
  const row = await getProposalRow(id);
  if (!row) throw new GovernError(404, "提案不存在");
  assertApprovable(user, row);
  if (row.status !== "pending") throw new GovernError(409, `该提案当前状态为 ${row.status}，无法取消`);
  const updated = await db
    .update(governanceProposals)
    .set({
      status: "rejected",
      resolvedAt: nowSeconds(),
      userEditsJson: reason ? JSON.stringify({ excludedItemIds: [], overrides: {}, reason }) : row.userEditsJson,
    })
    .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "pending")))
    .returning({ id: governanceProposals.id });
  if (updated.length === 0) throw new GovernError(409, "该提案状态已变化，请刷新后重试");
  return { proposalId: id };
}

export type RevertConflict = { item: string; expected: PatchValue; current: PatchValue };

/**
 * 整单撤销：按 `beforeSnapshotJson` 逐项恢复。
 *
 * **拒绝盲目覆盖**（设计文档 §7.1）：恢复前先比对「目标当前值是否仍等于当时的 after」。
 * 若被人或用别的流程改过，说明这次变更之后又发生了别的事，
 * 直接覆盖会把别人的修改一起吞掉 —— 这时返回 409 并列出冲突项，让用户自己去核对。
 */
export async function revertProposal(id: string, user: SessionUser): Promise<{ proposalId: string; reverted: number }> {
  const row = await getProposalRow(id);
  if (!row) throw new GovernError(404, "提案不存在");
  assertApprovable(user, row);
  if (row.status !== "applied") throw new GovernError(409, `只有已应用的提案才能撤销（当前 ${row.status}）`);

  const claimed = await db
    .update(governanceProposals)
    .set({ status: "applying" })
    .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "applied")))
    .returning({ id: governanceProposals.id });
  if (claimed.length === 0) throw new GovernError(409, "该提案正在被处理，请勿重复提交");

  const { snapshots } = hydrate(row);
  try {
    /**
     * 冲突检测与恢复前预读都在**事务外**完成（同 apply 的理由：事务内只写不读）。
     * 冲突是「预期值变了」——读到的就是那一刻的真实值，正是我们要判断的东西。
     */
    const conflicts = await findRevertConflicts(snapshots);
    if (conflicts.length > 0) throw new RevertConflictError(conflicts);
    const ctx = await collectRevertContext(snapshots);

    const reverted = await db.transaction(async (tx) => {
      let n = 0;
      const auditMeta = { source: "ai_revert" as const, proposalId: id };
      // 逆序恢复：同一对象多列时最后写的先回，便于阅读
      for (const snap of [...snapshots].reverse()) {
        n += await revertOne(snap, ctx, tx, user, auditMeta);
      }
      return n;
    });
    await db
      .update(governanceProposals)
      .set({ status: "reverted", revertedAt: nowSeconds(), resolvedAt: nowSeconds() })
      .where(eq(governanceProposals.id, id));
    return { proposalId: id, reverted };
  } catch (e) {
    // 冲突或中途失败：状态放回 applied（资产未变），把原因写进卡片
    await db
      .update(governanceProposals)
      .set({ status: "applied", errorMessage: String((e as Error).message ?? "撤销失败").slice(0, 500) })
      .where(eq(governanceProposals.id, id));
    throw e;
  }
}

/** 撤销时的冲突：409，带上冲突项供前端展示 */
export class RevertConflictError extends Error {
  constructor(readonly conflicts: RevertConflict[]) {
    super(
      `目标对象在本次变更后被修改过，拒绝覆盖：${conflicts
        .slice(0, 5)
        .map((c) => c.item)
        .join("、")}。请先在对应页面核对当前值。`,
    );
    this.name = "RevertConflictError";
  }
}

async function findRevertConflicts(snapshots: ProposalSnapshot[]): Promise<RevertConflict[]> {
  const out: RevertConflict[] = [];
  for (const s of snapshots) {
    const current = await readSnapshotValue(s);
    // 新建的对象（before = null）在撤销时要删掉，不看当前值
    if (s.column === "__created") continue;
    if (!sameValue(current, s.after)) {
      out.push({ item: `${s.entityType}:${s.entityId}.${s.column}`, expected: s.after, current });
    }
  }
  return out;
}

/** 撤销时需要的行：同样在事务外读好 */
type RevertContext = {
  tables: Map<string, TableRow>;
  fields: Map<string, FieldRow>;
  domains: Map<string, DomainRow>;
};

async function collectRevertContext(snapshots: ProposalSnapshot[]): Promise<RevertContext> {
  const objectIds = snapshots.filter((s) => s.entityType === "object").map((s) => s.entityId);
  const fieldIds = snapshots.filter((s) => s.entityType === "field").map((s) => s.entityId);
  const domainIds = snapshots.filter((s) => s.entityType === "domain" && s.column !== "__created").map((s) => s.entityId);
  return {
    tables: await loadTablesByIds(objectIds),
    fields: await loadFieldsByIds(fieldIds),
    domains: await loadDomainsByIds(domainIds),
  };
}

async function revertOne(
  s: ProposalSnapshot,
  ctx: RevertContext,
  tx: DbHandle,
  user: SessionUser,
  auditMeta: { source: "ai_revert"; proposalId: string },
): Promise<number> {
  if (s.entityType === "object" && s.column === "domain_id") {
    await setTableDomain(s.entityId, String(s.before ?? ""), user, auditMeta, {
      handle: tx,
      current: ctx.tables.get(s.entityId),
    });
    return 1;
  }
  if (s.entityType === "object") {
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
  }
  if (s.entityType === "field") {
    const key = fieldFieldOfColumn(s.column);
    await updateColumns([columnIdOfFieldId(s.entityId)], { [key]: restoreValue(key, s.before) } as never, user, auditMeta, {
      handle: tx,
      current: ctx.fields,
    });
    return 1;
  }
  if (s.entityType === "datasource") {
    await setDatasourceDefaultDomain(s.entityId, String(s.before ?? ""), user, auditMeta, tx);
    return 1;
  }
  if (s.entityType === "domain") {
    if (s.column === "__created") {
      // 撤销「新建」：把域删掉（引用它的表随之转未归类，见 deleteDomain）
      await deleteDomain(s.entityId, user, auditMeta, tx);
      return 1;
    }
    const key = domainFieldOfColumn(s.column);
    await updateDomain(s.entityId, { [key]: restoreValue(key, s.before) } as never, user, auditMeta, {
      handle: tx,
      current: ctx.domains.get(s.entityId),
    });
    return 1;
  }
  return 0;
}

/** 读一个快照指向的当前值（用于撤销前的冲突检测） */
async function readSnapshotValue(s: ProposalSnapshot): Promise<PatchValue> {
  if (s.entityType === "object") {
    const row = await getTable(s.entityId);
    if (!row) return null;
    const field = objectFieldOfColumn(s.column);
    const raw = (row as unknown as Record<string, unknown>)[field];
    if (field === "enabled") return raw === 1;
    if (field === "certified") return raw === 1;
    if (field === "aliases" || field === "keywords") return parseJson<string[]>(String(raw ?? ""), []);
    return raw as PatchValue;
  }
  if (s.entityType === "field") {
    const row = await db.select().from(fields).where(eq(fields.id, s.entityId)).limit(1);
    if (row.length === 0) return null;
    const field = fieldFieldOfColumn(s.column);
    const raw = (row[0] as unknown as Record<string, unknown>)[field];
    if (field === "enabled") return raw === 1;
    if (field === "aliases" || field === "keywords" || field === "tags") return parseJson<string[]>(String(raw ?? ""), []);
    return raw as PatchValue;
  }
  if (s.entityType === "datasource") {
    const row = await db.select().from(datasources).where(eq(datasources.id, s.entityId)).limit(1);
    return row.length ? row[0].defaultDomainId : null;
  }
  if (s.entityType === "domain") {
    const row = await getDomain(s.entityId);
    if (!row) return null;
    const key = domainFieldOfColumn(s.column);
    const raw = (row as unknown as Record<string, unknown>)[key];
    if (key === "enabled") return raw === 1;
    if (key === "coreEntities") return parseJson<string[]>(String(raw ?? ""), []);
    return raw as PatchValue;
  }
  return null;
}

/* ------------------------------------------------------------------ 列名 / 字段名映射 */

/** `PatchDiff.field` 用驼峰的（给人看），快照里用真实的库列名（给 db 用） */
const OBJECT_COLUMN: Record<string, string> = {
  displayName: "display_name",
  description: "description",
  aliases: "aliases",
  keywords: "keywords",
  certified: "certified",
  enabled: "enabled",
  timeDimension: "time_dimension",
  domainId: "domain_id",
};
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
const DOMAIN_COLUMN: Record<string, string> = {
  name: "name",
  description: "description",
  coreEntities: "core_entities",
  enabled: "enabled",
};

function objectColumn(field: string): string {
  return OBJECT_COLUMN[field] ?? field;
}
function objectFieldOfColumn(column: string): string {
  return Object.entries(OBJECT_COLUMN).find(([, v]) => v === column)?.[0] ?? column;
}
function fieldColumn(field: string): string {
  return FIELD_COLUMN[field] ?? field;
}
function fieldFieldOfColumn(column: string): string {
  return Object.entries(FIELD_COLUMN).find(([, v]) => v === column)?.[0] ?? column;
}
function domainColumn(field: string): string {
  return DOMAIN_COLUMN[field] ?? field;
}
function domainFieldOfColumn(column: string): string {
  return Object.entries(DOMAIN_COLUMN).find(([, v]) => v === column)?.[0] ?? column;
}

/** 快照里的 before 是「库里存的形状」（0/1、JSON 字符串），写回前转成人能用的值 */
function restoreValue(field: string, value: PatchValue): PatchValue {
  if (field === "aliases" || field === "keywords") {
    return Array.isArray(value) ? value : parseJson<string[]>(String(value ?? ""), []);
  }
  return value;
}

function objectIdOfItem(itemId: string): string {
  const i = itemId.indexOf(":");
  return itemId.slice(i + 1);
}
function columnIdOfItem(itemId: string): string {
  return objectIdOfItem(itemId);
}
function columnIdOfFieldId(fieldId: string): string {
  return fieldId.replace(/^fld_/, "");
}

/** 从操作里还原出「要写什么」（叠加用户在卡内的微调） */
/** 每一项的 after 值（同一操作里所有项共享同一个 patch） */
function pickText(patch: Record<string, PatchValue>): {
  displayName?: string;
  description?: string;
  aliases?: string[];
  keywords?: string[];
  certified?: boolean;
} {
  const out: Record<string, unknown> = {};
  if (typeof patch.displayName === "string") out.displayName = patch.displayName;
  if (typeof patch.description === "string") out.description = patch.description;
  if (Array.isArray(patch.aliases)) out.aliases = patch.aliases;
  if (Array.isArray(patch.keywords)) out.keywords = patch.keywords;
  if (typeof patch.certified === "boolean") out.certified = patch.certified;
  return out as never;
}

/** 审批权限：本人或管理员，且当前仍有 `catalog:write`（防止提案生成后权限被收回） */
function assertApprovable(user: SessionUser, row: ProposalRow): void {
  if (!can(user, "catalog:write")) throw new GovernError(403, "没有治理写权限");
  if (row.userId !== user.id && !user.isAdmin) throw new GovernError(403, "只能审批自己创建的提案");
}

/* ------------------------------------------------------------------ 供工具层使用的小查询 */

/** 某会话下正在等待的那份提案（重连接口回放卡片用） */
export async function pendingProposalOf(conversationId: string): Promise<ProposalRow | null> {
  const [row] = await db
    .select()
    .from(governanceProposals)
    .where(and(eq(governanceProposals.conversationId, conversationId), eq(governanceProposals.status, "pending")))
    .orderBy(desc(governanceProposals.createdAt))
    .limit(1);
  return row ?? null;
}

export { CONFLICT_RULE_TEXT, loadDomainTables };
