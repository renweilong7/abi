/**
 * propose_governance：生成治理变更提案（**仅治理模式，不进 MCP**）
 *
 * 设计文档：docs/ai-governance-design.md §6.2
 *
 * 这个工具**不执行任何变更**。它做四件事：
 *   1. 校验权限（catalog:write）与会话身份（必须来自内置 Agent 的治理会话）
 *   2. 展开并规范化操作（批量条件 → 显式 id 与 before/after），幂等剔除、冲突扫描
 *   3. 落库成 `pending` 提案 + 向前端推 `proposal` 事件（SSE）
 *   4. 有界等待用户审批：当场点了就返回结果让模型收尾，没点就返回 pending_offline 结束本轮
 *
 * 为什么「等待」是工具的一部分而不是另起一轮：
 * 用户点确认后模型需要知道结果（应用了几项、跳过了几项），才能对用户说「改好了，你可以撤销」。
 * 如果工具直接返回、让用户在别的接口点，模型这一轮就永远不知道有没有真的执行，
 * 只能含糊地说「已提交，请去点确认」——那句含糊的话正是 §8.1 第 4 条要禁止的「口头承诺」。
 *
 * 进度上界：一轮（turn）最多提交 3 份提案（与 ask_user 的 MAX_ASKS_PER_RUN 同理，
 * 防止模型用「反复提交」代替把一件事说清楚）。额度按 turnId 查库计数，不跨轮累计。
 */
import { z } from "zod";
import { can } from "@/server/auth";
import { ToolError, type ToolContext } from "@/server/tools/context";
import { proposeGovernanceInput, type ProposeGovernanceResult } from "@/server/govern/proposal-types";
import { countSubmittedProposalsOfTurn, createProposal, getProposalView } from "@/server/govern/proposals";
import {
  closeProposalSession,
  proposalOutcomeMessage,
  registerProposalSession,
  waitForProposal,
  type ProposalOutcome,
  type ProposalSession,
} from "@/server/govern/proposal-broker";
import { MAX_OPS, MAX_BATCH_SIZE } from "@/server/govern/proposal-types";

/** 一轮（一次用户提问）里最多提交几份提案 */
export const MAX_PROPOSALS_PER_RUN = 3;

/**
 * 工具执行的上下文（由 `sdk.ts` 在治理模式下注入）。
 *
 * 用回调而不是直接 import broker：工具层不该自己持有进程级状态，
 * 会话身份与事件推送都属于「这轮 run」的事，由 runAgent 统一管理。
 */
export type ProposalToolApi = {
  /** 本次 run 的提案会话 */
  session: ProposalSession;
  /** 向 SSE 推 `proposal` 事件（前端据此立刻渲染卡片） */
  emitProposal: (proposalId: string) => void;
};

export const proposeGovernanceHandler = async (
  raw: unknown,
  ctx: ToolContext,
  api: ProposalToolApi | undefined,
): Promise<ProposeGovernanceResult> => {
  if (!can(ctx.user, "catalog:write")) {
    throw new ToolError("没有治理写权限（需要 catalog:write）", "forbidden");
  }
  if (!api) {
    throw new ToolError("提案通道不可用：当前不在治理会话中", "unsupported" as never);
  }
  const { session } = api;
  const parsed = proposeGovernanceInput.safeParse(raw ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path?.join(".") ?? "";
    throw new ToolError(`提案入参不合法${path ? `（${path}）` : ""}：${first?.message ?? "未知错误"}`, "invalid_input");
  }
  const input = parsed.data;
  if (!ctx.conversationId || !ctx.turnId) {
    throw new ToolError("提案需要会话与轮次信息，当前上下文缺失", "internal");
  }

  /**
   * 额度按轮计算：查**这一轮**已经提交过几份（数据库是真相，跨进程续跑也不会丢）。
   * 超过上限就收手，让用户先审已经生成的卡片。
   */
  const submitted = await countSubmittedProposalsOfTurn(ctx.conversationId, ctx.turnId);
  if (submitted >= MAX_PROPOSALS_PER_RUN) {
    throw new ToolError(
      `本轮已经提交过 ${MAX_PROPOSALS_PER_RUN} 份提案，不能再提交了。请用一句话总结已经提交的内容，让用户在对话记录里审批。`,
      "invalid_input",
    );
  }

  /**
   * 展开 + 落库。`createProposal` 里的 `expandProposal` 是只读的：
   * 存在性校验、幂等剔除、冲突扫描都发生在这里，资产表零改动。
   */
  let created;
  try {
    created = await createProposal({
      input,
      conversationId: ctx.conversationId,
      turnId: ctx.turnId,
      user: ctx.user,
    });
  } catch (e) {
    const msg = (e as Error).message ?? "提案生成失败";
    // 「无需修改」不是错误，而是一个有价值的结论：告诉模型别建卡片、直接回应用户
    if (msg.includes("无需修改")) {
      const skipped = await countSkipped(input);
      return {
        status: "noop",
        skippedAlreadyMatchedCount: skipped,
        message:
          `无需修改：目标已经是目标状态（${skipped} 项均满足条件），没有生成提案卡。` +
          "请直接告诉用户「已经是这个状态，不需要改动」，不要声称已修改。",
      };
    }
    throw new ToolError(msg, "invalid_input");
  }

  api.emitProposal(created.row.id);

  const outcome = await waitForProposal(session, created.row.id, {});
  const view = await getProposalView(created.row.id, ctx.user);
  return toToolResult(created.row.id, created.expanded.preview, outcome, view?.status ?? "pending");
};

function toToolResult(
  proposalId: string,
  preview: { conflictCount: number; skippedAlreadyMatchedCount: number },
  outcome: ProposalOutcome,
  status: string,
): ProposeGovernanceResult {
  if (outcome.status === "applied") {
    return {
      status: "applied",
      proposalId,
      appliedCount: outcome.appliedCount,
      skippedCount: preview.conflictCount + preview.skippedAlreadyMatchedCount,
      revertable: true,
      message: proposalOutcomeMessage(outcome),
    };
  }
  if (outcome.status === "rejected") {
    return { status: "rejected", proposalId, message: proposalOutcomeMessage(outcome) };
  }
  // 超时 / 本轮结束 / 停止：卡片仍在对话记录里可点，这里如实告诉模型「还没执行」
  return {
    status: "pending_offline",
    proposalId,
    pendingCount: 0,
    message: `${proposalOutcomeMessage(outcome)}当前状态：${status === "pending" ? "待确认" : status}。`,
  };
}

/** 展开一份「全是已满足项」的提案，数出被剔除的项数（只用于 noop 的说明文案） */
async function countSkipped(input: z.infer<typeof proposeGovernanceInput>): Promise<number> {
  const { expandProposal } = await import("@/server/govern/proposals");
  // expandProposal 对空结果不抛错，可以直接拿到 skipped 计数
  const exp = await expandProposal(input);
  return exp.preview.skippedAlreadyMatchedCount;
}

export const proposeGovernanceToolDescription =
  "生成一份治理变更提案卡，交给人审批。**这是治理模式下唯一的写入口**：" +
  "任何修改（改域描述、设默认域、归表、改表/字段属性、移出问数召回）都必须经过它，" +
  "否则不会发生 —— 不要在没有调用它的情况下说「已修改 / 已提交 / 已生效」。" +
  `调用前必须先用 govern_inspect 取到真实的 objectId / columnId（不要拼 id、不要用表名当 id），` +
  `并把批量条件展开成显式列表（每个 objectIds / columnIds 最多 ${MAX_BATCH_SIZE} 个，一次最多 ${MAX_OPS} 组操作）。` +
  "标题一句话说清改什么；summary 写清依据（读了哪些表、怎么判断的边界），审批人靠它决定批不批。" +
  "调用后本轮会暂停等用户点「确认应用 / 取消」：当场处理了就拿到结果并做简短总结；" +
  "用户没处理则返回 pending_offline，本轮结束，卡片会留在对话记录里，**不要重复提交同一份提案**。" +
  "如果所有目标本来就已经满足条件，工具会返回 noop，请直接告诉用户「无需修改」。";

export const proposeGovernanceTool = {
  name: "propose_governance",
  description: proposeGovernanceToolDescription,
  input: proposeGovernanceInput,
  handler: proposeGovernanceHandler,
};

export { closeProposalSession, registerProposalSession };
