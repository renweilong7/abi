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
import type { ProposalSession } from "@/server/govern/proposal-broker";
import type { AskUserSession } from "./ask-user";
import type { AgentEvent } from "./sdk";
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
  /**
   * 本轮事件出口。
   *
   * 新运行时（Pi 在沙箱里）由 app 侧的 runner 登记：Pi worker 的工具回调、
   * 内部 MCP 的治理提案事件需要把事件推回同一条 SSE/任务流。
   */
  emitEvent?: (event: AgentEvent) => void;
  /** 本轮治理提案的等待通道（仅 govern 模式、新运行时用） */
  proposalSession?: ProposalSession;
  /** 本轮的提问会话（Pi extension UI 的 bridge 复用现有 ask_user 状态机） */
  askSession?: AskUserSession;
  /** 本轮 execute_sql 实际碰到的数据源（MCP 工具回调收集，供 evidence 用） */
  executedDatasources?: Set<string>;
  /**
   * 中止这一轮用的控制器。
   *
   * 由 `runTask` 登记、绑定到 Agent 的 abort 信号上；`/api/conversations/turn/abort`
   * 通过它实现「用户点停止」。与 HTTP 请求的 `req.signal` **分开**：
   * 让请求连接断开（刷新页面）不等于让这一轮结束。
   */
  abort?: AbortController;
};

/** 会话 → 正在跑的轮次（一个会话同一时刻只有一轮在跑） */
const running = new Map<string, RunningTurn>();

/**
 * 按 turnId 索引的同一批轮次。
 *
 * 为什么需要两份：会话维度的那份用来说明「这个会话现在有没有在跑」；
 * 但**一轮的结束与中止必须按 turnId 定位** —— 同一会话里新一轮开始时，
 * 会话槽位会被覆盖，若还从会话槽位去结束旧的那一轮，就会认错对象
 * （实测后果：前一轮的成果被丢弃、轮次卡在 running）。
 */
const byTurn = new Map<string, RunningTurn>();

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
  const full: RunningTurn = { startedAt: Date.now(), abort: new AbortController(), ...state };
  if (conversationId) running.set(conversationId, full);
  // 按 turnId 单独记一份：会话槽位会被同一会话的下一轮覆盖，但这一份不会
  byTurn.set(full.turnId, full);
  return full;
}

export function getRunningTurn(conversationId: string): RunningTurn | undefined {
  return running.get(conversationId);
}

/** 按 turnId 取（结束 / 中止时定位到**这一轮**，而不是「会话当前的那一轮」） */
export function getRunningTurnById(turnId: string): RunningTurn | undefined {
  return byTurn.get(turnId);
}

export function unregisterRunningTurn(conversationId: string | null, turnId: string): void {
  // 只删自己：同名会话里可能已经有更新的一轮登记上来了
  if (conversationId && running.get(conversationId)?.turnId === turnId) running.delete(conversationId);
  byTurn.delete(turnId);
}

/**
 * 用户点了「停止」：中止这一轮。
 *
 * 只处理**确实登记过**的那一轮；找不到（已经跑完 / 进程重启过）返回 false，
 * 由调用方按幂等成功处理 —— 连点两次停止不该报错。
 */
export function abortRunningTurn(conversationId: string, turnId: string): boolean {
  void conversationId; // 归属校验在路由层已用 getConversation/getTurn 做过
  const state = byTurn.get(turnId);
  if (!state) return false;
  state.abort?.abort();
  return true;
}

/**
 * 把一轮的结果写进 `turns` 表（幂等：谁先到谁写，另一个跳过）。
 *
 * 两个调用方：发起它的 HTTP 流（收尾时），以及 `runTask` 的 finally
 * （连接早已断开的场景）。两边都可能写，所以用 `persisted` 标记去重。
 */
export async function finishRunningTurn(conversationId: string | null, turnId: string): Promise<void> {
  /**
   * 按 turnId 取状态，而不是从会话槽位里拿：
   * 同一会话的下一轮会覆盖会话槽位，此时若还按会话去取，拿到的是**别人**的 finish，
   * 会让这一轮的成果被静默丢弃（实测：两次续跑互相覆盖、轮次卡在 running）。
   */
  const state = byTurn.get(turnId) ?? (conversationId ? running.get(conversationId) : undefined);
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
  byTurn.clear();
}
