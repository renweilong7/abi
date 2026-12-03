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
} from "./chat-types";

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
  conversationIdRef.current = conversationId;

  /**
   * 把服务端的一轮事件接到本地状态上（新提问 / 继续执行两条流共用）。
   *
   * `patch` 只在**当前这一轮**的 id 上生效：继续执行时 turnId 已经确定，
   * 直接用真 id，不需要占位替换。
   */
  const applyEvent = useCallback((event: TurnStreamEvent, id: string) => {
    const patch = (fn: (t: TurnItem) => TurnItem) => {
      setTurns((prev) => prev.map((t) => (t.turnId === id ? fn(t) : t)));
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
        patch((t) => ({
          ...t,
          status: t.status === "waiting" ? "running" : t.status,
          questions: (t.questions ?? []).map((x) =>
            x.id === event.id ? { ...x, answer: event.answer ?? x.answer, closedReason: event.reason } : x,
          ),
        }));
        setPendingQuestion((cur) => (cur?.id === event.id ? null : cur));
        break;
      }
      case "done":
        patch((t) => ({ ...t, status: event.status, durationMs: event.durationMs, error: event.error }));
        setPendingQuestion(null);
        break;
      case "failed":
        patch((t) => ({ ...t, status: "error", error: event.message, durationMs: event.durationMs }));
        setPendingQuestion(null);
        break;
      default:
        break;
    }
  }, []);

  /**
   * 消费一条轮次 SSE 流（直到结束或被 abort）。
   *
   * `currentId` 返回当前这一轮的 id：首轮在 `turn_start` 之前还是本地占位 id，
   * 收到 `turn_start` 后换成服务端真 id —— 两条流（新提问 / 继续执行）都能用。
   *
   * 返回是否收到了终态事件：没收到说明连接被掐断（前端要自己收尾，不能让卡片空转）。
   */
  const pipeStream = useCallback(
    async (res: Response, currentId: () => string, setCurrentId?: (id: string) => void): Promise<boolean> => {
      if (!res.body) return false;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let terminated = false;
      const feed = (ev: TurnStreamEvent) => {
        if (ev.type === "done" || ev.type === "failed") terminated = true;
        // 先换 id 再应用：turn_start 自己的 patch 目标就是新 id
        if (ev.type === "turn_start") setCurrentId?.(ev.turnId);
        applyEvent(ev, currentId());
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const line = frame.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try {
            feed(JSON.parse(line.slice(5).trim()) as TurnStreamEvent);
          } catch {
            /* 单帧解析失败不影响后续 */
          }
        }
      }
      return terminated;
    },
    [applyEvent],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const reset = useCallback(() => {
    stop();
    setTurns([]);
    setConversationId(null);
    setRunning(false);
    setPendingQuestion(null);
  }, [stop]);

  /** 打开一个既有会话（回放） */
  const loadConversation = useCallback(
    (conv: { id: string; turns: TurnLike[] }) => {
      stop();
      setConversationId(conv.id);
      setRunning(false);
      setTurns(
        conv.turns.map((t) => ({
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
    [stop],
  );

  /**
   * 在会话里跑一轮。
   *
   * @returns 结束时的状态与所属会话（新建会话时调用方据此刷新左侧列表）
   */
  const ask = useCallback(
    async (params: { question: string; datasourceId: string; conversationId?: string | null }) => {
      stop();
      const controller = new AbortController();
      abortRef.current = controller;
      setRunning(true);
      setPendingQuestion(null);

      const scratchId = `pending_${Date.now()}`;
      // 本地占位：首轮时服务端会回一个真正的 turnId，届时替换
      let localId = scratchId;
      const acc = emptyTurn(scratchId, Number.MAX_SAFE_INTEGER, params.question);
      setTurns((prev) => [...prev, acc]);
      setConversationId(params.conversationId ?? null);

      const patch = (fn: (t: TurnItem) => TurnItem) => {
        setTurns((prev) => prev.map((t) => (t.turnId === localId ? fn(t) : t)));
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

        // turn_start 会把占位 id 换成真 id：这里跟着换，后续事件都按真 id 落
        await pipeStream(res, () => localId, (id) => {
          localId = id;
        });

        // 流结束但没收到终态：连接被掐断，明确标成中断
        setTurns((prev) =>
          prev.map((t) =>
            t.turnId === localId && (t.status === "running" || t.status === "waiting")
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
   * 回答模型的提问，并接着把这一轮跑完。
   *
   * 服务端的回答接口返回的是「继续执行同一轮」的 SSE 流：这里只需把后续事件
   * 按**这一轮的 turnId** 继续 apply，不需要新建卡片、也不改 turns 数组长度。
   */
  const answer = useCallback(
    async (question: TurnQuestion, text: string): Promise<TaskStatus> => {
      const convId = conversationIdRef.current;
      const turnId = question.turnId;
      const value = text.trim();
      if (!convId || !turnId || !value) return "error";

      stop();
      const controller = new AbortController();
      abortRef.current = controller;
      setRunning(true);
      // 立刻收起作答态：用户点了「发送」，等模型真正接着干时界面不该还在等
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

      const failTurn = async (message: string, status: TaskStatus = "error") => {
        setTurns((prev) =>
          prev.map((t) =>
            t.turnId === turnId
              ? {
                  ...t,
                  status,
                  error: message,
                  questions: (t.questions ?? []).map((q) =>
                    q.id === question.id ? { ...q, answer: undefined, closedReason: "run_ended" as const } : q,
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
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return await failTurn(await readError(res));

        await pipeStream(res, () => turnId);
        // 流断了但仍没终态：标中断，别让卡片永远转圈
        setTurns((prev) =>
          prev.map((t) =>
            t.turnId === turnId && (t.status === "running" || t.status === "waiting")
              ? { ...t, status: "aborted", error: t.error ?? "连接中断，本轮可能未完成" }
              : t,
          ),
        );
        setPendingQuestion(null);
        return "success";
      } catch (e) {
        const aborted = (e as Error)?.name === "AbortError";
        if (aborted) {
          // 用户点了停止：这一轮在服务端也被中止了，别再假装还在等答案
          setTurns((prev) =>
            prev.map((t) => (t.turnId === turnId ? { ...t, status: "aborted", error: "已停止" } : t)),
          );
          return "aborted";
        }
        return await failTurn((e as Error).message ?? "执行失败");
      } finally {
        abortRef.current = null;
        setRunning(false);
        setPendingQuestion(null);
      }
    },
    [pipeStream, stop],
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
                  status: info.awaitingAnswer ? "waiting" : "running",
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
          if (stream.ok && stream.body) await pipeStream(stream, () => turnId);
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

  return { turns, conversationId, running, pendingQuestion, ask, answer, attach, loadConversation, reset, stop };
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
