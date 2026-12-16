"use client";

/**
 * 会话式流消费
 *
 * 与旧「任务流」的差别：**一次会话里可以有任意多轮**。
 * 状态是「会话 + 轮次列表」，新一轮在追加时流式填充自己那条，
 * 其它轮次保持不变（历史回放与正在执行的那轮互不干扰）。
 *
 * 为什么手写不用 EventSource：要 POST 请求体；用 fetch + ReadableStream 解析 SSE 帧。
 */
import { useCallback, useRef, useState } from "react";
import type {
  TaskPhase,
  TaskStatus,
  TaskStep,
  TaskOutcome,
  TraceItem,
  TurnItem,
  TurnQuestion,
  TurnStreamEvent,
  TurnStreamInfo,
  TaskScope,
  ProposalView,
  ConversationMode,
} from "./chat-types";
import { createTurnCursor, drainFrames, patchTurn } from "./turn-stream-frames";

const emptyTurn = (turnId: string, seq: number, question: string): TurnItem => ({
  turnId,
  seq,
  question,
  status: "running",
  phases: [],
  steps: [],
  outcome: {},
  trace: [],
  streamText: "",
  durationMs: 0,
  startedAt: Date.now(),
});

export function useConversationStream() {
  const [turns, setTurns] = useState<TurnItem[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  /** 正等着用户回答的那个问题（有它时输入框变成作答框，停止按钮隐藏） */
  const [pendingQuestion, setPendingQuestion] = useState<TurnQuestion | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  /** 当前正在执行的那一轮（用户点「停止」时要明确告诉服务端中止哪一轮） */
  const activeTurnIdRef = useRef<string | null>(null);
  conversationIdRef.current = conversationId;

  /**
   * 拉取一份提案并挂到对应轮次上（已存在则原地替换：审批之后的卡片状态要跟着变）。
   *
   * **同时驱动轮次状态**：提案落成 pending 就意味着这一轮停在了「等用户审批」，
   * 与 `ask_user` 的 `question` 事件一样要让轮次进入 `waiting`。
   * 如果不切，摘要行会一直显示「执行中」并转圈 —— 而它其实在等人，没有在跑任何东西。
   */
  const loadProposal = useCallback(async (proposalId: string, turnId: string) => {
    try {
      const view = await apiGet<ProposalView>(`/api/govern/proposals/${proposalId}`);
      setTurns((prev) => patchTurn(prev, [turnId], (t) => upsertProposal(t, view)));
    } catch {
      /* 提案被删 / 无权限：静默，不打断对话流 */
    }
  }, []);

  /**
   * 审批完成后用最新视图替换卡片（局部更新，不整轮重刷）。
   *
   * 这里承担 `question_closed` 的等价职责：提案处理掉之后，如果这一轮还在等它，
   * 状态要从 `waiting` 退回 `running` —— 因为模型拿到结果后会接着写总结。
   * 不回退的话，取消提案后界面会永远卡在「等你确认」。
   */
  const replaceProposal = useCallback((view: ProposalView) => {
    setTurns((prev) => prev.map((t) => (t.turnId === view.turnId ? upsertProposal(t, view) : t)));
  }, []);

  /**
   * 把服务端的一轮事件接到本地状态上（新提问 / 继续执行两条流共用）。
   *
   * `patch` 只在**当前这一轮**上生效。`id` 由 `pipeStream` 的游标逐帧给出（首轮在收到
   * `turn_start` 之前是本地占位 id，之后换成服务端真 id）；`aliases` 是同一轮用过、
   * 本地可能还挂着的旧 id —— 首帧因为 React batching 的先后，偶尔会落在切换之前。
   */
  const applyEvent = useCallback((event: TurnStreamEvent, id: string, aliases: (string | null)[] = []) => {
    const patch = (fn: (t: TurnItem) => TurnItem) => {
      setTurns((prev) => patchTurn(prev, [id, ...aliases], fn));
    };
    switch (event.type) {
      case "turn_start":
        patch((t) => ({
          ...t,
          turnId: event.turnId,
          seq: event.seq,
          question: event.question,
          startedAt: event.startedAt,
        }));
        setConversationId(event.conversationId);
        // 记住这一轮：「停止」按钮据此告诉服务端中止哪一轮
        activeTurnIdRef.current = event.turnId;
        break;
      case "phase":
        patch((t) => (t.phases.some((p) => p.phase === event.phase.phase) ? t : { ...t, phases: [...t.phases, event.phase] }));
        break;
      case "step":
        patch((t) => {
          const i = t.steps.findIndex((s) => s.id === event.step.id);
          return {
            ...t,
            // 有步骤在跑：说明模型已经拿到答复继续干活，不再是「等你回答」
            status: t.status === "waiting" ? "running" : t.status,
            steps: i >= 0 ? t.steps.map((s, j) => (j === i ? event.step : s)) : [...t.steps, event.step],
          };
        });
        break;
      case "text":
        patch((t) => ({ ...t, streamText: t.streamText + event.delta }));
        break;
      case "outcome":
        patch((t) => ({ ...t, outcome: { ...t.outcome, ...event.outcome } }));
        break;
      case "trace":
        patch((t) => ({ ...t, trace: event.items }));
        break;
      case "question": {
        const q: TurnQuestion = {
          id: event.id,
          turnId: event.turnId,
          question: event.question,
          options: event.options,
          allowCustom: event.allowCustom,
          kind: event.kind,
          context: event.context,
        };
        patch((t) => ({ ...t, status: "waiting", questions: [...(t.questions ?? []).filter((x) => x.id !== q.id), q] }));
        setPendingQuestion(q);
        break;
      }
      case "question_closed": {
        patch((t) => {
          const questions = (t.questions ?? []).map((x) =>
            x.id === event.id ? { ...x, answer: event.answer ?? x.answer, closedReason: event.reason } : x,
          );
          // 问题关掉了，但同一轮可能还有一个 pending 提案在等 —— 状态统一从事实重新推导
          const next = { ...t, questions };
          return { ...next, status: deriveWaitingStatus(next) };
        });
        setPendingQuestion((cur) => (cur?.id === event.id ? null : cur));
        break;
      }
      case "proposal": {
        /**
         * 提案事件只带 id：完整内容（明细、冲突、状态）单独拉取。
         *
         * 为什么不把内容放进事件：卡片状态会随审批变化，事件里的快照一刷就过期；
         * 拉接口拿到的永远是当前真相。
         *
         * 与 `ask_user` 的 `question` 完全对称：**本轮没有结束，只是停下来等人**。
         */
        patch((t) => ({ ...t, status: "waiting" }));
        const turnId = event.turnId ?? id;
        void loadProposal(event.proposalId, turnId);
        break;
      }
      case "done":
        patch((t) => ({ ...t, status: event.status, durationMs: event.durationMs, error: event.error }));
        setPendingQuestion(null);
        activeTurnIdRef.current = null;
        break;
      case "failed":
        patch((t) => ({ ...t, status: "error", error: event.message, durationMs: event.durationMs }));
        setPendingQuestion(null);
        activeTurnIdRef.current = null;
        break;
      default:
        break;
    }
  }, [loadProposal]);

  /**
   * 消费一轮 SSE 流（直到结束或被 abort），**只负责解析**。
   *
   * 事件落到哪个 id 由 `createTurnCursor` 决定（见 `turn-stream-frames.ts`）：
   * 首轮从占位 id 起，`turn_start` 之后换成服务端真 id。这一步必须发生在这里 ——
   * 用外部闭包里的变量当落点，切换后闭包仍是旧值，事件会全部贴到不存在的轮次上，
   * 界面就只剩「正在规划…」，直到刷新重放。
   *
   * 返回是否收到了终态事件（不是核心语义）：没收到说明连接被掐断，前端要自己收尾，
   * 不能让卡片空转。心跳注释帧（`: ping`）没有 data 行，自然被跳过。
   */
  const pipeStream = useCallback(
    async (res: Response, initialId: string): Promise<{ terminated: boolean; turnId: string }> => {
      const cursor = createTurnCursor(initialId);
      if (!res.body) return { terminated: false, turnId: cursor.current };
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let terminated = false;
      const feed = (ev: TurnStreamEvent) => {
        if (ev.type === "done" || ev.type === "failed") terminated = true;
        // 先换 id 再应用：本帧（以及之后所有帧）都落到服务端的真 id 上
        const id = cursor.accept(ev);
        applyEvent(ev, id, [cursor.previousId]);
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = drainFrames(buffer);
        buffer = rest;
        for (const ev of events) feed(ev);
      }
      // 流结束时残留的尾帧（连接恰好断在半帧上）：能解析就照常应用
      for (const ev of drainFrames(buffer, true).events) feed(ev);
      return { terminated, turnId: cursor.current };
    },
    [applyEvent],
  );

  /**
   * 只断开当前 SSE 读取（不通知服务端）。
   *
   * 用于「打开别的会话 / 重置界面」这类本地动作：这些场景不该顺带取消服务端
   * 正在跑的那一轮 —— 用户可能只是想看看另一条会话。
   */
  const detachStream = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  /**
   * 用户点了「停止」：**显式通知服务端中止这一轮**，再断开本地读取。
   *
   * 为什么不能只 abort 本地 fetch：连接断开 ≠ 用户取消。刷新页面 / 切标签页
   * 同样会断开连接，但那时这一轮应该继续跑（否则「刷新后接上」无从谈起）。
   * 所以「停止」必须是一个显式的接口调用。
   */
  const stop = useCallback(() => {
    const convId = conversationIdRef.current;
    const turnId = activeTurnIdRef.current;
    detachStream();
    if (convId && turnId) {
      void fetch("/api/conversations/turn/abort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: convId, turnId }),
        // 中止是「尽力而为」：页面正在卸载时也不能因为请求失败而报错
        keepalive: true,
      }).catch(() => undefined);
    }
  }, [detachStream]);

  const reset = useCallback(() => {
    detachStream();
    setTurns([]);
    setConversationId(null);
    setRunning(false);
    setPendingQuestion(null);
  }, [detachStream]);

  /** 打开一个既有会话（回放） */
  const loadConversation = useCallback(
    (conv: { id: string; turns: TurnLike[]; proposals?: ProposalView[] }) => {
      // 只是打开另一条会话看看：不取消服务端正在跑的那一轮
      detachStream();
      setConversationId(conv.id);
      setRunning(false);
      /**
       * 提案按 `turnId` 挂回对应轮次：它是那一轮的产物，不该出现在别的轮次下面。
       * 同一轮有多份时按创建时间升序（先提交的先显示）。
       */
      const byTurn = new Map<string, ProposalView[]>();
      for (const p of conv.proposals ?? []) {
        byTurn.set(p.turnId, [...(byTurn.get(p.turnId) ?? []), p].sort((a, b) => a.createdAt - b.createdAt));
      }
      setTurns(
        conv.turns.map((t) => ({
          proposals: byTurn.get(t.id) ?? [],
          turnId: t.id,
          seq: t.seq,
          question: t.question,
          status: t.status,
          phases: t.phases,
          steps: t.steps,
          outcome: (t.outcome ?? {}) as Partial<TaskOutcome>,
          trace: t.trace ?? [],
          streamText: "",
          error: t.error || undefined,
          durationMs: t.durationMs,
          startedAt: t.createdAt * 1000,
        })),
      );
    },
    [detachStream],
  );

  /**
   * 在会话里跑一轮。
   *
   * @returns 结束时的状态与所属会话（新建会话时调用方据此刷新左侧列表）
   */
  const ask = useCallback(
    async (params: { question: string; scope?: TaskScope; conversationId?: string | null; mode?: ConversationMode }) => {
      stop();
      const controller = new AbortController();
      abortRef.current = controller;
      setRunning(true);
      setPendingQuestion(null);

      const scratchId = `pending_${Date.now()}`;
      // 本地占位：服务端会回一个真正的 turnId，届时替换
      let localId = scratchId;
      const acc = emptyTurn(scratchId, Number.MAX_SAFE_INTEGER, params.question);
      setTurns((prev) => [...prev, acc]);
      setConversationId(params.conversationId ?? null);

      /**
       * 本地兜底 patch（fetch 失败 / 异常中断时用）：按当前 id 找占位卡。
       * 流内事件不经过它 —— 它们由 `pipeStream` 逐帧给出落点，见那边的说明。
       */
      const patch = (fn: (t: TurnItem) => TurnItem) => {
        setTurns((prev) => patchTurn(prev, [localId], fn));
      };

      try {
        const res = await fetch("/api/conversations/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          const message = await readError(res);
          patch((t) => ({ ...t, status: "error", error: message }));
          return { status: "error" as TaskStatus, conversationId: params.conversationId ?? null };
        }

        // 流里的 turn_start 会把占位 id 换成真 id，这里拿回最终落在哪一轮
        const { turnId } = await pipeStream(res, localId);
        localId = turnId;

        // 流结束但没收到终态：连接被掐断，明确标成中断
        setTurns((prev) =>
          patchTurn(prev, [localId], (t) =>
            t.status === "running" || t.status === "waiting"
              ? { ...t, status: "aborted", error: t.error ?? "连接中断，本轮可能未完成" }
              : t,
          ),
        );
        setPendingQuestion(null);
        return { status: "success" as TaskStatus, conversationId: conversationIdRef.current };
      } catch (e) {
        const aborted = (e as Error)?.name === "AbortError";
        patch((t) => ({
          ...t,
          status: aborted ? "aborted" : "error",
          error: aborted ? "已停止" : ((e as Error).message ?? "执行失败"),
        }));
        setPendingQuestion(null);
        return { status: aborted ? ("aborted" as TaskStatus) : ("error" as TaskStatus), conversationId: conversationIdRef.current };
      } finally {
        abortRef.current = null;
        setRunning(false);
      }
    },
    [pipeStream, stop],
  );

  /**
   * 回答模型的提问（`ask_user`）。
   *
   * **只提交答案，不接管执行。**
   *
   * 这一轮仍在原来的 session 里跑（`ask_user` 挂着时 `prompt()` 并未返回），
   * 作答只是让那个工具调用返回。后续事件由 `turn-bus` 广播给**当前挂着的那条流**：
   *   - 正常作答：`ask()` 打开的那条流一直在读，事件会继续到达
   *   - 刷新后作答：`attach()` 用 `?stream=1` 重新挂上，同样能收到
   *
   * 所以这里既不能断开已有流，也不能再开一条执行流 —— 早期版本那样做会重建
   * session，把用户的回答丢掉（模型于是重复提问）。
   */
  const answer = useCallback(
    async (question: TurnQuestion, text: string): Promise<TaskStatus> => {
      const convId = conversationIdRef.current;
      const value = text.trim();
      // 用问题自带的 turnId：它恒等于这一轮的 id（不依赖本地是否已收到 turn_start）
      const turnId = question.turnId;
      if (!convId || !turnId || !value) return "error";

      // 乐观更新：先收起作答态，卡片上立刻显示用户的回答
      setPendingQuestion(null);
      setTurns((prev) =>
        prev.map((t) =>
          t.turnId === turnId
            ? {
                ...t,
                status: "running",
                questions: (t.questions ?? []).map((q) => (q.id === question.id ? { ...q, answer: value } : q)),
              }
            : t,
        ),
      );

      const failTurn = async (message: string, status: TaskStatus = "error"): Promise<TaskStatus> => {
        setTurns((prev) =>
          prev.map((t) =>
            t.turnId === turnId
              ? {
                  ...t,
                  status,
                  error: message,
                  // 没被接受：把卡片退回「待回答」，用户还能再答一次
                  questions: (t.questions ?? []).map((q) =>
                    q.id === question.id ? { ...q, answer: undefined } : q,
                  ),
                }
              : t,
          ),
        );
        return status;
      };

      try {
        const res = await fetch("/api/conversations/turn/answer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: convId, turnId, questionId: question.id, answer: value }),
        });
        if (!res.ok) return await failTurn(await readError(res));

        /**
         * 服务端已接受：这一轮继续跑，事件会从当前挂着的流继续到来。
         * 这里不 `setRunning(false)` —— 本轮还在跑，界面应保持运行态。
         */
        return "success";
      } catch (e) {
        return await failTurn((e as Error).message ?? "回答提交失败");
      }
    },
    [],
  );

  /**
   * 打开一个会话时，接上**还在进程里跑**的那一轮（典型场景：等答案时刷新了页面）。
   *
   * 只挂一条读取用的流（把服务端的实时进度同步过来）；作答由输入框发起。
   */
  const attach = useCallback(
    async (convId: string): Promise<TurnStreamInfo | null> => {
      try {
        const res = await fetch(`/api/conversations/turn?conversationId=${encodeURIComponent(convId)}`);
        if (!res.ok) return null;
        const info = (await res.json()) as TurnStreamInfo;
        // 会话里已有的提案：即使这一轮已经结束，也要挂回轮次（刷新后卡片不能消失）
        for (const p of info.proposals ?? []) {
          setTurns((prev) => prev.map((t) => (t.turnId === p.turnId ? upsertProposal(t, p) : t)));
        }
        if (!info.running || !info.turnId) return info;
        const turnId = info.turnId;

        // 本地还没有这一轮（刷新后 turns 是空的，或该轮尚未落库）：补一张卡
        setTurns((prev) =>
          prev.some((t) => t.turnId === turnId)
            ? prev
            : [
                ...prev,
                {
                  ...emptyTurn(turnId, Number.MAX_SAFE_INTEGER, info.input?.question ?? ""),
                  // 挂回已有轮次时同样从事实推导：可能在等答案、也可能在等审批（或都不等）
                  status: deriveWaitingStatus({
                    ...emptyTurn(turnId, 0, ""),
                    questions: info.question ? [{ ...info.question } as TurnQuestion] : [],
                    proposals: (info.proposals ?? []).filter((p) => p.turnId === turnId),
                  }),
                },
              ],
        );
        if (info.question) {
          const q: TurnQuestion = {
            id: info.question.id,
            turnId: info.question.turnId ?? turnId,
            question: info.question.question,
            options: info.question.options,
            allowCustom: info.question.allowCustom,
            kind: info.question.kind,
            context: info.question.context,
          };
          setPendingQuestion(q);
          setTurns((prev) =>
            prev.map((t) =>
              t.turnId === turnId
                ? { ...t, questions: [...(t.questions ?? []).filter((x) => x.id !== q.id), q] }
                : t,
            ),
          );
        }

        const controller = new AbortController();
        abortRef.current = controller;
        setRunning(true);
        try {
          const stream = await fetch(`/api/conversations/turn?conversationId=${encodeURIComponent(convId)}&stream=1`, {
            signal: controller.signal,
          });
          // id 已确定：流里的所有事件都按这个 turnId 落（不会插队到别的轮次上）
          if (stream.ok && stream.body) await pipeStream(stream, turnId);
        } finally {
          abortRef.current = null;
          setRunning(false);
          setPendingQuestion(null);
        }
        return info;
      } catch {
        return null;
      }
    },
    [pipeStream],
  );

  return {
    turns,
    conversationId,
    running,
    pendingQuestion,
    ask,
    answer,
    attach,
    loadConversation,
    reset,
    stop,
    replaceProposal,
  };
}

/** loadConversation 接受的轮次形状（服务端 TurnRecord 的字段子集） */
type TurnLike = {
  id: string;
  seq: number;
  question: string;
  status: TaskStatus;
  phases: TaskPhase[];
  steps: TaskStep[];
  outcome: Partial<TaskOutcome> | null;
  trace?: TraceItem[];
  error: string;
  durationMs: number;
  createdAt: number;
};

/**
 * 把一份提案同步进某一轮的 proposals（按 id 覆盖，没有就追加），
 * 并据此**重算轮次状态**：提案的 pend 与否决定这一轮是不是在等人。
 *
 * 状态是「提案 + 提问」的函数，所以每次提案变化都从事实重新推导，
 * 而不是在各个事件分支里各自 patch —— 多处写状态必然漂移（取消后忘了回退之类）。
 */
export function upsertProposal(t: TurnItem, view: ProposalView): TurnItem {
  const list = t.proposals ?? [];
  const i = list.findIndex((p) => p.id === view.id);
  const proposals = i >= 0 ? list.map((p, j) => (j === i ? view : p)) : [...list, view];
  return { ...t, proposals, status: deriveWaitingStatus({ ...t, proposals }) };
}

/**
 * 轮次该不该处于 `waiting`。
 *
 * 两类「等用户」：待答的问题、待审批的提案。**已结束的轮次一律不覆盖**——
 * 终态（success / error / aborted）是服务端下的结论，不能因为某个提案还挂着 pending 就被改回 waiting。
 */
export function deriveWaitingStatus(t: TurnItem): TurnItem["status"] {
  if (t.status === "success" || t.status === "error" || t.status === "aborted") return t.status;
  const awaitingQuestion = Boolean(t.questions?.some((q) => !q.answer && !q.closedReason));
  const awaitingProposal = Boolean(t.proposals?.some((p) => p.status === "pending" || p.status === "applying"));
  return awaitingQuestion || awaitingProposal ? "waiting" : "running";
}

/** 轻量 GET（提案拉取用；失败抛出，由调用方决定吞掉还是提示） */
async function apiGet<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(await readError(res));
  return (await res.json()) as T;
}

/** 从失败响应里取可读的错误文案（后端的错误体统一是 `{ error }`） */
async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { error?: string };
    if (parsed.error) return parsed.error;
  } catch {
    /* 不是 JSON：用状态码兜底 */
  }
  return `请求失败（${res.status}）`;
}
