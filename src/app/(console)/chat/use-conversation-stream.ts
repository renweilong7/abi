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
import type { TaskPhase, TaskStatus, TaskStep, TaskOutcome, TraceItem, TurnItem, TurnStreamEvent } from "./chat-types";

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
  const abortRef = useRef<AbortController | null>(null);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const reset = useCallback(() => {
    stop();
    setTurns([]);
    setConversationId(null);
    setRunning(false);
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

      const scratchId = `pending_${Date.now()}`;
      // 本地占位：首轮时服务端会回一个真正的 turnId，届时替换
      let localId = scratchId;
      const acc = emptyTurn(scratchId, Number.MAX_SAFE_INTEGER, params.question);
      setTurns((prev) => [...prev, acc]);
      setConversationId(params.conversationId ?? null);

      const patch = (fn: (t: TurnItem) => TurnItem) => {
        setTurns((prev) => prev.map((t) => (t.turnId === localId ? fn(t) : t)));
      };

      const apply = (event: TurnStreamEvent) => {
        switch (event.type) {
          case "turn_start":
            // 服务端确认了这一轮的身份：把占位的本地 id 换成真 id
            const realId = event.turnId;
            setTurns((prev) =>
              prev.map((t) =>
                t.turnId === localId
                  ? { ...t, turnId: realId, seq: event.seq, question: event.question, startedAt: event.startedAt }
                  : t,
              ),
            );
            localId = realId;
            setConversationId(event.conversationId);
            break;
          case "phase":
            patch((t) =>
              t.phases.some((p) => p.phase === event.phase.phase) ? t : { ...t, phases: [...t.phases, event.phase] },
            );
            break;
          case "step":
            patch((t) => {
              const i = t.steps.findIndex((s) => s.id === event.step.id);
              return {
                ...t,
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
          case "done":
            patch((t) => ({ ...t, status: event.status, durationMs: event.durationMs, error: event.error }));
            break;
          case "failed":
            patch((t) => ({ ...t, status: "error", error: event.message, durationMs: event.durationMs }));
            break;
          default:
            break;
        }
      };

      try {
        const res = await fetch("/api/conversations/turn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(params),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => "");
          let message = `请求失败（${res.status}）`;
          try {
            message = (JSON.parse(text) as { error?: string }).error || message;
          } catch {
            /* 保持默认文案 */
          }
          patch((t) => ({ ...t, status: "error", error: message }));
          return { status: "error" as TaskStatus, conversationId: params.conversationId ?? null };
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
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
              apply(JSON.parse(line.slice(5).trim()) as TurnStreamEvent);
            } catch {
              /* 单帧解析失败不影响后续 */
            }
          }
        }
        // 流结束但没收到终态：连接被掐断，明确标成中断
        setTurns((prev) =>
          prev.map((t) =>
            t.turnId === localId && t.status === "running"
              ? { ...t, status: "aborted", error: t.error ?? "连接中断，本轮可能未完成" }
              : t,
          ),
        );
        return { status: "success" as TaskStatus, conversationId: conversationIdRef.current };
      } catch (e) {
        const aborted = (e as Error)?.name === "AbortError";
        patch((t) => ({
          ...t,
          status: aborted ? "aborted" : "error",
          error: aborted ? "已停止" : ((e as Error).message ?? "执行失败"),
        }));
        return { status: aborted ? ("aborted" as TaskStatus) : ("error" as TaskStatus), conversationId: conversationIdRef.current };
      } finally {
        abortRef.current = null;
        setRunning(false);
      }
    },
    [stop],
  );

  // 供 ask 内部读取最新的会话 id（避免闭包拿到旧值）
  const conversationIdRef = useRef<string | null>(null);
  conversationIdRef.current = conversationId;

  return { turns, conversationId, running, ask, loadConversation, reset, stop };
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
