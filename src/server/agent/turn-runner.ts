/**
 * 「一轮」的通用执行体：建 SSE 帧、跑 runTask、落库。
 *
 * 入口：`POST /api/conversations/turn`。用户回答 `ask_user` 时不会新开一条流，
 * 而是唤醒同一轮里等待中的工具调用；原 SSE 继续推后续事件。
 */
import { runTask } from "./task-runner";
import { finishRunningTurn } from "./turn-registry";
import { finishTurn, touchConversation } from "./turns";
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
