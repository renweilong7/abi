/**
 * 提案审批动作的公共实现（apply / reject / revert 三个子路由共用）
 *
 * 放在这里而不是某个 `route.ts` 里：Next.js 的路由文件只允许导出 HTTP 方法
 * 与少数配置项（`dynamic` / `maxDuration` 等），把业务辅助函数堆在里面，
 * 构建时会被当成非法的路由导出。
 *
 * 顺序要求：**先落库、再唤醒**。唤醒太早的话，等待中的工具可能拿到 `applied`
 * 并据此向用户总结「已生效」，而事务其实还没提交（甚至还会回滚）。
 */
import { requireUser } from "@/server/auth";
import { getProposalView, applyProposal, rejectProposal, revertProposal, RevertConflictError } from "@/server/govern/proposals";
import { settleProposal } from "@/server/govern/proposal-broker";

export type ProposalAction = "apply" | "reject" | "revert";

export type ProposalActionBody = {
  /** apply：反选掉的明细行（`ProposalItem.itemId`） */
  excludedItemIds?: string[];
  /** apply：卡内微调，键是 `opIndex`，值是 `PatchDiff.field` 同名的字段覆盖 */
  overrides?: Record<string, unknown>;
  /** apply / reject：只处理这些动作；不传 = 整份提案的全部未处理动作 */
  opIndexes?: number[];
  /** reject：取消原因（可选，写进 userEdits 留痕） */
  reason?: string;
};

function opIndexesOf(body: ProposalActionBody): number[] | undefined {
  if (!Array.isArray(body.opIndexes)) return undefined;
  return body.opIndexes.filter((x): x is number => Number.isInteger(x));
}

export async function runProposalAction(id: string, action: ProposalAction, body: ProposalActionBody): Promise<Response> {
  const user = await requireUser();

  if (action === "apply") {
    const r = await applyProposal(id, user, {
      excludedItemIds: Array.isArray(body.excludedItemIds)
        ? body.excludedItemIds.filter((x): x is string => typeof x === "string")
        : undefined,
      overrides: body.overrides === undefined ? undefined : (body.overrides as never),
      opIndexes: opIndexesOf(body),
    });
    const view = await getProposalView(id, user);
    if (view) {
      if (r.status === "applied") {
        settleProposal(view.conversationId, {
          status: "applied",
          proposalId: id,
          appliedCount: r.totalAppliedCount,
          rejectedCount: view.userEdits.rejectedOpIndexes?.length ?? 0,
        });
      } else if (r.status === "rejected") {
        settleProposal(view.conversationId, { status: "rejected", proposalId: id });
      }
    }
    return Response.json({ ok: true, ...r, proposal: view });
  }

  if (action === "reject") {
    const r = await rejectProposal(id, user, typeof body.reason === "string" ? body.reason : undefined, {
      opIndexes: opIndexesOf(body),
    });
    const view = await getProposalView(id, user);
    if (view) {
      if (r.status === "applied") {
        settleProposal(view.conversationId, {
          status: "applied",
          proposalId: id,
          appliedCount: r.totalAppliedCount,
          rejectedCount: view.userEdits.rejectedOpIndexes?.length ?? 0,
        });
      } else if (r.status === "rejected") {
        settleProposal(view.conversationId, { status: "rejected", proposalId: id });
      }
    }
    return Response.json({ ok: true, ...r, proposal: view });
  }

  /**
   * 撤销冲突单独成 409：前端要把它渲染成「这些对象已被别人改过」的清单，
   * 而不是一句笼统的失败。撤销不唤醒等待者 —— 应用早已结束时，等待通常也早已结束。
   */
  try {
    const r = await revertProposal(id, user);
    const view = await getProposalView(id, user);
    return Response.json({ ok: true, ...r, proposal: view });
  } catch (e) {
    if (e instanceof RevertConflictError) {
      return Response.json({ error: e.message, conflicts: e.conflicts }, { status: 409 });
    }
    throw e;
  }
}
