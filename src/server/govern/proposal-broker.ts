/**
 * ProposalBroker：让「用户点确认」唤醒正在等待的那次工具调用
 *
 * 设计文档：docs/ai-governance-design.md §6.2 第 4 步
 *
 * 交互模型（与 `ask-user.ts` 同一套思路，但**状态不在内存里**）：
 *
 *   1. 模型调 `govern_*` / `govern_submit` → 提案落库（pending）→ 向 SSE 推一个 `proposal` 事件
 *   2. 工具调用 await，等的是「这份提案被审批掉」这件事
 *   3. 用户逐个动作点「确认应用 / 取消」→ `POST /api/govern/proposals/[id]/{apply,reject}`（带 opIndexes）
 *      → 事务提交后调 `settle()`
 *   4. 等待中的工具拿到结局，把结构化结果交回模型，模型据此写总结
 *
 * **与 ask-user 的关键差别**：这里 broker 只是「唤醒开关」。
 * 审批的真相在数据库（`governance_proposals.status`），不在这张表里。所以：
 *   - 服务重启、SSE 断开、等待超时 → 工具返回 `pending_offline`，本轮结束；
 *     但提案卡还在历史对话里，随时可以点（走 REST，完全不依赖本模块）。
 *   - 页面刷新后重新接上：前端从 `GET /api/conversations?id=…` 拿到的 `proposals`
 *     就是当前状态，不存在「状态只在某个进程里」的问题。
 *
 * 会话按 **conversationId** 登记（与 ask-user 一致）：一轮的浏览器连接断了，
 * 用户从别处审批完，仍然能唤醒同一个等待中的调用。
 */

/** 工具愿意等待用户审批的最长时间 */
export const PROPOSAL_WAIT_MS = 10 * 60 * 1000;

/** 审批结局：与 `governance_proposals.status` 的终态一一对应 */
export type ProposalOutcome =
  | { status: "applied"; proposalId: string; appliedCount: number; rejectedCount?: number }
  | { status: "rejected"; proposalId: string }
  | { status: "timeout" | "run_ended" | "aborted" | "unavailable"; proposalId?: string };

type Pending = {
  proposalId: string;
  settle: (outcome: ProposalOutcome) => void;
};

/**
 * 一台 broker 服务一个会话里「正在进行的那次 run」。
 *
 * 一个会话同一时刻最多一个待审批提案（模型如果连续提交两份，第二份直接落库不在线等）。
 */
export type ProposalSession = {
  pending?: Pending;
  /** 该会话当前是否还有 run 活着（结束后的审批不会再有人等，但提案照常可点） */
  closed: boolean;
  /**
   * 当前 run 的身份。只有身份仍然匹配时才处理唤醒：
   * 上一轮结束晚于下一轮开始时，旧运行的唤醒不能串到新一轮上（与 ask-user 的 runId 同理）。
   */
  runId?: string;
};

const sessions = new Map<string, ProposalSession>();

/** 登记一段运行（Pi worker runner 开始时调用）；同一会话重复开始会先结束上一段的等待 */
export function registerProposalSession(conversationId: string | null | undefined): ProposalSession {
  if (!conversationId) return { closed: false };
  const existing = sessions.get(conversationId);
  existing?.pending?.settle({ status: "run_ended", proposalId: existing.pending.proposalId });
  const session: ProposalSession = { closed: false };
  sessions.set(conversationId, session);
  return session;
}

/** 一段运行结束（worker runner 的 finally 调用）：把还在等的提案收掉，但**不动数据库状态** */
export function closeProposalSession(session: ProposalSession | null | undefined): void {
  if (!session) return;
  session.closed = true;
  const p = session.pending;
  session.pending = undefined;
  p?.settle({ status: "run_ended", proposalId: p.proposalId });
}

/**
 * 等待用户审批。
 *
 * `signal` 来自 Pi 的工具调用：用户点「停止」时它会被 abort，这里立刻返回 `aborted`，
 * 不让这一轮挂在一个永远不会被点了的卡片上。
 */
export function waitForProposal(
  session: ProposalSession | null,
  proposalId: string,
  opts: { signal?: AbortSignal },
): Promise<ProposalOutcome> {
  if (!session || session.closed) return Promise.resolve({ status: "unavailable", proposalId });
  if (opts.signal?.aborted) return Promise.resolve({ status: "aborted", proposalId });
  // 同一会话同时只等一份提案：并发等待会让「用户点的是哪张卡」变得不可判断
  if (session.pending) return Promise.resolve({ status: "unavailable", proposalId });

  return new Promise<ProposalOutcome>((resolve) => {
    let done = false;
    const timer = setTimeout(() => finish({ status: "timeout", proposalId }), PROPOSAL_WAIT_MS);
    const onAbort = () => finish({ status: "aborted", proposalId });

    function finish(outcome: ProposalOutcome): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (session!.pending?.proposalId === proposalId) session!.pending = undefined;
      resolve(outcome);
    }

    session!.pending = { proposalId, settle: finish };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 审批完成，唤醒等待中的工具调用。
 *
 * 由 REST 路由在**数据库事务提交之后**调用：唤醒与状态变更的先后顺序很重要 ——
 * 先唤醒再提交，模型可能拿到 `applied` 而库里其实还回滚了。
 *
 * 返回是否真的唤醒了某个等待者（false = 没人在等，属于正常情况：
 * 用户可能是在刷新页面后从历史对话里点的）。
 */
export function settleProposal(conversationId: string, outcome: ProposalOutcome): boolean {
  const s = sessions.get(conversationId);
  const p = s?.pending;
  // 没在等这份提案：可能是已经超时 / 已结束，不算错误
  if (!s || !p || (outcome.proposalId && p.proposalId !== outcome.proposalId)) return false;
  p.settle(outcome);
  return true;
}

/** 某会话当前正在等哪份提案（重连接口 `GET /api/conversations/turn` 用它回放） */
export function getPendingProposal(conversationId: string): string | null {
  const s = sessions.get(conversationId);
  return s?.pending && !s.closed ? s.pending.proposalId : null;
}

/** 测试用：清空所有会话状态 */
export function resetProposalSessions(): void {
  for (const s of sessions.values()) {
    const p = s.pending;
    s.pending = undefined;
    p?.settle({ status: "run_ended", proposalId: p.proposalId });
  }
  sessions.clear();
}

/** 让模型知道等待出了什么事（与 ask-user 的 reasonMessage 同一风格：给可执行的下一步） */
export function proposalOutcomeMessage(outcome: ProposalOutcome): string {
  switch (outcome.status) {
    case "applied":
      return outcome.rejectedCount
        ? `用户已逐条处理这份提案：${outcome.appliedCount} 项已应用，${outcome.rejectedCount} 个动作被取消。请按实际应用结果简短总结，并提醒可以撤销已应用部分。`
        : "用户已确认并应用了这份提案。请简短总结改了哪些对象，并提醒可以一键撤销。";
    case "rejected":
      return "用户取消了这份提案，没有做任何修改。请不要再次提交同样的提案，先问清楚哪里需要调整。";
    case "timeout":
      return "等了 10 分钟用户仍未审批。提案卡已保留在对话记录里，用户可以随时点「确认应用」。请结束本轮，告诉用户在对话记录里点击确认即可。";
    case "aborted":
      return "用户中止了本轮，提案未执行。";
    case "run_ended":
      return "本轮已结束，提案未执行（卡片仍可在对话记录里审批）。";
    default:
      return "当前环境无人等待审批。提案已保存，用户可以稍后在对话记录里确认。";
  }
}
