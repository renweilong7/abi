/**
 * 执行层注册表的共享上下文类型。
 *
 * `proposals.ts` 负责在事务外预读并构造这些 map；各资源 action 只在事务内写。
 */
import type { SessionUser } from "@/server/auth";
import type { DbHandle } from "@/server/govern/audit-meta";
import type { FieldRow, TableRow } from "@/server/govern/catalog-write";
import type { DomainRow } from "@/server/govern/domains";
import type { TagRow } from "@/server/govern/tags";
import type { DefinitionDocument } from "@/server/govern/business-definitions";
import type { RelationDocument } from "@/server/govern/relation-write";
import type {
  PatchValue,
  ProposalItem,
  ProposalOp,
  ProposalSnapshot,
  RawProposalOp,
} from "@/server/govern/proposal-types";
import type { datasources } from "@/server/db/schema";

export type ApplyContext = {
  tables: Map<string, TableRow>;
  fields: Map<string, FieldRow>;
  domains: Map<string, DomainRow>;
  datasources: Map<string, typeof datasources.$inferSelect>;
  tags: Map<string, TagRow>;
  tagCount: number;
  definitions: Map<string, DefinitionDocument>;
  relations: Map<string, RelationDocument>;
  columnNames: Map<string, Set<string>>;
};

export type RevertContext = {
  tables: Map<string, TableRow>;
  fields: Map<string, FieldRow>;
  domains: Map<string, DomainRow>;
  tags: Map<string, TagRow>;
  /** 新建标签在撤销时是否已被字段使用（被使用则拒绝删除） */
  tagUsage: Map<string, number>;
  /** 删除标签的回滚冲突检查：tag 快照 entityId → fieldId → 当前 tags */
  tagDeleteCurrent: Map<string, Map<string, string[]>>;
};

export type AiAuditMeta = { source: "ai_revert"; proposalId: string };

export type RevertConflict = { item: string; expected: PatchValue; current: PatchValue };

/** 撤销时的冲突：调用方转成 409，并列出冲突项 */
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

export type Expanded = { op: ProposalOp; warnings?: string[] };

export type ExpandFn = (opIndex: number, op: RawProposalOp) => Promise<Expanded>;

export type ApplyTargetFn = (
  op: ProposalOp,
  override: Record<string, PatchValue> | undefined,
  ctx: ApplyContext,
  snapshots: ProposalSnapshot[],
  tx: DbHandle,
  user: SessionUser,
  proposalId: string,
) => Promise<number>;

export type ApplyItemsFn = (
  op: ProposalOp,
  items: ProposalItem[],
  override: Record<string, PatchValue> | undefined,
  ctx: ApplyContext,
  snapshots: ProposalSnapshot[],
  tx: DbHandle,
  user: SessionUser,
  proposalId: string,
) => Promise<void>;

export type RevertFn = (
  snapshot: ProposalSnapshot,
  ctx: RevertContext,
  tx: DbHandle,
  user: SessionUser,
  auditMeta: AiAuditMeta,
) => Promise<number | undefined>;

/** 返回 undefined 表示「不归我处理」；null 表示「对象已不存在」 */
export type ReadSnapshotFn = (snapshot: ProposalSnapshot) => Promise<PatchValue | undefined>;
