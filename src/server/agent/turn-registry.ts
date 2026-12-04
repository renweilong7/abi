/**
 * 「正在跑的轮次」登记表（进程内）
 *
 * 解决的是**一轮的生命周期长于一次 HTTP 请求**这件事：
 *   - 模型用 `ask_user` 提问后，这一轮会停下来等用户，可能等到浏览器已经关了；
 *   - 用户刷新 / 换标签页回来时，要能找到那一轮并接上（`GET /api/conversations/turn`）；
 *   - 那一轮最终跑完时，已经没有「发起它的请求」可以负责落库了，必须由任务自己写。
 *
 * 单进程假设：与 `ask-user.ts` 一致，状态只在本进程内存里。多实例部署时需要换成共享存储
 * （那时提问答复也要同时换，见 `ask-user.ts` 的说明）。
 */
import type { SessionUser } from "@/server/auth";
import { finishTurn } from "./turns";
import type { TaskInput, TaskOutcome, TaskPhase, TaskStatus, TaskStep, TraceItem } from "./run-stream";

export type TurnFinishSnapshot = {
  status: TaskStatus;
  steps: TaskStep[];
  phases: TaskPhase[];
  outcome: TaskOutcome | null;
  trace: TraceItem[];
  error?: string;
  durationMs: number;
};

export type RunningTurn = {
  turnId: string;
  input: TaskInput;
  user: SessionUser;
  startedAt: number;
  /** 跑完后由 `runTask` 填上；HTTP 层（或本模块）据此落库 */
  finish?: TurnFinishSnapshot;
  /** 是否已经写过库（避免 HTTP 层与 finally 各写一次） */
  persisted?: boolean;
};

/** 会话 → 正在跑的轮次（一个会话同一时刻只有一轮在跑） */
const running = new Map<string, RunningTurn>();

/** 本轮输入快照（`resuming` 时用来重建 `TaskInput`） */
export type TurnInputSnapshot = TaskInput;

export type TurnStreamInfo = {
  running: boolean;
  turnId: string | null;
  input: TaskInput | null;
  /** 是否正在等用户回答（前端据此把输入框切成作答态） */
  awaitingAnswer: boolean;
  question: QuestionSnapshot | null;
};

export type QuestionSnapshot = {
  id: string;
  turnId: string | null;
  question: string;
  options?: string[];
  allowCustom: boolean;
  kind: "clarify" | "confirm";
  context?: string;
};

export function registerRunningTurn(
  conversationId: string | null,
  state: Omit<RunningTurn, "startedAt">,
): RunningTurn {
  const full: RunningTurn = { startedAt: Date.now(), ...state };
  if (conversationId) running.set(conversationId, full);
  return full;
}

export function getRunningTurn(conversationId: string): RunningTurn | undefined {
  return running.get(conversationId);
}

export function unregisterRunningTurn(conversationId: string | null, turnId: string): void {
  if (!conversationId) return;
  // 只删自己：同名会话里可能已经有更新的一轮登记上来了
  if (running.get(conversationId)?.turnId === turnId) running.delete(conversationId);
}

/**
 * 把一轮的结果写进 `turns` 表（幂等：谁先到谁写，另一个跳过）。
 *
 * 两个调用方：发起它的 HTTP 流（收尾时），以及 `runTask` 的 finally
 * （连接早已断开的场景）。两边都可能写，所以用 `persisted` 标记去重。
 */
export async function finishRunningTurn(conversationId: string | null, turnId: string): Promise<void> {
  const state = conversationId ? running.get(conversationId) : undefined;
  const finish = state?.turnId === turnId ? state.finish : undefined;
  if (!state || !finish || state.persisted) {
    unregisterRunningTurn(conversationId, turnId);
    return;
  }
  state.persisted = true;
  try {
    await finishTurn({ id: turnId, ...finish });
  } finally {
    unregisterRunningTurn(conversationId, turnId);
  }
}

/** 测试用：清空登记 */
export function resetRunningTurns(): void {
  running.clear();
}
