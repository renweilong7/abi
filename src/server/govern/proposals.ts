/**
 * 治理提案服务：生成 / 预览 / 应用 / 回滚
 *
 * 设计文档：docs/ai-governance-design.md §6.2（生成）与 §7（执行与回滚）
 *
 * 三条不可让步的规则：
 *
 *   1. **提案 ≠ 执行**。`createProposal` 只写 `status = "pending"` 的行，
 *      任何资产表（domains / objects / fields / datasources）零改动。
 *   2. **写逻辑单一来源**。各资源的 expand / apply / revert 在 `server/govern/actions/<resource>.ts`，
 *      最终仍调到 `domains.ts` / `catalog-write.ts` / `tags.ts` / `business-definitions.ts`
 *      —— 与前端表单走同一套校验、归一与审计。这里只做编排，不写任何 `db.update(objects)`。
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
  businessDefinitions,
  datasources,
  domains,
  fields,
  fieldTags,
  governanceProposals,
  objects,
  semanticRelations,
} from "@/server/db/schema";
import { and, desc, eq, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { newId, nowSeconds, parseJson } from "@/lib/utils";
import type { SessionUser } from "@/server/auth";
import { can } from "@/server/auth";
import type { Permission } from "@/server/validation";
import type { GovernError as GovernErrorType } from "./audit-meta";
import { GovernError, type DbHandle } from "./audit-meta";
import { loadDomainTables, loadDomainsByIds } from "./domains";
import { loadFieldsByIds, loadTablesByIds } from "./catalog-write";
import { CONFLICT_RULE_TEXT } from "./conflicts";
import type {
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
import { MAX_OPS } from "./proposal-types";
import { tryApplyItems, tryApplyTarget, tryExpandAction, tryReadSnapshot, tryRevert } from "./actions";
import { RevertConflictError, type ApplyContext, type RevertConflict, type RevertContext } from "./actions/context";
import { columnIdOfItem, objectIdOfItem, sameValue } from "./actions/shared";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { fieldIdOfColumn } from "@/server/fields/sync";
import { loadTagUsage } from "./tags";
import { loadDefinitionDocument, type DefinitionDocument } from "./business-definitions";
import { loadRelationDocument, loadRelationDocuments, type RelationDocument } from "./relation-write";
import { parseCols, sameEdge } from "./relation-cols";

/* ------------------------------------------------------------------ 读 */

type ProposalRow = typeof governanceProposals.$inferSelect;

/**
 * 草稿行的 `operations_json` 形状。
 *
 * 草稿需要同时保留「原始 op」与「展开后的 op」：
 *   - 原始 op 用于提交时重新展开（卡内微调、幂等剔除都以提交时为准）；
 *   - 展开后的 op 用于草稿卡直接渲染，避免每次读都重跑一遍展开。
 *
 * 正式提案（pending 及之后）仍然是扁平的 `ProposalOp[]`，保持历史兼容。
 */
type DraftEnvelope = {
  __draft: true;
  raw: RawProposalOp[];
  expanded: ProposalOp[];
};

function isDraftEnvelope(x: unknown): x is DraftEnvelope {
  return Boolean(x && typeof x === "object" && (x as DraftEnvelope).__draft === true);
}

function hydrate(row: ProposalRow): {
  operations: ProposalOp[];
  preview: ProposalPreview;
  snapshots: ProposalSnapshot[];
  userEdits: ProposalUserEdits;
  view: (opts: { user: SessionUser }) => ProposalView;
} {
  const stored = parseJson<unknown>(row.operationsJson, []);
  const operations = isDraftEnvelope(stored) ? stored.expanded : (stored as ProposalOp[]);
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
    canApprove: canApprove(user, row, operations),
    canSubmit: canSubmit(user, row, operations),
  };
}

/**
 * 一份提案需要的权限：按操作推导，不单独存列。
 *
 * 业务口径走 `metric:write`（与治理页同一权限位），其余治理资产走 `catalog:write`。
 * 历史提案没有 `actionId`，按 `op` 前缀判断；未知 op 默认要求 `catalog:write`。
 */
function requiredPermissionsOf(operations: ProposalOp[]): Permission[] {
  const set = new Set<Permission>();
  for (const op of operations) {
    const id = op.actionId ?? op.op;
    if (id.startsWith("definition.")) set.add("metric:write");
    else set.add("catalog:write");
  }
  if (set.size === 0) set.add("catalog:write");
  return [...set];
}

function hasAll(user: SessionUser, perms: Permission[]): boolean {
  return perms.every((p) => can(user, p));
}

/** 删除类操作：只能管理员审批 / 提交 */
const DESTRUCTIVE_OPS = new Set(["domain.delete", "tag.delete", "definition.delete", "relation.delete"]);

function hasDestructive(operations: ProposalOp[]): boolean {
  return operations.some((op) => DESTRUCTIVE_OPS.has(op.actionId ?? op.op));
}

function canApprove(user: SessionUser, row: { userId: string; status?: string }, operations: ProposalOp[]): boolean {
  // 草稿还没有提交，不进入审批；提交后才有「确认应用 / 取消」
  if (row.status === "draft") return false;
  if (!hasAll(user, requiredPermissionsOf(operations))) return false;
  if (hasDestructive(operations) && !user.isAdmin) return false;
  return row.userId === user.id || user.isAdmin;
}

/** 草稿的提交权限：本人或管理员，且当前仍具备提案涉及的全部权限 */
function canSubmit(user: SessionUser, row: { userId: string; status?: string }, operations: ProposalOp[]): boolean {
  if (row.status !== "draft") return false;
  if (!hasAll(user, requiredPermissionsOf(operations))) return false;
  if (hasDestructive(operations) && !user.isAdmin) return false;
  return row.userId === user.id || user.isAdmin;
}

function emptyPreview(): ProposalPreview {
  return { headline: "", counts: { tables: 0, columns: 0, domains: 0, datasources: 0 }, conflictCount: 0, skippedAlreadyMatchedCount: 0, warnings: [] };
}

export async function getProposalRow(id: string, handle: DbHandle = db): Promise<ProposalRow | null> {
  const [row] = await handle.select().from(governanceProposals).where(eq(governanceProposals.id, id)).limit(1);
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
  const counts = { tables: 0, columns: 0, domains: 0, datasources: 0, tags: 0, definitions: 0 };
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
    counts.tables +=
      expanded.op.items.length &&
      (op.op === "table.batch_patch" || op.op === "table.set_domain" || op.op === "domain.assign_tables")
        ? expanded.op.items.length
        : 0;
    counts.columns += op.op === "column.batch_patch" || op.op === "column.set_tags" ? expanded.op.items.length : 0;
    counts.domains += op.op === "domain.create" || op.op === "domain.update" || op.op === "domain.delete" ? 1 : 0;
    counts.datasources += op.op === "domain.set_datasource_default" ? 1 : 0;
    counts.tags = (counts.tags ?? 0) + (op.op === "tag.create" || op.op === "tag.update" || op.op === "tag.delete" ? 1 : 0);
    counts.definitions = (counts.definitions ?? 0) + (op.op.startsWith("definition.") && expanded.op.target?.diffs.length ? 1 : 0);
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
  const expanded = await tryExpandAction(opIndex, op);
  if (!expanded) throw new GovernError(400, `未注册的治理操作：${op.op}`);
  return expanded;
}

function buildHeadline(parts: string[], effectiveCount: number, skipped: number): string {
  if (effectiveCount === 0) {
    return skipped > 0 ? `所有目标已是目标状态（${skipped} 项无需修改）` : "没有可执行的变更";
  }
  const head = parts.slice(0, 3).join("；");
  return `${head}（共 ${effectiveCount} 项）${skipped > 0 ? `，另有 ${skipped} 项本已满足目标值` : ""}`;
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

/* ------------------------------------------------------------------ 草稿：暂存 / 提交 / 丢弃 */

export type DraftStageResult =
  | { status: "staged"; draftId: string; preview: ProposalPreview; appended: boolean }
  | { status: "noop"; preview: ProposalPreview; message: string };

/** 当前轮次是否已有一份草稿 */
export async function getDraftRowOfTurn(
  conversationId: string,
  turnId: string,
  userId: string,
  handle: DbHandle = db,
): Promise<ProposalRow | null> {
  const [row] = await handle
    .select()
    .from(governanceProposals)
    .where(
      and(
        eq(governanceProposals.conversationId, conversationId),
        eq(governanceProposals.turnId, turnId),
        eq(governanceProposals.userId, userId),
        eq(governanceProposals.status, "draft"),
      ),
    )
    .orderBy(desc(governanceProposals.createdAt))
    .limit(1);
  return row ?? null;
}

function draftRawOps(row: ProposalRow): RawProposalOp[] {
  const stored = parseJson<unknown>(row.operationsJson, []);
  return isDraftEnvelope(stored) ? stored.raw : [];
}

function draftEnvelope(raw: RawProposalOp[], expanded: ProposalOp[]): string {
  return JSON.stringify({ __draft: true, raw, expanded } satisfies DraftEnvelope);
}

/**
 * 同一轮次 + 同一用户的草稿槽位串行化锁。
 *
 * 模型经常会**并行**发起多个 govern_* 工具调用。没有锁时，它们会同时
 * `SELECT` 到「还没有草稿」，于是各自 INSERT 一份草稿 —— 用户看到的就是十几张
 * 草稿卡片，并且后续 submit 只会提交其中一份，其它动作静默丢失。
 *
 * 锁必须放在同一个事务里：拿到锁之后再读草稿、追加、写回，事务提交时释放。
 * 用数据库 advisory lock 而不是进程内 Map，进程重启 / 多实例也能正确串行。
 */
function draftLockKey(conversationId: string, turnId: string, userId: string): [string, string] {
  return [`govern:draft:${conversationId}:${turnId}`, userId];
}

async function lockDraftSlot(
  tx: { execute: (query: SQLWrapper) => Promise<unknown> },
  conversationId: string,
  turnId: string,
  userId: string,
): Promise<void> {
  const [key, user] = draftLockKey(conversationId, turnId, userId);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${key}::text), hashtext(${user}::text))`,
  );
}

/**
 * 进程内的草稿写队列。
 *
 * 上面的数据库锁解决「多个进程/实例」的并发；但单个进程里如果同时开几十个
 * `db.transaction` 去等锁，连接池会被等待中的事务占满，而拿到锁的那个事务
 * 展开时还需要一条连接，反而死锁。这里先把进程内的草稿写操作排成一条队，
 * 保证同一时刻只有一个事务在跑；跨实例仍然由 advisory lock 串行。
 */
let draftMutationTail: Promise<void> = Promise.resolve();

async function withDraftMutation<T>(fn: () => Promise<T>): Promise<T> {
  const prev = draftMutationTail;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  draftMutationTail = prev.catch(() => {}).then(() => gate);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * 暂存一个原始操作。
 *
 * **只读**：展开、幂等剔除、冲突扫描都发生在 `expandProposal` 里，资产表零改动。
 * 同一轮次多次调用会追加到同一份草稿；目标已满足的追加不会改变草稿内容。
 */
export async function stageDraftOp(params: {
  conversationId: string;
  turnId: string;
  user: SessionUser;
  op: RawProposalOp;
}): Promise<DraftStageResult> {
  return withDraftMutation(() =>
    db.transaction(async (tx) => {
      await lockDraftSlot(tx, params.conversationId, params.turnId, params.user.id);
      const existing = await getDraftRowOfTurn(params.conversationId, params.turnId, params.user.id, tx);
      const prevRaw = existing ? draftRawOps(existing) : [];
      if (prevRaw.length >= MAX_OPS) {
        throw new GovernError(400, `一份提案最多 ${MAX_OPS} 组操作，请先提交当前草稿`);
      }

      const nextRaw = [...prevRaw, params.op];
      const expanded = await expandProposal({
        title: "草稿",
        summary: "草稿",
        operations: nextRaw,
      });

      if (expanded.empty) {
        return {
          status: "noop",
          preview: existing ? parseJson<ProposalPreview>(existing.previewJson, emptyPreview()) : expanded.preview,
          message: "这次操作的目标已经是目标状态，没有产生新的变更",
        };
      }

      if (existing) {
        const updated = await tx
          .update(governanceProposals)
          .set({
            operationsJson: draftEnvelope(nextRaw, expanded.operations),
            previewJson: JSON.stringify(expanded.preview),
          })
          .where(and(eq(governanceProposals.id, existing.id), eq(governanceProposals.status, "draft")))
          .returning({ id: governanceProposals.id });
        if (updated.length === 0) throw new GovernError(409, "草稿已被提交或丢弃，请重新暂存");
        return { status: "staged", draftId: existing.id, preview: expanded.preview, appended: true };
      }

      const id = newId("prop");
      const row: ProposalRow = {
        id,
        conversationId: params.conversationId,
        turnId: params.turnId,
        userId: params.user.id,
        title: "待提交的治理草稿",
        summary: "",
        status: "draft",
        operationsJson: draftEnvelope(nextRaw, expanded.operations),
        previewJson: JSON.stringify(expanded.preview),
        beforeSnapshotJson: "[]",
        userEditsJson: "{}",
        errorMessage: "",
        createdAt: nowSeconds(),
        resolvedAt: null,
        revertedAt: null,
      };
      await tx.insert(governanceProposals).values(row);
      return { status: "staged", draftId: id, preview: expanded.preview, appended: false };
    }),
  );
}

/** 冻结草稿 → pending。空草稿直接删掉并返回 empty，不生成卡片。 */
export async function submitDraft(
  id: string,
  user: SessionUser,
  input: { title: string; summary: string },
): Promise<{ row: ProposalRow; expanded: ExpandedProposal } | { empty: true; preview: ProposalPreview }> {
  const initial = await getProposalRow(id);
  if (!initial) throw new GovernError(404, "草稿不存在");

  return withDraftMutation(() =>
    db.transaction(async (tx) => {
      await lockDraftSlot(tx, initial.conversationId, initial.turnId, initial.userId);
      const row = await getProposalRow(id, tx);
      if (!row) throw new GovernError(404, "草稿不存在");
      assertDraftOwner(user, row);

      const raw = draftRawOps(row);
      if (raw.length === 0) {
        await tx.delete(governanceProposals).where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "draft")));
        return { empty: true as const, preview: emptyPreview() };
      }

      const expanded = await expandProposal({
        title: input.title,
        summary: input.summary,
        operations: raw,
      });
      if (expanded.empty) {
        await tx.delete(governanceProposals).where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "draft")));
        return { empty: true as const, preview: expanded.preview };
      }

      const updated = await tx
        .update(governanceProposals)
        .set({
          title: input.title.slice(0, 80),
          summary: input.summary.slice(0, 500),
          status: "pending",
          operationsJson: JSON.stringify(expanded.operations),
          previewJson: JSON.stringify(expanded.preview),
          errorMessage: "",
          resolvedAt: null,
        })
        .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "draft")))
        .returning();
      if (updated.length === 0) throw new GovernError(409, "草稿已被提交或丢弃，请刷新后重试");
      return { row: updated[0], expanded };
    }),
  );
}

/** 丢弃草稿（仅 draft 可删） */
export async function discardDraft(id: string, user: SessionUser): Promise<void> {
  const initial = await getProposalRow(id);
  if (!initial) throw new GovernError(404, "草稿不存在");

  await withDraftMutation(() =>
    db.transaction(async (tx) => {
      await lockDraftSlot(tx, initial.conversationId, initial.turnId, initial.userId);
      const row = await getProposalRow(id, tx);
      if (!row) throw new GovernError(404, "草稿不存在");
      assertDraftOwner(user, row);
      const deleted = await tx
        .delete(governanceProposals)
        .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "draft")))
        .returning({ id: governanceProposals.id });
      if (deleted.length === 0) throw new GovernError(409, "草稿已被提交，无法丢弃");
    }),
  );
}

function assertDraftOwner(user: SessionUser, row: ProposalRow): void {
  if (row.status !== "draft") throw new GovernError(409, `这份提案当前状态为 ${row.status}，不是草稿`);
  if (row.userId !== user.id && !user.isAdmin) throw new GovernError(403, "只能操作自己创建的草稿");
  // 草稿的权限按内容算：口径草稿只要 metric:write，不要求 catalog:write
  const ops = hydrate(row).operations;
  const required = requiredPermissionsOf(ops);
  const missing = required.filter((p) => !can(user, p));
  if (missing.length > 0) throw new GovernError(403, `没有权限：需要 ${missing.join("、")}`);
  if (hasDestructive(ops) && !user.isAdmin) throw new GovernError(403, "删除类提案只能由管理员提交");
}

/* ------------------------------------------------------------------ 审批：apply / reject / revert */

type ProposalOpResolution = {
  applied: Set<number>;
  rejected: Set<number>;
};

function opResolution(userEdits: ProposalUserEdits): ProposalOpResolution {
  return {
    applied: new Set(userEdits.appliedOpIndexes ?? []),
    rejected: new Set(userEdits.rejectedOpIndexes ?? []),
  };
}

function uniqueOpIndexes(indexes: number[] | undefined): number[] {
  return [...new Set((indexes ?? []).filter((n) => Number.isInteger(n)))];
}

/** 统计一组操作实际会应用的变更数：明细按行计，目标级动作按 1 个动作计 */
function countAppliedChanges(operations: ProposalOp[], excluded: Set<string>, applied: Set<number>): number {
  let n = 0;
  for (const op of operations) {
    if (!applied.has(op.opIndex)) continue;
    if (op.items.length > 0) n += op.items.filter((it) => !excluded.has(it.itemId)).length;
    else n += 1;
  }
  return n;
}

export type ApplyOptions = {
  /** 用户反选掉的行（`ProposalItem.itemId`） */
  excludedItemIds?: string[];
  /** 卡内微调：键是 `opIndex`（字符串），值是要覆盖的字段 */
  overrides?: Record<string, ProposalPatch>;
  /**
   * 只处理指定的动作。不传 = 处理这份提案里所有**尚未处理**的动作。
   * 前端现在是逐动作调用（每次传一个 opIndex）；不传的整单 apply 只留给旧客户端 / 测试。
   */
  opIndexes?: number[];
};

export type ApplyResult = {
  proposalId: string;
  /** 本次调用后的总体状态；还有动作未处理时仍是 pending */
  status: "pending" | "applied" | "rejected";
  /** 本次调用实际应用的变更数 */
  appliedCount: number;
  /** 整份提案累计已应用的变更数（用于收尾通知模型） */
  totalAppliedCount: number;
  /** 本次调用跳过的明细行数 */
  skippedCount: number;
  conflictsIncluded: number;
  /** 还未处理的动作数 */
  remainingCount: number;
};

/**
 * 应用提案：二次校验 → 抢占状态 → 事务内采集快照 + 应用变更 → 写审计。
 *
 * 支持**逐动作应用**：一次只应用一个（或指定的几个）op，其余动作继续 pending。
 * 全部动作都被处理（应用或取消）后，提案才进入最终状态 applied / rejected。
 *
 * **幂等**：`UPDATE … SET status='applying' WHERE id=? AND status='pending'` 抢占，
 * 双击 / 并发时第二次抢不到，直接返回「正在处理」而不是再执行一遍。
 *
 * **原子**：每个动作的快照与变更在同一个事务里；中途失败时资产表回滚、状态回 `pending`。
 */
export async function applyProposal(
  id: string,
  user: SessionUser,
  opts: ApplyOptions = {},
): Promise<ApplyResult> {
  const row = await getProposalRow(id);
  if (!row) throw new GovernError(404, "提案不存在");
  const { operations: allOperations, userEdits: initialEdits } = hydrate(row);
  assertApprovable(user, row, allOperations);
  if (row.status !== "pending") {
    throw new GovernError(409, row.status === "applied" ? "该提案已应用，如需回退请点「撤销」" : `该提案当前状态为 ${row.status}，无法应用`);
  }

  const requested = opts.opIndexes ? uniqueOpIndexes(opts.opIndexes) : null;
  const initialResolution = opResolution(initialEdits);
  const allIndexes = new Set(allOperations.map((op) => op.opIndex));
  if (requested) {
    if (requested.length === 0) throw new GovernError(400, "没有指定要应用的动作");
    for (const i of requested) {
      if (!allIndexes.has(i)) throw new GovernError(404, `动作不存在：${i}`);
      if (initialResolution.applied.has(i) || initialResolution.rejected.has(i)) {
        throw new GovernError(409, "该动作已处理，请刷新后重试");
      }
    }
  }
  const initialTargetIndexes = requested
    ? requested
    : allOperations
        .filter((op) => !initialResolution.applied.has(op.opIndex) && !initialResolution.rejected.has(op.opIndex))
        .map((op) => op.opIndex);
  if (initialTargetIndexes.length === 0) throw new GovernError(409, "这份提案没有待处理的动作");

  // 抢占：并发 / 双击时只有一个请求能把它从 pending 推到 applying
  const claimed = await db
    .update(governanceProposals)
    .set({ status: "applying" })
    .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "pending")))
    .returning({ id: governanceProposals.id });
  if (claimed.length === 0) throw new GovernError(409, "该提案正在被处理，请勿重复提交");

  try {
    // claim 之后重新读，拿到最新进度（上一个动作可能刚处理完）
    const fresh = await getProposalRow(id);
    if (!fresh) throw new GovernError(404, "提案不存在");
    const hydrated = hydrate(fresh);
    const operations = hydrated.operations;
    const resolution = opResolution(hydrated.userEdits);
    const targetIndexes = requested
      ? requested
      : operations
          .filter((op) => !resolution.applied.has(op.opIndex) && !resolution.rejected.has(op.opIndex))
          .map((op) => op.opIndex);
    if (requested) {
      for (const i of requested) {
        if (resolution.applied.has(i) || resolution.rejected.has(i)) {
          throw new GovernError(409, "该动作已处理，请刷新后重试");
        }
      }
    }
    const targetSet = new Set(targetIndexes);
    const targetOps = operations.filter((op) => targetSet.has(op.opIndex));
    if (targetOps.length === 0) throw new GovernError(409, "这份提案没有待处理的动作");

    const excluded = new Set(opts.excludedItemIds ?? hydrated.userEdits.excludedItemIds ?? []);
    const overrides = opts.overrides ?? hydrated.userEdits.overrides ?? {};
    const existingSnapshots = hydrated.snapshots;
    const nextApplied = new Set(resolution.applied);
    const nextRejected = new Set(resolution.rejected);
    const snapshots: ProposalSnapshot[] = [];
    let appliedCount = 0;
    let skippedCount = 0;
    let conflictsIncluded = 0;

    /**
     * **先在事务外把要用到的行全部读好**。
     *
     * 为什么不能在校验里读：libsql 的事务从写语句开始才拿写锁，而连接上的普通读
     * 走的是另一条隐式事务 —— 在写事务进行中插入一条读，会得到 `SQLITE_BUSY: database is locked`。
     * 服务层函数因此都接受可选的「已知当前行」参数：事务内只写不读。
     */
    const ctx = await collectApplyContext(targetOps, excluded, overrides);

    await db.transaction(async (tx) => {
      for (const op of targetOps) {
        const ov = overrides[String(op.opIndex)] as Record<string, PatchValue> | undefined;
        if (op.items.length === 0) {
          // 目标级操作没有明细：被 op:<opIndex> 排除视作明确跳过，否则整条应用
          if (excluded.has(`op:${op.opIndex}`)) {
            nextRejected.add(op.opIndex);
            skippedCount++;
            continue;
          }
          const n = await applyTargetOperation(op, ov, ctx, snapshots, tx, user, id);
          if (n <= 0) throw new GovernError(400, `这个动作没有可应用的变化：${op.label}`);
          nextApplied.add(op.opIndex);
          appliedCount += n;
          continue;
        }
        const selected = op.items.filter((it) => !excluded.has(it.itemId));
        skippedCount += op.items.length - selected.length;
        conflictsIncluded += selected.filter((it) => it.conflict).length;
        if (selected.length === 0) {
          nextRejected.add(op.opIndex);
          continue;
        }
        await applyItems(op, selected, ov, ctx, snapshots, tx, user, id);
        nextApplied.add(op.opIndex);
        appliedCount += selected.length;
      }
      if (appliedCount === 0) throw new GovernError(400, "没有选中任何一项变更，提案未应用");
    });

    const allResolved = operations.every(
      (op) => nextApplied.has(op.opIndex) || nextRejected.has(op.opIndex),
    );
    const anyApplied = nextApplied.size > 0;
    const finalStatus: ApplyResult["status"] = allResolved ? (anyApplied ? "applied" : "rejected") : "pending";
    const totalAppliedCount = countAppliedChanges(operations, excluded, nextApplied);
    const remainingCount = operations.length - nextApplied.size - nextRejected.size;
    const userEdits: ProposalUserEdits = {
      ...hydrated.userEdits,
      excludedItemIds: [...excluded],
      overrides: overrides as never,
      appliedOpIndexes: [...nextApplied],
      rejectedOpIndexes: [...nextRejected],
    };

    await db
      .update(governanceProposals)
      .set({
        status: finalStatus,
        beforeSnapshotJson: JSON.stringify([...existingSnapshots, ...snapshots]),
        userEditsJson: JSON.stringify(userEdits),
        resolvedAt: finalStatus === "pending" ? fresh.resolvedAt : nowSeconds(),
        errorMessage: "",
      })
      .where(eq(governanceProposals.id, id));

    return {
      proposalId: id,
      status: finalStatus,
      appliedCount,
      totalAppliedCount,
      skippedCount,
      conflictsIncluded,
      remainingCount,
    };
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

async function collectApplyContext(
  operations: ProposalOp[],
  excluded: Set<string>,
  overrides: Record<string, unknown>,
): Promise<ApplyContext> {
  const tableIds: string[] = [];
  const fieldIds: string[] = [];
  const domainIds: string[] = [];
  const datasourceIds: string[] = [];
  const tagIds: string[] = [];
  const definitionIds: string[] = [];
  const relationIds: string[] = [];

  for (const op of operations) {
    if (op.items.length === 0) {
      if (excluded.has(`op:${op.opIndex}`)) continue;
      if (op.op === "domain.create") continue;
      if (op.op === "domain.update" || op.op === "domain.delete") domainIds.push(op.target!.targetId);
      if (op.op === "domain.set_datasource_default") datasourceIds.push(op.target!.targetId);
      if (op.op === "table.set_default_filter" || op.op === "table.set_grain") tableIds.push(op.target!.targetId);
      if (op.op === "tag.update" || op.op === "tag.delete") tagIds.push(op.target!.targetId);
      if (op.op === "definition.update" || op.op === "definition.set_status" || op.op === "definition.delete") {
        definitionIds.push(op.target!.targetId);
      }
      if (
        op.op === "relation.update" ||
        op.op === "relation.toggle" ||
        op.op === "relation.declare_lookup" ||
        op.op === "relation.revoke_lookup" ||
        op.op === "relation.delete"
      ) {
        relationIds.push(op.target!.targetId);
      }
      continue;
    }
    const selected = op.items.filter((it) => !excluded.has(it.itemId));
    if (op.op === "column.batch_patch" || op.op === "column.set_tags") {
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

  const tagRows = tagIds.length ? await db.select().from(fieldTags).where(inArray(fieldTags.id, tagIds)) : [];
  const tagMap = new Map(tagRows.map((t) => [t.id, t]));
  const tagCount = (await db.select({ id: fieldTags.id }).from(fieldTags)).length;
  for (const id of tagIds) if (!tagMap.has(id)) throw new GovernError(404, `标签已不存在：${id}`);

  const definitionMap = new Map<string, DefinitionDocument>();
  for (const id of definitionIds) {
    const doc = await loadDefinitionDocument(id);
    if (!doc) throw new GovernError(404, `业务口径已不存在：${id}`);
    definitionMap.set(id, doc);
  }

  const relationMap = await loadRelationDocuments(relationIds);
  for (const id of relationIds) if (!relationMap.has(id)) throw new GovernError(404, `关联关系已不存在：${id}`);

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
  return {
    tables,
    fields: fieldRows,
    domains,
    datasources: dsMap,
    tags: tagMap,
    tagCount,
    definitions: definitionMap,
    relations: relationMap,
    columnNames,
  };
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
  const handled = await tryApplyTarget(op, override, ctx, snapshots, tx, user, proposalId);
  return handled ?? 0;
}

/**
 * 批量明细行：具体写逻辑在 `actions/<resource>.ts`。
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
  const handled = await tryApplyItems(op, items, override, ctx, snapshots, tx, user, proposalId);
  if (!handled) throw new GovernError(400, `未注册的治理操作：${op.op}`);
}

export type RejectOptions = {
  /** 只取消指定的动作；不传 = 取消所有尚未处理的动作 */
  opIndexes?: number[];
};

export type RejectResult = {
  proposalId: string;
  /** 本次调用后的总体状态；还有动作未处理时仍是 pending */
  status: "pending" | "applied" | "rejected";
  totalAppliedCount: number;
  rejectedCount: number;
  remainingCount: number;
};

/**
 * 取消提案 / 取消其中的某个动作。
 *
 * 已应用的动作不会被取消（它们已经写库，回滚请走 revert）；这里只处理尚未应用的动作。
 */
export async function rejectProposal(
  id: string,
  user: SessionUser,
  reason?: string,
  opts: RejectOptions = {},
): Promise<RejectResult> {
  const row = await getProposalRow(id);
  if (!row) throw new GovernError(404, "提案不存在");
  const hydrated = hydrate(row);
  assertApprovable(user, row, hydrated.operations);
  if (row.status !== "pending") throw new GovernError(409, `该提案当前状态为 ${row.status}，无法取消`);

  const requested = opts.opIndexes ? uniqueOpIndexes(opts.opIndexes) : null;
  const initialResolution = opResolution(hydrated.userEdits);
  const allIndexes = new Set(hydrated.operations.map((op) => op.opIndex));
  if (requested) {
    if (requested.length === 0) throw new GovernError(400, "没有指定要取消的动作");
    for (const i of requested) {
      if (!allIndexes.has(i)) throw new GovernError(404, `动作不存在：${i}`);
      if (initialResolution.applied.has(i) || initialResolution.rejected.has(i)) {
        throw new GovernError(409, "该动作已处理，请刷新后重试");
      }
    }
  }
  const initialTargetCount = requested
    ? requested.length
    : hydrated.operations.filter(
        (op) => !initialResolution.applied.has(op.opIndex) && !initialResolution.rejected.has(op.opIndex),
      ).length;
  if (initialTargetCount === 0) throw new GovernError(409, "这份提案没有待处理的动作");

  const claimed = await db
    .update(governanceProposals)
    .set({ status: "applying" })
    .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "pending")))
    .returning({ id: governanceProposals.id });
  if (claimed.length === 0) throw new GovernError(409, "该提案正在被处理，请勿重复提交");

  try {
    const fresh = await getProposalRow(id);
    if (!fresh) throw new GovernError(404, "提案不存在");
    const freshHydrated = hydrate(fresh);
    const operations = freshHydrated.operations;
    const resolution = opResolution(freshHydrated.userEdits);
    const requestedIndexes = requested;
    if (requestedIndexes) {
      for (const i of requestedIndexes) {
        if (resolution.applied.has(i) || resolution.rejected.has(i)) {
          throw new GovernError(409, "该动作已处理，请刷新后重试");
        }
      }
    }
    const targetIndexes = requestedIndexes
      ? requestedIndexes
      : operations
          .filter((op) => !resolution.applied.has(op.opIndex) && !resolution.rejected.has(op.opIndex))
          .map((op) => op.opIndex);
    if (targetIndexes.length === 0) throw new GovernError(409, "这份提案没有待处理的动作");
    const nextRejected = new Set(resolution.rejected);
    for (const i of targetIndexes) nextRejected.add(i);
    const allResolved = operations.every(
      (op) => resolution.applied.has(op.opIndex) || nextRejected.has(op.opIndex),
    );
    const anyApplied = resolution.applied.size > 0;
    const finalStatus: RejectResult["status"] = allResolved ? (anyApplied ? "applied" : "rejected") : "pending";
    const excluded = new Set(freshHydrated.userEdits.excludedItemIds ?? []);
    const totalAppliedCount = countAppliedChanges(operations, excluded, resolution.applied);
    const remainingCount = operations.length - resolution.applied.size - nextRejected.size;
    const userEdits: ProposalUserEdits = {
      ...freshHydrated.userEdits,
      appliedOpIndexes: [...resolution.applied],
      rejectedOpIndexes: [...nextRejected],
      ...(reason ? { reason } : {}),
    };
    await db
      .update(governanceProposals)
      .set({
        status: finalStatus,
        userEditsJson: JSON.stringify(userEdits),
        resolvedAt: finalStatus === "pending" ? fresh.resolvedAt : nowSeconds(),
        errorMessage: "",
      })
      .where(eq(governanceProposals.id, id));
    return {
      proposalId: id,
      status: finalStatus,
      totalAppliedCount,
      rejectedCount: targetIndexes.length,
      remainingCount,
    };
  } catch (e) {
    const gErr = e as GovernErrorType | Error;
    await db
      .update(governanceProposals)
      .set({ status: "pending", errorMessage: String(gErr.message ?? "取消失败").slice(0, 500) })
      .where(eq(governanceProposals.id, id));
    throw e;
  }
}

/**
 * 整单撤销：按 `beforeSnapshotJson` 逐项恢复。
 *
 * **拒绝盲目覆盖**：恢复前先比对「目标当前值是否仍等于当时的 after」。
 * 若被人或用别的流程改过，说明这次变更之后又发生了别的事，
 * 直接覆盖会把别人的修改一起吞掉 —— 这时返回 409 并列出冲突项。
 */
export async function revertProposal(id: string, user: SessionUser): Promise<{ proposalId: string; reverted: number }> {
  const row = await getProposalRow(id);
  if (!row) throw new GovernError(404, "提案不存在");
  const hydrated = hydrate(row);
  assertApprovable(user, row, hydrated.operations);
  if (row.status !== "applied") throw new GovernError(409, `只有已应用的提案才能撤销（当前 ${row.status}）`);

  const claimed = await db
    .update(governanceProposals)
    .set({ status: "applying" })
    .where(and(eq(governanceProposals.id, id), eq(governanceProposals.status, "applied")))
    .returning({ id: governanceProposals.id });
  if (claimed.length === 0) throw new GovernError(409, "该提案正在被处理，请勿重复提交");

  const { snapshots } = hydrated;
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

async function findRevertConflicts(snapshots: ProposalSnapshot[]): Promise<RevertConflict[]> {
  const out: RevertConflict[] = [];
  for (const s of snapshots) {
    const current = await readSnapshotValue(s);
    // 新建 / 删除的对象由专门分支处理（删除回滚是重建，不看当前值）
    if (s.column === "__created" || s.column === "__deleted") continue;
    if (!sameValue(current, s.after)) {
      out.push({ item: `${s.entityType}:${s.entityId}.${s.column}`, expected: s.after, current });
    }
  }
  return out;
}

/** 撤销时需要的行：同样在事务外读好 */

async function collectRevertContext(snapshots: ProposalSnapshot[]): Promise<RevertContext> {
  const objectIds = snapshots.filter((s) => s.entityType === "object").map((s) => s.entityId);
  const fieldIds = snapshots.filter((s) => s.entityType === "field").map((s) => s.entityId);
  const domainIds = snapshots.filter((s) => s.entityType === "domain" && s.column !== "__created").map((s) => s.entityId);
  const tagIds = snapshots.filter((s) => s.entityType === "tag").map((s) => s.entityId);
  const tagRows = tagIds.length ? await db.select().from(fieldTags).where(inArray(fieldTags.id, tagIds)) : [];
  const tags = new Map(tagRows.map((t) => [t.id, t]));
  const tagUsage = new Map<string, number>();
  const tagDeleteCurrent = new Map<string, Map<string, string[]>>();

  // 删除类：回滚是「重建」，先检查 key 是否已被别人占用 / 字段是否又被改过
  for (const s of snapshots) {
    if (s.column !== "__deleted") continue;
    if (s.entityType === "domain") {
      const doc = JSON.parse(String(s.before ?? "{}")) as {
        domain: { key: string };
        explicitTableIds: string[];
        defaultDatasourceIds: string[];
      };
      const [dup] = await db.select({ id: domains.id }).from(domains).where(eq(domains.key, doc.domain.key)).limit(1);
      if (dup) throw new RevertConflictError([{ item: `domain:${doc.domain.key}`, expected: null, current: "已存在同 key 的业务域" }]);

      // 删除后若有人把表归到别的域 / 给数据源设了别的默认域，整体恢复会覆盖别人的修改
      const tableIds = doc.explicitTableIds ?? [];
      const tableRows = tableIds.length
        ? await db.select({ id: objects.id, domainId: objects.domainId }).from(objects).where(inArray(objects.id, tableIds))
        : [];
      const tableById = new Map(tableRows.map((t) => [t.id, t.domainId]));
      const tableConflict = tableIds.filter((id) => (tableById.get(id) ?? null) !== "");
      if (tableConflict.length > 0) {
        throw new RevertConflictError(
          tableConflict.slice(0, 5).map((id) => ({ item: `object:${id}.domain_id`, expected: "", current: tableById.get(id) ?? null })),
        );
      }

      const dsIds = doc.defaultDatasourceIds ?? [];
      const dsRows = dsIds.length
        ? await db.select({ id: datasources.id, defaultDomainId: datasources.defaultDomainId }).from(datasources).where(inArray(datasources.id, dsIds))
        : [];
      const dsById = new Map(dsRows.map((d) => [d.id, d.defaultDomainId]));
      const dsConflict = dsIds.filter((id) => (dsById.get(id) ?? null) !== "");
      if (dsConflict.length > 0) {
        throw new RevertConflictError(
          dsConflict.slice(0, 5).map((id) => ({ item: `datasource:${id}.default_domain_id`, expected: "", current: dsById.get(id) ?? null })),
        );
      }
    }
    if (s.entityType === "tag") {
      const doc = JSON.parse(String(s.before ?? "{}")) as {
        tag: { key: string };
        fields: { fieldId: string; tagsBefore: string[]; tagsAfter: string[] }[];
      };
      const [dup] = await db.select({ id: fieldTags.id }).from(fieldTags).where(eq(fieldTags.key, doc.tag.key)).limit(1);
      if (dup) throw new RevertConflictError([{ item: `tag:${doc.tag.key}`, expected: null, current: "已存在同 key 的标签" }]);
      const ids = doc.fields.map((f) => f.fieldId);
      const currentRows = ids.length ? await db.select({ id: fields.id, tags: fields.tags }).from(fields).where(inArray(fields.id, ids)) : [];
      tagDeleteCurrent.set(s.entityId, new Map(currentRows.map((r) => [r.id, parseJson<string[]>(r.tags, [])])));
    }
    if (s.entityType === "definition") {
      const doc = JSON.parse(String(s.before ?? "{}")) as { key: string };
      const [dup] = await db.select({ id: businessDefinitions.id }).from(businessDefinitions).where(eq(businessDefinitions.key, doc.key)).limit(1);
      if (dup) throw new RevertConflictError([{ item: `definition:${doc.key}`, expected: null, current: "已存在同 key 的业务口径" }]);
    }
    if (s.entityType === "relation") {
      const payload = JSON.parse(String(s.before ?? "{}")) as { doc: RelationDocument; soft: boolean };
      if (payload.soft) {
        const cur = await loadRelationDocument(payload.doc.id);
        if (!cur) {
          throw new RevertConflictError([{ item: `relation:${payload.doc.id}`, expected: "存在", current: "已被物理删除" }]);
        }
      } else {
        const siblings = await db
          .select()
          .from(semanticRelations)
          .where(
            or(
              and(eq(semanticRelations.leftTableId, payload.doc.leftTableId), eq(semanticRelations.rightTableId, payload.doc.rightTableId)),
              and(eq(semanticRelations.leftTableId, payload.doc.rightTableId), eq(semanticRelations.rightTableId, payload.doc.leftTableId)),
            ),
          );
        const dup = siblings.find((r) =>
          sameEdge(
            {
              leftTableId: payload.doc.leftTableId,
              leftCols: payload.doc.leftColumns,
              rightTableId: payload.doc.rightTableId,
              rightCols: payload.doc.rightColumns,
            },
            { leftTableId: r.leftTableId, leftCols: parseCols(r.leftColumn), rightTableId: r.rightTableId, rightCols: parseCols(r.rightColumn) },
          ),
        );
        if (dup) {
          throw new RevertConflictError([{ item: `relation:${payload.doc.id}`, expected: null, current: "已存在同边关联" }]);
        }
      }
    }
  }
  for (const s of snapshots) {
    if (s.entityType !== "tag" || s.column !== "__created") continue;
    const usage = await loadTagUsage(String(s.after ?? ""));
    tagUsage.set(s.entityId, usage.length);
  }
  return {
    tables: await loadTablesByIds(objectIds),
    fields: await loadFieldsByIds(fieldIds),
    domains: await loadDomainsByIds(domainIds),
    tags,
    tagUsage,
    tagDeleteCurrent,
  };
}

async function revertOne(
  s: ProposalSnapshot,
  ctx: RevertContext,
  tx: DbHandle,
  user: SessionUser,
  auditMeta: { source: "ai_revert"; proposalId: string },
): Promise<number> {
  const handled = await tryRevert(s, ctx, tx, user, auditMeta);
  return handled ?? 0;
}

/** 读一个快照指向的当前值（用于撤销前的冲突检测） */
async function readSnapshotValue(s: ProposalSnapshot): Promise<PatchValue> {
  const handled = await tryReadSnapshot(s);
  return handled === undefined ? null : handled;
}

function assertApprovable(user: SessionUser, row: ProposalRow, operations: ProposalOp[]): void {
  const required = requiredPermissionsOf(operations);
  const missing = required.filter((p) => !can(user, p));
  if (missing.length > 0) throw new GovernError(403, `没有审批权限：需要 ${missing.join("、")}`);
  if (hasDestructive(operations) && !user.isAdmin) throw new GovernError(403, "删除类提案只能由管理员审批");
  if (row.userId !== user.id && !user.isAdmin) throw new GovernError(403, "只能审批自己创建的提案");
}

export { RevertConflictError, type RevertConflict } from "./actions/context";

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
