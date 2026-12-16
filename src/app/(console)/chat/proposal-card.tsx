"use client";

/**
 * 治理提案卡片（`GovernanceProposalCard`）
 *
 * 设计文档：docs/ai-governance-design.md §7.2 / §8.2
 *
 * 三种形态（状态决定长相，用户不该去猜现在能不能点）：
 *
 *   pending   —— 逐行复选框（冲突行默认不勾）+ 域/表文本可**就地编辑** + 「确认应用（N 项）」「取消」
 *   applied   —— 执行结果摘要 + 「撤销此次变更」（二次确认）
 *   rejected / reverted —— 灰色只读，说明已经发生了什么
 *
 * 为什么反选与微调都在卡里做，而不是让用户「回去重新说一遍」：
 * 提案的 90% 内容模型已经写对了，用户经常只是想去掉一行、改一句描述。
 * 逼他重新对话，等于把「核对」这件本该 30 秒完成的事变成一轮新任务。
 *
 * 反选的键是 `itemId`（`opIndex:entityId`），不是数组下标 ——
 * 下标在剔除之后会整体错位，把「去掉第 3 行」变成「去掉新的第 3 行」。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  X,
  Undo2,
  AlertTriangle,
  Loader2,
  ChevronDown,
  ChevronRight,
  FileEdit,
  ShieldCheck,
  Ban,
} from "lucide-react";
import { cn } from "@/components/ui/cn";
import { api } from "@/components/ui/toast";
import type { ProposalDiff, ProposalItem, ProposalOp, ProposalValue, ProposalView } from "./chat-types";
import { groupProposalOps, isBatchProposal, type ProposalOpGroup } from "./proposal-groups";

type Props = {
  proposal: ProposalView;
  /** 审批完成后把最新视图交回父组件（卡片随之变成 applied / rejected） */
  onChange: (next: ProposalView) => void;
  onError?: (message: string) => void;
};

export function GovernanceProposalCard({ proposal, onChange, onError }: Props) {
  const draft = proposal.status === "draft";
  const pending = proposal.status === "pending";
  const applied = proposal.status === "applied";

  /**
   * 勾选状态：**初始化时默认勾选除冲突行以外的一切**（决策 2「冲突项默认跳过」）。
   *
   * 用「已排除集合」而不是「已选中集合」：用户最常见的操作是反选掉几行，
   * 若用已选中集合，每一次重新渲染都要把几十行重新填进去，漏一个就是静默少改一项。
   *
   * 冲突行在这里补进已排除集合。服务端只把「有冲突」标在 item 上、并不默认跳过；
   * 之前卡片的边框写着「默认未勾选」，实际初始状态却是勾上的 —— 批量提案里这一步
   * 会让用户在没注意的情况下把引用中的字段一起停用。
   */
  const [excluded, setExcluded] = useState<Set<string>>(() => {
    const init = new Set(proposal.userEdits.excludedItemIds ?? []);
    /**
     * 只有还没审批的提案才补冲突项。已应用 / 已撤销的卡片必须尊重当时的
     * `userEdits.excludedItemIds` —— 用户可能当时手动勾选了冲突项并应用，
     * 再往 excluded 里塞冲突项会把这一行显示成「未选中」，与实际结果不符。
     */
    if (proposal.status === "pending" || proposal.status === "draft") {
      for (const op of proposal.operations) {
        for (const item of op.items) if (item.conflict) init.add(item.itemId);
      }
    }
    return init;
  });
  /** 卡内文本微调：`overrides[opIndex][field]` */
  const [overrides, setOverrides] = useState<Record<string, Record<string, ProposalValue>>>(() => proposal.userEdits.overrides ?? {});
  const [busy, setBusy] = useState<null | "apply" | "reject" | "revert" | "submit" | "discard">(null);
  const [draftTitle, setDraftTitle] = useState(proposal.title === "待提交的治理草稿" ? "" : proposal.title);
  const [draftSummary, setDraftSummary] = useState(proposal.summary);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  /**
   * 批量提案的分组展开状态。默认全部收起 —— 这正是「批量操作弹出一堆配置卡」的解药：
   * 聊天里只留一张紧凑的提案卡，变更明细按组展开。
   */
  const [groupExpanded, setGroupExpanded] = useState<Record<string, boolean>>({});
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [confirmConflict, setConfirmConflict] = useState(false);

  /** 所有可勾选的明细行（域级操作没有明细，不参与逐行反选） */
  const allItems = useMemo(
    () => proposal.operations.flatMap((op) => op.items.map((item) => ({ op, item }))),
    [proposal.operations],
  );
  const selectedItems = allItems.filter(({ item }) => !excluded.has(item.itemId));
  const selectedConflicts = selectedItems.filter(({ item }) => item.conflict);
  const hasDetailRows = allItems.length > 0;
  /** 批量提案：操作很多或明细很多，用分组折叠展示，避免卡片铺满整个聊天 */
  const batch = isBatchProposal(proposal.operations);
  const groups = useMemo(() => groupProposalOps(proposal.operations), [proposal.operations]);
  const allGroupsOpen = groups.length > 0 && groups.every((g) => groupExpanded[g.key]);
  const allTargetOpsOpen =
    groups.length > 0 &&
    groups.every((g) => g.targetOps.every((op) => expanded[op.opIndex] ?? false));
  const allOpen = batch && allGroupsOpen && allTargetOpsOpen;

  /**
   * 「确认应用」可点吗
   *
   * 没有明细行时（纯域级提案）不需要选，恒为真；有明细时至少要留一项 ——
   * 全部反选等于取消提案，那是「取消」按钮的语义，不该用「应用 0 项」表达。
   */
  const canApply = pending && !busy && (!hasDetailRows || selectedItems.length > 0);

  const toggle = (itemId: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  /** 组级全选 / 清空：一次处理一组里的全部明细（批量治理里最常见的是「整组取消」） */
  const toggleGroupItems = (group: ProposalOpGroup) => {
    const ids = group.items.map(({ item }) => item.itemId);
    const allSelected = ids.length > 0 && ids.every((id) => !excluded.has(id));
    setExcluded((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (allSelected) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const setAllExpanded = (open: boolean) => {
    setGroupExpanded(Object.fromEntries(groups.map((g) => [g.key, open])));
    setExpanded((prev) => {
      const next = { ...prev };
      for (const g of groups) for (const op of g.targetOps) next[op.opIndex] = open;
      return next;
    });
  };

  const setOverride = (opIndex: number, field: string, value: ProposalValue) => {
    setOverrides((prev) => ({ ...prev, [String(opIndex)]: { ...(prev[String(opIndex)] ?? {}), [field]: value } }));
  };

  const submitDraft = async () => {
    if (!draftTitle.trim() || !draftSummary.trim()) return;
    setBusy("submit");
    try {
      const res = await api<{ proposal?: ProposalView | null; empty?: boolean; preview?: unknown }>(
        `/api/govern/proposals/${proposal.id}/submit`,
        { method: "POST", body: JSON.stringify({ title: draftTitle.trim(), summary: draftSummary.trim() }) },
      );
      if (res.empty) {
        onError?.("这份草稿没有有效变更，已丢弃");
        return;
      }
      if (res.proposal) onChange(res.proposal);
    } catch (e) {
      onError?.((e as Error).message ?? "提交失败");
    } finally {
      setBusy(null);
    }
  };

  const discardDraft = async () => {
    setBusy("discard");
    try {
      await api(`/api/govern/proposals/${proposal.id}`, { method: "DELETE" });
      onChange({ ...proposal, status: "rejected", errorMessage: "草稿已丢弃" });
    } catch (e) {
      onError?.((e as Error).message ?? "丢弃失败");
    } finally {
      setBusy(null);
    }
  };

  const act = async (kind: "apply" | "reject" | "revert") => {
    setBusy(kind);
    try {
      const body =
        kind === "apply"
          ? { excludedItemIds: [...excluded], overrides }
          : kind === "reject"
            ? {}
            : {};
      const res = await api<{ proposal: ProposalView | null }>(`/api/govern/proposals/${proposal.id}/${kind}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (res.proposal) onChange(res.proposal);
      setConfirmRevert(false);
      setConfirmConflict(false);
    } catch (e) {
      onError?.((e as Error).message ?? "操作失败");
    } finally {
      setBusy(null);
    }
  };

  const statusBadge = <StatusBadge proposal={proposal} />;

  return (
    <div
      className={cn(
        "rounded-xl border bg-white px-3.5 py-3",
        pending ? "border-brand-300 shadow-sm" : "border-slate-200",
        proposal.status === "reverted" || proposal.status === "rejected" ? "opacity-80" : "",
      )}
    >
      {/* 顶部：标题 + 状态 */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <FileEdit className={cn("mt-0.5 h-4 w-4 shrink-0", pending ? "text-brand-700" : "text-slate-400")} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-[13.5px] font-semibold leading-tight text-slate-900">{proposal.title}</h4>
              {statusBadge}
            </div>
            {proposal.summary && (
              <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-relaxed text-slate-600">{proposal.summary}</p>
            )}
          </div>
        </div>
      </div>

      {/* 影响面摘要 */}
      <div className="mt-2.5 rounded-lg bg-slate-50 px-2.5 py-2 text-[12.5px] leading-relaxed text-slate-700 ring-1 ring-slate-200">
        <p className="font-medium text-slate-800">{proposal.preview.headline || "（无变更）"}</p>
        {(proposal.preview.conflictCount > 0 || proposal.preview.skippedAlreadyMatchedCount > 0) && (
          <p className="mt-1 text-slate-600">
            {proposal.preview.conflictCount > 0 && (
              <span className="font-medium text-amber-800">{proposal.preview.conflictCount} 项存在引用冲突，已标黄且默认未勾选</span>
            )}
            {proposal.preview.conflictCount > 0 && proposal.preview.skippedAlreadyMatchedCount > 0 && "；"}
            {proposal.preview.skippedAlreadyMatchedCount > 0 && (
              <span>{proposal.preview.skippedAlreadyMatchedCount} 项本已是目标状态，已自动略过</span>
            )}
          </p>
        )}
      </div>

      {proposal.preview.warnings.length > 0 && (
        <ul className="mt-2 space-y-1">
          {proposal.preview.warnings.map((w) => (
            <li key={w} className="flex items-start gap-1.5 text-[12px] leading-relaxed text-amber-800">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
              <span>{w}</span>
            </li>
          ))}
        </ul>
      )}

      {/*
        变更明细：
          - 小提案（≤2 类操作且 ≤8 条明细）沿用逐项展开，常用场景不增加点击；
          - 批量提案按操作类型分组，默认全部收起。聊天里只看到 1~3 个组头和计数，
            点开某组才看到组内明细，彻底告别「20 张配置卡弹出来」。
      */}
      {batch ? (
        <GroupedOperations
          groups={groups}
          pending={pending}
          excluded={excluded}
          overrides={overrides}
          expanded={expanded}
          groupExpanded={groupExpanded}
          allOpen={allOpen}
          onToggleAll={() => setAllExpanded(!allOpen)}
          onToggleGroup={(key) => setGroupExpanded((prev) => ({ ...prev, [key]: !(prev[key] ?? false) }))}
          onToggleOp={(opIndex) => setExpanded((prev) => ({ ...prev, [opIndex]: !(prev[opIndex] ?? false) }))}
          onToggleItem={toggle}
          onToggleGroupItems={toggleGroupItems}
          onOverride={setOverride}
        />
      ) : (
        <div className="mt-2.5 space-y-2.5">
          {proposal.operations.map((op) => (
            <OpSection
              key={op.opIndex}
              op={op}
              pending={pending}
              excluded={excluded}
              overrides={overrides}
              expanded={expanded[op.opIndex] ?? op.items.length <= 8}
              onToggleExpand={() => setExpanded((prev) => ({ ...prev, [op.opIndex]: !(prev[op.opIndex] ?? op.items.length <= 8) }))}
              onToggleItem={toggle}
              onOverride={setOverride}
            />
          ))}
        </div>
      )}

      {proposal.errorMessage && (
        <p className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[12px] leading-relaxed text-rose-800 ring-1 ring-rose-200">
          {proposal.errorMessage}
        </p>
      )}

      {/* 草稿：模型暂存后没提交时，用户可以手动提交或丢弃 */}
      {draft && proposal.canSubmit && (
        <div className="mt-3 space-y-2 border-t border-slate-100 pt-2.5">
          <p className="text-[11.5px] leading-relaxed text-slate-500">
            这是一份尚未提交的草稿，还没有生效。填写标题与依据后提交审批，或直接丢弃。
          </p>
          <input
            className="input h-8 text-[12.5px]"
            placeholder="提案标题，如「完善售后退货域」"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            aria-label="草稿标题"
          />
          <textarea
            className="textarea text-[12.5px]"
            rows={2}
            placeholder="变更依据：读了哪些表、边界怎么判断的（审批人靠它决定批不批）"
            value={draftSummary}
            onChange={(e) => setDraftSummary(e.target.value)}
            aria-label="草稿变更理由"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={Boolean(busy) || !draftTitle.trim() || !draftSummary.trim()}
              onClick={() => void submitDraft()}
            >
              {busy === "submit" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              提交审批
            </button>
            <button type="button" className="btn-secondary btn-sm" disabled={Boolean(busy)} onClick={() => void discardDraft()}>
              {busy === "discard" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
              丢弃
            </button>
          </div>
        </div>
      )}

      {!proposal.canSubmit && draft && (
        <p className="mt-2 text-[11.5px] text-slate-500">你没有提交这份草稿的权限（需要对应的治理写权限，且是草稿创建人或管理员）。</p>
      )}

      {/* 底部操作栏 */}
      {pending && proposal.canApprove && (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5">
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={!canApply}
            onClick={() => {
              // 用户手动勾回了冲突行：二次确认，明确告诉他「这一项被引用着」
              if (selectedConflicts.length > 0 && !confirmConflict) {
                setConfirmConflict(true);
                return;
              }
              void act("apply");
            }}
          >
            {busy === "apply" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            确认应用{hasDetailRows ? `（${selectedItems.length} 项）` : ""}
          </button>
          <button type="button" className="btn-secondary btn-sm" disabled={Boolean(busy)} onClick={() => void act("reject")}>
            {busy === "reject" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
            取消
          </button>
          {confirmConflict && selectedConflicts.length > 0 && (
            <span className="text-[12px] leading-relaxed text-amber-800">
              你勾选了 {selectedConflicts.length} 项有引用冲突的内容，确认要继续吗？
              <button type="button" className="ml-1 font-medium underline" onClick={() => void act("apply")}>
                仍然应用
              </button>
            </span>
          )}
        </div>
      )}

      {applied && proposal.canApprove && (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5">
          {!confirmRevert ? (
            <button type="button" className="btn-secondary btn-sm" disabled={Boolean(busy)} onClick={() => setConfirmRevert(true)}>
              <Undo2 className="h-3.5 w-3.5" />
              撤销此次变更
            </button>
          ) : (
            <>
              <span className="text-[12px] leading-relaxed text-slate-600">撤销会把涉及的对象恢复到此前的值，确认？</span>
              <button type="button" className="btn-primary btn-sm" disabled={Boolean(busy)} onClick={() => void act("revert")}>
                {busy === "revert" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Undo2 className="h-3.5 w-3.5" />}
                确认撤销
              </button>
              <button type="button" className="btn-ghost btn-sm" onClick={() => setConfirmRevert(false)}>
                再想想
              </button>
            </>
          )}
        </div>
      )}

      {!proposal.canApprove && pending && (
        <p className="mt-2 text-[11.5px] text-slate-500">你没有这份提案的审批权限（需要治理写权限，且是提案创建人或管理员）。</p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 子组件 */

function StatusBadge({ proposal }: { proposal: ProposalView }) {
  const map: Record<ProposalView["status"], { text: string; cls: string; icon: React.ReactNode }> = {
    draft: { text: "草稿 · 未提交", cls: "bg-slate-100 text-slate-600 ring-slate-200", icon: null },
    pending: { text: "待确认", cls: "bg-brand-50 text-brand-800 ring-brand-200", icon: null },
    applying: { text: "执行中", cls: "bg-slate-100 text-slate-700 ring-slate-200", icon: <Loader2 className="h-3 w-3 animate-spin" /> },
    applied: {
      text: `已应用 · ${countApplied(proposal)} 项`,
      cls: "bg-emerald-50 text-emerald-800 ring-emerald-200",
      icon: <ShieldCheck className="h-3 w-3" />,
    },
    rejected: { text: "已取消", cls: "bg-slate-100 text-slate-600 ring-slate-200", icon: <Ban className="h-3 w-3" /> },
    reverted: { text: "已撤销", cls: "bg-slate-100 text-slate-600 ring-slate-200", icon: <Undo2 className="h-3 w-3" /> },
  };
  const s = map[proposal.status];
  return (
    <span className={cn("inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium ring-1", s.cls)}>
      {s.icon}
      {s.text}
    </span>
  );
}

/** 已应用的项数：明细行 + 域级操作（域级操作没有明细，各自算 1 项） */
function countApplied(proposal: ProposalView): number {
  const items = proposal.operations.reduce((n, op) => n + op.items.length, 0);
  if (items > 0) {
    const excludedCount = proposal.userEdits.excludedItemIds?.length ?? 0;
    return Math.max(0, items - excludedCount);
  }
  return proposal.operations.filter((op) => (op.target?.diffs.length ?? 0) > 0).length;
}

function OpSection({
  op,
  pending,
  excluded,
  overrides,
  expanded,
  onToggleExpand,
  onToggleItem,
  onOverride,
}: {
  op: ProposalOp;
  pending: boolean;
  excluded: Set<string>;
  overrides: Record<string, Record<string, ProposalValue>>;
  expanded: boolean;
  onToggleExpand: () => void;
  onToggleItem: (itemId: string) => void;
  onOverride: (opIndex: number, field: string, value: ProposalValue) => void;
}) {
  const conflictCount = op.items.filter((it) => it.conflict).length;
  const selectedCount = op.items.filter((it) => !excluded.has(it.itemId)).length;
  const isDefinition = op.target?.entityType === "definition";
  /** 口径全文与绑定由 DefinitionBlock 专门展示，不再塞进逐行 diff */
  const hiddenDiffs = isDefinition ? new Set(["definition", "inputs"]) : new Set<string>();

  return (
    <div className="rounded-lg border border-slate-200">
      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {op.items.length > 0 ? (
            <button type="button" onClick={onToggleExpand} className="text-slate-500 hover:text-slate-800" aria-label={expanded ? "收起明细" : "展开明细"}>
              {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
          ) : (
            <span className="inline-block h-3.5 w-3.5" />
          )}
          <span className="truncate text-[12.5px] font-medium text-slate-800">{op.label}</span>
          {conflictCount > 0 && (
            <span className="shrink-0 rounded bg-amber-50 px-1 py-0.5 text-[10.5px] font-medium text-amber-800 ring-1 ring-amber-200">
              {conflictCount} 项冲突
            </span>
          )}
        </div>
        {op.items.length > 0 && (
          <span className="shrink-0 text-[11.5px] text-slate-500">
            已选 {selectedCount}/{op.items.length}
          </span>
        )}
      </div>

      {/* 域 / 数据源级操作：before → after，文本可就地编辑 */}
      {op.target && op.target.diffs.length > 0 && (
        <div className="space-y-1.5 border-t border-slate-100 px-2.5 py-2">
          {op.target.diffs.filter((d) => !hiddenDiffs.has(d.field)).map((d) => (
            <DiffRow
              key={d.field}
              diff={d}
              editable={pending && isEditableText(d.field)}
              value={overrides[String(op.opIndex)]?.[d.field] ?? d.after}
              onChange={(v) => onOverride(op.opIndex, d.field, v)}
            />
          ))}
        </div>
      )}

      {isDefinition && <DefinitionBlock op={op} />}

      {/* 资源专用影响面（删除类 / 默认筛选 WHERE 等） */}
      {op.detail && (typeof op.detail.note === "string" || (op.detail.items?.length ?? 0) > 0) && (
        <div className="border-t border-amber-100 bg-amber-50/40 px-2.5 py-2">
          <OpDetailNote op={op} />
        </div>
      )}

      {/* 批量明细：复选框 + 表名 + 字段名 + 冲突标签 + before → after */}
      {expanded && op.items.length > 0 && (
        <ItemTable items={op.items} pending={pending} excluded={excluded} onToggle={onToggleItem} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 批量展示 */

type GroupedProps = {
  groups: ProposalOpGroup[];
  pending: boolean;
  excluded: Set<string>;
  overrides: Record<string, Record<string, ProposalValue>>;
  expanded: Record<number, boolean>;
  groupExpanded: Record<string, boolean>;
  allOpen: boolean;
  onToggleAll: () => void;
  onToggleGroup: (key: string) => void;
  onToggleOp: (opIndex: number) => void;
  onToggleItem: (itemId: string) => void;
  onToggleGroupItems: (group: ProposalOpGroup) => void;
  onOverride: (opIndex: number, field: string, value: ProposalValue) => void;
};

/**
 * 批量提案的「变更内容」区。
 *
 * 组头显示类型 + 项数 + 冲突数；组内才是原来的明细（明细行、目标级 diff）。
 * 全部收起是默认态 —— 用户想核对时再展开，而不是一进来就被几十张配置卡淹没。
 */
function GroupedOperations({
  groups,
  pending,
  excluded,
  overrides,
  expanded,
  groupExpanded,
  allOpen,
  onToggleAll,
  onToggleGroup,
  onToggleOp,
  onToggleItem,
  onToggleGroupItems,
  onOverride,
}: GroupedProps) {
  const total = groups.reduce((n, g) => n + g.changeCount, 0);
  return (
    <div className="mt-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11.5px] text-slate-500">
          共 {groups.length} 类 · {total} 项变更
        </p>
        {groups.length > 1 && (
          <button
            type="button"
            className="shrink-0 text-[11.5px] font-medium text-brand-700 hover:text-brand-800"
            onClick={onToggleAll}
          >
            {allOpen ? "收起全部" : "展开全部"}
          </button>
        )}
      </div>
      {groups.map((group) => (
        <GroupSection
          key={group.key}
          group={group}
          open={groupExpanded[group.key] ?? false}
          pending={pending}
          excluded={excluded}
          overrides={overrides}
          expanded={expanded}
          onToggleGroup={() => onToggleGroup(group.key)}
          onToggleOp={onToggleOp}
          onToggleItem={onToggleItem}
          onToggleGroupItems={onToggleGroupItems}
          onOverride={onOverride}
        />
      ))}
    </div>
  );
}

function GroupSection({
  group,
  open,
  pending,
  excluded,
  overrides,
  expanded,
  onToggleGroup,
  onToggleOp,
  onToggleItem,
  onToggleGroupItems,
  onOverride,
}: {
  group: ProposalOpGroup;
  open: boolean;
  pending: boolean;
  excluded: Set<string>;
  overrides: Record<string, Record<string, ProposalValue>>;
  expanded: Record<number, boolean>;
  onToggleGroup: () => void;
  onToggleOp: (opIndex: number) => void;
  onToggleItem: (itemId: string) => void;
  onToggleGroupItems: (group: ProposalOpGroup) => void;
  onOverride: (opIndex: number, field: string, value: ProposalValue) => void;
}) {
  const hasItems = group.itemCount > 0;
  const selectedCount = group.items.filter(({ item }) => !excluded.has(item.itemId)).length;

  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="flex items-center gap-2 bg-slate-50/70 px-2.5 py-1.5">
        <button
          type="button"
          onClick={onToggleGroup}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ChevronRight
            className={cn("h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform", open && "rotate-90")}
          />
          <span className="truncate text-[12.5px] font-medium text-slate-800">{group.label}</span>
          <span className="shrink-0 rounded bg-white px-1.5 py-0.5 text-[10.5px] text-slate-500 ring-1 ring-slate-200">
            {group.changeCount} 项
          </span>
          {group.conflictCount > 0 && (
            <span className="shrink-0 rounded bg-amber-50 px-1 py-0.5 text-[10.5px] font-medium text-amber-800 ring-1 ring-amber-200">
              {group.conflictCount} 项冲突
            </span>
          )}
        </button>
        {hasItems && pending && (
          <div className="flex shrink-0 items-center gap-1.5">
            <GroupCheckbox
              checked={selectedCount === group.itemCount}
              indeterminate={selectedCount > 0 && selectedCount < group.itemCount}
              onChange={() => onToggleGroupItems(group)}
              label={`${group.label}：全选或清空本组 ${group.itemCount} 项`}
            />
            <span className="hidden text-[11px] text-slate-500 sm:inline">
              已选 {selectedCount}/{group.itemCount}
            </span>
          </div>
        )}
        {hasItems && !pending && (
          <span className="shrink-0 text-[11px] text-slate-500">已选 {selectedCount}/{group.itemCount}</span>
        )}
      </div>

      {open && (
        <div className="border-t border-slate-100">
          {group.targetOps.map((op) => (
            <TargetOpRow
              key={op.opIndex}
              op={op}
              pending={pending}
              overrides={overrides}
              expanded={expanded[op.opIndex] ?? false}
              onToggle={() => onToggleOp(op.opIndex)}
              onOverride={onOverride}
            />
          ))}
          {hasItems && (
            <ItemTable items={group.items.map(({ item }) => item)} pending={pending} excluded={excluded} onToggle={onToggleItem} />
          )}
        </div>
      )}
    </div>
  );
}

/** 组头三态全选框（部分选中时显示 indeterminate） */
function GroupCheckbox({
  checked,
  indeterminate,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate: boolean;
  onChange: () => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      aria-label={label}
      className="h-3.5 w-3.5 rounded border-slate-300 text-brand-700 focus:ring-brand-500"
    />
  );
}

/**
 * 组内的一条目标级操作（表粒度、默认筛选、域/口径属性等）。
 *
 * 默认只显示「对象 + 一行变更摘要」；点开才出现可编辑的 before/after。
 * 这样 20 张表改业务粒度只是 20 行摘要，不是 20 套编辑表单。
 */
function TargetOpRow({
  op,
  pending,
  overrides,
  expanded,
  onToggle,
  onOverride,
}: {
  op: ProposalOp;
  pending: boolean;
  overrides: Record<string, Record<string, ProposalValue>>;
  expanded: boolean;
  onToggle: () => void;
  onOverride: (opIndex: number, field: string, value: ProposalValue) => void;
}) {
  const target = op.target;
  if (!target) return null;
  const isDefinition = target.entityType === "definition";
  const hidden = isDefinition ? new Set(["definition", "inputs"]) : new Set<string>();
  const diffs = target.diffs.filter((d) => !hidden.has(d.field));
  const brief = diffs
    .slice(0, 2)
    .map((d) => {
      const label = FIELD_LABEL[d.field] ?? d.field;
      return `${label} ${shorten(valueText(d.before) || "（空）", 24)} → ${shorten(valueText(d.after) || "（空）", 32)}`;
    })
    .join(" · ");
  const hasDetail =
    Boolean(op.detail) &&
    (typeof op.detail?.note === "string" || (op.detail?.items?.length ?? 0) > 0);

  return (
    <div className="border-t border-slate-100 first:border-t-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-start gap-2 px-2.5 py-2 text-left transition-colors hover:bg-slate-50/70"
      >
        <ChevronRight
          className={cn("mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform", expanded && "rotate-90")}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12.5px] font-medium text-slate-800">{target.label || op.label}</span>
          {!expanded && brief && <span className="mt-0.5 block truncate text-[11.5px] text-slate-500">{brief}</span>}
          {!expanded && !brief && <span className="mt-0.5 block truncate text-[11.5px] text-slate-500">{op.label}</span>}
        </span>
      </button>
      {expanded && (
        <div className="space-y-1.5 border-t border-slate-100 px-2.5 py-2">
          {diffs.map((d) => (
            <DiffRow
              key={d.field}
              diff={d}
              editable={pending && isEditableText(d.field)}
              value={overrides[String(op.opIndex)]?.[d.field] ?? d.after}
              onChange={(v) => onOverride(op.opIndex, d.field, v)}
            />
          ))}
          {isDefinition && <DefinitionBlock op={op} />}
          {hasDetail && <OpDetailNote op={op} />}
          {diffs.length === 0 && !isDefinition && !hasDetail && (
            <p className="text-[11.5px] text-slate-500">这一项没有可展示的字段差异。</p>
          )}
        </div>
      )}
    </div>
  );
}

/** 批量明细表（可复用：旧逐项卡片组与批量分组） */
function ItemTable({
  items,
  pending,
  excluded,
  onToggle,
}: {
  items: ProposalItem[];
  pending: boolean;
  excluded: Set<string>;
  onToggle: (itemId: string) => void;
}) {
  return (
    <div className="max-h-72 overflow-auto border-t border-slate-100">
      <table className="w-full text-left text-[12px]">
        <thead className="sticky top-0 z-[1] bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
          <tr>
            <th className="w-8 px-2 py-1.5" />
            <th className="px-2 py-1.5 font-medium">对象</th>
            <th className="px-2 py-1.5 font-medium">变更</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <ItemRow
              key={item.itemId}
              item={item}
              pending={pending}
              checked={!excluded.has(item.itemId)}
              onToggle={() => onToggle(item.itemId)}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 资源专用影响面（删除类 / 默认筛选生成的 WHERE 等） */
function OpDetailNote({ op }: { op: ProposalOp }) {
  const note = typeof op.detail?.note === "string" ? op.detail.note : "";
  const items = op.detail?.items ?? [];
  if (!note && items.length === 0) return null;
  return (
    <div className="rounded bg-amber-50/60 px-2.5 py-2 text-[12px] leading-relaxed text-amber-900 ring-1 ring-amber-100">
      {note && <p className="font-medium">{note}</p>}
      {items.length > 0 && (
        <ul className="mt-1 max-h-32 overflow-auto text-[11.5px] text-amber-800">
          {items.map((x) => (
            <li key={x} className="truncate font-mono">
              {x}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 业务口径专用区块：全文可折叠，避免 8000 字 definition 把卡片 diff 撑爆 */
function DefinitionBlock({ op }: { op: ProposalOp }) {
  const text = typeof op.detail?.definitionText === "string" ? op.detail.definitionText : "";
  if (!text) return null;
  const before = typeof op.detail?.beforeDefinitionText === "string" ? op.detail.beforeDefinitionText : "";
  const bindings = Array.isArray(op.detail?.inputBindings) ? op.detail.inputBindings : [];
  const changed = Boolean(before && before !== text);
  return (
    <details className="border-t border-slate-100 px-2.5 py-2">
      <summary className="cursor-pointer select-none text-[12px] font-medium text-slate-700">
        业务定义 · {text.length} 字
        {bindings.length > 0 && <span className="ml-1 font-normal text-slate-500">· 输入绑定 {bindings.length} 条</span>}
        <span className="ml-1 font-normal text-slate-400">（点击展开）</span>
      </summary>
      <div className="mt-2 max-h-72 space-y-2 overflow-auto rounded-lg bg-slate-50/70 p-2.5 text-[12px] leading-relaxed text-slate-700 ring-1 ring-slate-200">
        {changed && (
          <div className="rounded bg-white px-2 py-1.5 ring-1 ring-slate-200">
            <p className="text-[10.5px] uppercase tracking-wide text-slate-400">修改前</p>
            <p className="whitespace-pre-wrap text-slate-500">{before}</p>
          </div>
        )}
        <div className="rounded bg-white px-2 py-1.5 ring-1 ring-slate-200">
          <p className="text-[10.5px] uppercase tracking-wide text-slate-400">{changed ? "修改后" : "定义全文"}</p>
          <p className="whitespace-pre-wrap">{text}</p>
        </div>
        {bindings.length > 0 && (
          <div>
            <p className="mb-1 text-[10.5px] uppercase tracking-wide text-slate-400">输入绑定</p>
            <ul className="space-y-0.5">
              {bindings.map((b) => (
                <li key={`${b.alias}-${b.path}`} className={cn("font-mono text-[11.5px]", b.resolved ? "text-slate-700" : "text-red-700")}>
                  {b.alias} → {b.path}
                  {!b.resolved && "（绑定失效）"}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}

function ItemRow({ item, pending, checked, onToggle }: { item: ProposalItem; pending: boolean; checked: boolean; onToggle: () => void }) {
  return (
    <tr className={cn("border-t border-slate-100 align-top", item.conflict && "bg-amber-50/60", !checked && "opacity-60")}>
      <td className="px-2 py-1.5">
        <input
          type="checkbox"
          checked={checked}
          disabled={!pending}
          onChange={onToggle}
          aria-label={`${item.tableName}${item.columnName ? `.${item.columnName}` : ""}`}
          className="h-3.5 w-3.5 rounded border-slate-300 text-brand-700 focus:ring-brand-500 disabled:opacity-50"
        />
      </td>
      <td className="px-2 py-1.5">
        <div className="font-medium text-slate-800">
          {item.tableName}
          {item.columnName && <span className="text-slate-500">.{item.columnName}</span>}
        </div>
        <div className="text-[11px] text-slate-500">
          {[item.datasourceName, item.schemaName].filter(Boolean).join(" · ")}
        </div>
        {item.conflict && (
          <ul className="mt-1 space-y-0.5">
            {item.conflict.reasons.map((r) => (
              <li key={r} className="flex items-start gap-1 text-[11px] leading-snug text-amber-800">
                <AlertTriangle className="mt-0.5 h-2.5 w-2.5 shrink-0" />
                <span>{r}</span>
              </li>
            ))}
          </ul>
        )}
      </td>
      <td className="px-2 py-1.5">
        <div className="flex flex-wrap gap-x-3 gap-y-0.5">
          {item.diffs.map((d) => (
            <span key={d.field} className="whitespace-nowrap">
              <span className="text-slate-500">{FIELD_LABEL[d.field] ?? d.field}：</span>
              <span className="text-slate-500 line-through">{valueText(d.before)}</span>
              <span className="mx-1 text-slate-400">→</span>
              <span className="font-medium text-slate-900">{valueText(d.after)}</span>
            </span>
          ))}
        </div>
      </td>
    </tr>
  );
}

function DiffRow({
  diff,
  editable,
  value,
  onChange,
}: {
  diff: ProposalDiff;
  editable: boolean;
  value: ProposalValue;
  onChange: (v: ProposalValue) => void;
}) {
  const label = FIELD_LABEL[diff.field] ?? diff.field;
  return (
    <div className="text-[12px] leading-relaxed">
      <span className="font-medium text-slate-600">{label}：</span>
      <div className="mt-0.5 grid gap-1 sm:grid-cols-2">
        <div className="rounded bg-slate-50 px-2 py-1 text-slate-500 ring-1 ring-slate-200">
          <span className="text-[10.5px] uppercase tracking-wide text-slate-400">Before</span>
          <p className="whitespace-pre-wrap">{valueText(diff.before) || "（空）"}</p>
        </div>
        <div className={cn("rounded px-2 py-1 ring-1", editable ? "bg-white ring-brand-200" : "bg-emerald-50/50 text-slate-800 ring-emerald-200")}>
          <span className="text-[10.5px] uppercase tracking-wide text-slate-400">After{editable ? " · 可直接编辑" : ""}</span>
          {editable ? (
            Array.isArray(value) ? (
              <input
                value={(value as string[]).join("、")}
                onChange={(e) => onChange(splitEntities(e.target.value))}
                placeholder="用、或逗号分隔"
                className="mt-0.5 w-full rounded border border-slate-200 px-1.5 py-0.5 text-[12.5px] outline-none focus:border-brand-700"
                aria-label={`${label}（修改后）`}
              />
            ) : (
              <textarea
                value={String(value ?? "")}
                onChange={(e) => onChange(e.target.value)}
                rows={diff.field === "description" ? 3 : 1}
                className="mt-0.5 w-full resize-y rounded border border-slate-200 px-1.5 py-0.5 text-[12.5px] outline-none focus:border-brand-700"
                aria-label={`${label}（修改后）`}
              />
            )
          ) : (
            <p className="whitespace-pre-wrap">{valueText(diff.after) || "（空）"}</p>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 展示工具 */

/** 可在卡内直接编辑的文本字段（设计文档 §7.2：域/表的文本属性） */
function isEditableText(field: string): boolean {
  return ["name", "description", "coreEntities", "displayName"].includes(field);
}

const FIELD_LABEL: Record<string, string> = {
  name: "域名",
  description: "描述",
  coreEntities: "核心实体",
  displayName: "中文名",
  aliases: "别名",
  keywords: "关键词",
  certified: "认证",
  enabled: "启用 / 纳入问数",
  timeDimension: "时间维度",
  domainId: "业务域",
  __delete: "删除",
  defaultDomainId: "默认业务域",
  comment: "注释",
  semanticType: "语义类型",
  role: "角色",
  classification: "敏感级",
  tags: "标签",
  key: "稳定标识",
  definition: "业务定义",
  status: "状态",
  version: "版本",
  effectiveFrom: "生效时间",
  owner: "维护人",
  inputs: "输入绑定",
  reviewNeeded: "待复核",
  edge: "关联",
  leftTableId: "左表（多端）",
  rightTableId: "右表（一端）",
  joinType: "连接方式",
  cardinality: "基数",
  conditions: "附加条件",
  displayColumns: "自动带出列",
  source: "来源",
  filter: "默认筛选",
  grain: "业务粒度",
  grainNote: "粒度说明",
};

/** 把长文本压成一行摘要里能看懂的片段 */
function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/** 把字段值转成一句可读文本（布尔值翻成中文，避免出现 "true → false" 这种不人话的 diff） */
function valueText(v: ProposalValue | undefined): string {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "boolean") return v ? "是" : "否";
  if (Array.isArray(v)) return v.join("、");
  return String(v);
}

function splitEntities(text: string): string[] {
  return text
    .split(/[、,，;；]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
