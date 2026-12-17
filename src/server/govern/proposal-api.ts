/**
 * 治理工具与 app 运行时之间的提案通道契约。
 *
 * 旧 app 内 Pi SDK 运行时已经删除；现在由内部 MCP route 在每次工具执行时
 * 从当前活跃轮次解析出 ProposalSession 与事件出口。
 */
import type { ProposalSession } from "./proposal-broker";

/** 一轮（一次用户提问）里最多提交几份治理提案 */
export const MAX_PROPOSALS_PER_RUN = 3;

/** 治理工具执行所需的提案通道 */
export type ProposalToolApi = {
  /** 本次 run 的提案会话 */
  session: ProposalSession;
  /** 向 SSE 推 `proposal` 事件（前端据此立刻渲染卡片） */
  emitProposal: (proposalId: string) => void;
};
