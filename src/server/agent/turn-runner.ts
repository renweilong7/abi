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
import type { SessionUser } from "@/server/auth";
import type { TaskInput, TaskPhase, TaskStep } from "./run-stream";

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

      const send = (event: unknown) => {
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

      if (params.before) send(params.before);

      try {
        await runTask({
          taskId: params.turnId,
          conversationId: params.conversationId,
          user: params.user,
          input: params.input,
          history: params.history,
          signal: params.signal,
          resuming: params.resuming,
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
 * 输入与历史都从库里复原（这一轮最初是怎么发起的，就按同样的条件继续），
 * 只是多带一个 `resuming`：不重发 `task_start`，前端不会多出一张「新一轮」卡片。
 */
export async function resumeTurnStream(params: {
  userId: string;
  turnId: string;
  conversationId: string;
  user: SessionUser;
  signal: AbortSignal;
  /** 会话模式（来自 `conversations.mode`）：续跑必须沿用同一套工具集 */
  mode?: "ask" | "govern";
}): Promise<Response | null> {
  const turn = await getTurn(params.turnId, params.userId);
  if (!turn || turn.conversationId !== params.conversationId) return null;

  /**
   * 复原这一轮最初的范围（而不是「它当时查了哪个库」）：
   * 用户回答完追问后，模型仍应在同一个范围内继续挑表，不该因为上一段刚好查过 A 库就锁死在 A 库。
   *
   * **模式也要复原**：治理轮次在续跑时必须继续用治理工具集。`mode` 不在 turns 表上
   * （它属于会话），由调用方从 `conversations.mode` 读到后传进来。
   */
  const input: TaskInput = {
    question: turn.question,
    ...(Object.keys(turn.scope).length > 0 ? { scope: turn.scope } : {}),
    ...(params.mode ? { mode: params.mode } : {}),
  };

  /**
   * 历史只取**本轮之前**的轮次：本轮自己的提问不能出现在自己的上下文里
   * （否则模型会把「这一轮还没答出来的问题」当成已经发生过的事实）。
   */
  const history = await loadConversationHistory(params.conversationId, params.userId);

  return streamTurn({
    turnId: turn.id,
    conversationId: params.conversationId,
    user: params.user,
    input,
    history,
    signal: params.signal,
    resuming: true,
  });
}
