/**
 * 会话内执行一轮（SSE）
 *
 *   POST /api/conversations/turn
 *   { conversationId?, question, datasourceId }
 *
 * 语义：**一次调用 = 会话里的一轮**。
 *   - 有 conversationId：在该会话里追加一轮，并带上之前的轮次作为上下文
 *   - 没有：先建会话（用本次问题当标题），再写入第一轮
 *
 * 事件流与 `server/agent/run-stream.ts` 的 `TaskStreamEvent` 一致，额外多一个
 * `conversation` 事件，把「这次落在哪个会话」提前告诉前端（首轮时前端还不知道 id）。
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail } from "@/server/http";
import { db } from "@/server/db";
import { datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { runTask } from "@/server/agent/task-runner";
import type { TaskInput, TaskPhase, TaskStep } from "@/server/agent/run-stream";
import {
  createConversation,
  createTurn,
  finishTurn,
  getConversation,
  loadConversationHistory,
  touchConversation,
} from "@/server/agent/turns";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const input = z.object({
  conversationId: z.string().nullish(),
  question: z.string().min(1, "请输入问题").max(2000),
  datasourceId: z.string().min(1, "请选择数据源"),
});

export async function POST(req: NextRequest) {
  // 鉴权失败要回 401（HttpError 在 handle 外抛出会变成未捕获异常）
  const user = await requirePermission("ask:use").catch((e) => e as Error);
  if (user instanceof Error) {
    return Response.json({ error: user.message }, { status: 401 });
  }

  const parsed = input.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? "参数不合法");

  const [ds] = await db.select().from(datasources).where(eq(datasources.id, parsed.data.datasourceId)).limit(1);
  if (!ds) return fail(404, "数据源不存在");

  // 会话：有则复用（校验归属），无则新建
  let conversationId = parsed.data.conversationId ?? null;
  if (conversationId) {
    const conv = await getConversation(conversationId, user.id);
    if (!conv) return fail(404, "会话不存在");
  } else {
    const conv = await createConversation({
      userId: user.id,
      title: parsed.data.question.trim(),
      datasourceId: ds.id,
    });
    conversationId = conv.id;
  }

  const taskInput: TaskInput = {
    question: parsed.data.question.trim(),
    datasourceId: ds.id,
    datasourceName: ds.name,
    datasourceType: ds.type as TaskInput["datasourceType"],
  };

  const turn = await createTurn({ conversationId, userId: user.id, input: taskInput });
  await touchConversation(conversationId, ds.id);

  const history = await loadConversationHistory(conversationId, user.id);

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

      // 先告诉前端「这一轮落在哪个会话 / 哪一轮」，首轮时前端据此切换左侧选中项
      send({
        type: "turn_start",
        conversationId,
        turnId: turn.id,
        seq: turn.seq,
        question: taskInput.question,
        input: taskInput,
        startedAt: Date.now(),
      });

      try {
        const result = await runTask({
          taskId: turn.id,
          conversationId,
          user,
          input: taskInput,
          history,
          signal: req.signal,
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

        await finishTurn({
          id: turn.id,
          status: result.status,
          steps,
          phases,
          outcome: result.status === "error" ? null : result.outcome,
          trace: result.trace,
          error: result.error,
          durationMs: result.durationMs,
        });
        await touchConversation(conversationId!);
      } catch (e) {
        const message = (e as Error).message ?? "本轮执行失败";
        send({ type: "failed", taskId: turn.id, message, durationMs: 0 });
        await finishTurn({
          id: turn.id,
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

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
