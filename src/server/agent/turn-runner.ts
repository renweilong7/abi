/**
 * 「一轮」的通用执行体：建 SSE 帧、跑 runTask、落库。
 *
 * 两个入口共用：
 *   - `POST /api/conversations/turn`   新的一轮（提问 → 执行 → 落库）
 *   - `POST /api/conversations/turn/answer`  用户回答 `ask_user` 之后**继续**同一轮
 *
 * 为什么继续要复用同一套流：对前端来说「等用户回答 → 继续跑 → done」本来就是一整轮，
 * 第二轮流不能变成一张新的问题卡，也不能另起一条 turn 记录。
 */
import { runTask } from "./task-runner";
import { finishRunningTurn } from "./turn-registry";
import { finishTurn, getTurn, loadConversationHistory, touchConversation } from "./turns";
import { loadTurnMessages } from "./turn-session-store";
import { openTurnBus, endTurnBus, publishTurnEvent } from "./turn-bus";
import type { SessionUser } from "@/server/auth";
import type { TaskInput, TaskPhase, TaskStep, TaskStreamEvent } from "./run-stream";

/** 所有轮次流共用的响应头：SSE 不能被缓冲 */
export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

export type TurnStreamParams = {
  /** = turns.id */
  turnId: string;
  conversationId: string;
  user: SessionUser;
  input: TaskInput;
  history: { question: string; answer: string; sql?: string; tables?: string[] }[];
  signal: AbortSignal;
  /** 继续上一次被打断的轮次：不重发 task_start（避免前端多出一张「新一轮」卡片） */
  resuming?: boolean;
  /** 跨进程恢复续跑时，用本轮的对话原文重建 session（见 turn-session-store.ts） */
  resumeMessages?: unknown[];
  /** 流开始前先发出的帧（如 turn_start） */
  before?: unknown;
};

/**
 * 构造一轮的 SSE 响应。
 *
 * 落库规则：**只有真正开跑的路径才 finishTurn**。
 *   - 正常跑完 → 写终态
 *   - 在「等用户回答」阶段连接断开 → 轮次保持 `running`，
 *     用户回到页面时由 `/api/conversations/turn?conversationId=…` 重新接上（任务还在进程里跑）
 */
export function streamTurn(params: TurnStreamParams): Response {
  const encoder = new TextEncoder();
  const steps: TaskStep[] = [];
  const phases: TaskPhase[] = [];

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;

      /**
       * 事件先**发布到这一轮的总线**，再写给发起它的连接。
       *
       * 顺序与「连接是否活着」无关：连接断了（刷新）这一轮照样跑，
       * 之后接上来的连接（作答 / 刷新后重挂）从总线补历史、跟实时。
       * 只写 `controller` 的话，第二个连接就永远看不到中间发生的事。
       */
      const send = (event: unknown) => {
        publishTurnEvent(params.turnId, event as TaskStreamEvent);
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          closed = true;
        }
      };
      const heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          closed = true;
        }
      }, 15_000);

      /**
       * 连接断开（刷新 / 切页 / 断网）只停止**往这条连接写帧**，不中止本轮。
       *
       * 两件事分开：
       *   - `params.signal`（= 请求的 signal）：客户端走了 → 收紧 `closed`，后面不再 enqueue
       *   - 中止本轮：只有用户点「停止」显式调用 abort 才发生（见 turn-registry 的 abort）
       * 若把前者当后者，刷新一次就等于取消了这一轮，`turn-registry` 承诺的
       * 「刷新回来能接上还在等答案的那一轮」就无法成立。
       */
      const onClientGone = () => {
        closed = true;
      };
      if (params.signal.aborted) closed = true;
      else params.signal.addEventListener("abort", onClientGone, { once: true });

      // 一轮开始时建总线：即使没有任何订阅者，也要能补历史
      openTurnBus(params.turnId);

      if (params.before) send(params.before);

      try {
        await runTask({
          taskId: params.turnId,
          conversationId: params.conversationId,
          user: params.user,
          input: params.input,
          history: params.history,
          /**
           * 这里**不传** `params.signal`：runTask 会用登记表里的中止控制器
           * （用户点停止才触发）。传过来会让「连接断开＝中止本轮」的死循环复现。
           */
          resuming: params.resuming,
          resumeMessages: params.resumeMessages,
          emit: (event) => {
            if (event.type === "step") {
              const i = steps.findIndex((s) => s.id === event.step.id);
              if (i >= 0) steps[i] = event.step;
              else steps.push(event.step);
            } else if (event.type === "phase") {
              phases.push(event.phase);
            }
            send(event);
          },
        });

        /**
         * 落库统一走登记表：`runTask` 的 finally 也可能已经写过了（连接断掉的场景），
         * `finishRunningTurn` 只让先到的那一方写。这里 **await**，因为下一句要更新
         * 会话时间戳、前端随后会刷新列表，读到的必须是写完之后的状态。
         */
        await finishRunningTurn(params.conversationId, params.turnId).catch(() => undefined);
        await touchConversation(params.conversationId);
      } catch (e) {
        const message = (e as Error).message ?? "本轮执行失败";
        send({ type: "failed", taskId: params.turnId, message, durationMs: 0 });
        await finishTurn({
          id: params.turnId,
          status: "error",
          steps,
          phases,
          outcome: null,
          error: message,
          durationMs: 0,
        }).catch(() => undefined);
      } finally {
        clearInterval(heartbeat);
        params.signal.removeEventListener("abort", onClientGone);
        // 通知所有订阅者（含作答后/刷新后挂上来的连接）收流
        endTurnBus(params.turnId);
        closed = true;
        try {
          controller.close();
        } catch {
          /* 客户端已断开 */
        }
      }
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

/**
 * 用户回答完 `ask_user` 之后，**接上同一轮**继续跑。
 *
 * ## 为什么需要这个函数，以及它不再做什么
 *
 * `ask_user` 的工具 Promise 挂着时，**第一个请求的 `session.prompt()` 并没有返回**
 * （实测：`isIdle === false`）。所以「继续执行」在进程内根本不需要重新发起：
 * 用户作答把那个 Promise resolve 掉，同一个 `prompt()` 就接着往下跑，
 * 第一个请求的 SSE 流会继续推送后续事件。这条路径由 `streamTurn` 内部的
 * `runTask → runAgent` 天然完成。
 *
 * 早期实现是在这里**再跑一次 `runTask`**（重建 session、重发原始问题），
 * 导致：①用户的回答根本没进上下文（模型于是重复提问）；②两次执行争抢同一个
 * 进程内登记槽位，成果互相覆盖、轮次卡在 running。
 *
 * 现在本函数只在**重连**场景返回一个有意义的响应（把这一轮已有的输出接给新连接）；
 * 进程内正常作答时调用方应当直接用原流，见 `/api/conversations/turn/answer`。
 */
export async function resumeTurnStream(params: {
  userId: string;
  turnId: string;
  conversationId: string;
  user: SessionUser;
  signal: AbortSignal;
  /** 会话模式（来自 `conversations.mode`）：续跑必须沿用同一套工具集 */
  mode?: "ask" | "govern" | "chart";
  /**
   * 这一轮在进程里是否还有活的 session。
   *
   * - `true`：作答已唤醒原 `prompt()`，**不要再跑一遍**。返回一个「已在执行」的响应，
   *   调用方（前端）应当继续读原来那条 SSE。
   * - `false`：进程重启过，内存里的等待已消失。此时才需要用落库的消息重建 session 续跑。
   */
  hasLiveSession: boolean;
}): Promise<Response | null> {
  const turn = await getTurn(params.turnId, params.userId);
  if (!turn || turn.conversationId !== params.conversationId) return null;

  /**
   * 进程内还活着：什么都不做。
   *
   * 绝不能在这里再 `runTask` —— 那会建出第二个 session，和正在跑的那个抢上下文，
   * 正是修复前「问两遍 + 成果互相覆盖」的根因。
   * 返回 `null` 让调用方知道「不需要新的流」。
   */
  if (params.hasLiveSession) return null;

  /**
   * 跨进程恢复：进程重启后，用本轮的对话原文重建 session 再继续。
   *
   * 恢复出来的消息里有 `ask_user` 的 toolResult（用户已答的内容），
   * 所以模型不会重复提问。输入仍用原始问题，历史仍只取本轮之前的轮次 ——
   * 本轮自己的过程已经在 `resumeMessages` 里了，不能再被当历史复述一遍。
   */
  const input: TaskInput = {
    question: turn.question,
    ...(Object.keys(turn.scope).length > 0 ? { scope: turn.scope } : {}),
    ...(params.mode ? { mode: params.mode } : {}),
  };

  const history = await loadConversationHistory(params.conversationId, params.userId);
  const resumeMessages = await loadTurnMessages(params.turnId);

  return streamTurn({
    turnId: turn.id,
    conversationId: params.conversationId,
    user: params.user,
    input,
    history,
    signal: params.signal,
    resuming: true,
    resumeMessages,
  });
}
