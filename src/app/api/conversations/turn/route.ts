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
 * `turn_start` 事件，把「这次落在哪个会话 / 哪一轮」提前告诉前端（首轮时前端还不知道 id）。
 *
 * 「等用户回答」：模型用 `ask_user` 提问时这一轮**不会结束**，只是暂停。
 *   - 此时若连接还开着，问题卡与之后的所有步骤都走同一条流；
 *   - 若连接断了（刷新 / 切页），任务仍在进程里等答案。用户作答走
 *     `POST /api/conversations/turn/answer`，它会把这一轮重新接上并继续。
 *   - `GET` 用来问「这个会话里有没有正在等我的轮次」。
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail } from "@/server/http";
import { db } from "@/server/db";
import { datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { streamTurn } from "@/server/agent/turn-runner";
import { getPendingQuestion } from "@/server/agent/ask-user";
import { getRunningTurn, type TurnStreamInfo } from "@/server/agent/turn-registry";
import type { TaskInput } from "@/server/agent/run-stream";
import {
  createConversation,
  createTurn,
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

  return streamTurn({
    turnId: turn.id,
    conversationId,
    user,
    input: taskInput,
    history,
    signal: req.signal,
    // 先告诉前端「这一轮落在哪个会话 / 哪一轮」，首轮时前端据此切换左侧选中项
    before: {
      type: "turn_start",
      conversationId,
      turnId: turn.id,
      seq: turn.seq,
      question: taskInput.question,
      input: taskInput,
      startedAt: Date.now(),
    },
  });
}

/**
 * 查询某会话「有没有正在跑的轮次、是不是在等用户回答」。
 *
 *   GET /api/conversations/turn?conversationId=xxx
 *
 * 没有进行中的轮次时返回 `running: false`（不是 404）：这表示「一切正常，只是没人在等」。
 * 前端打开会话时用它决定要不要接上那一轮（例如用户回答前刷新了页面）。
 */
export async function GET(req: NextRequest) {
  const user = await requirePermission("ask:use").catch((e) => e as Error);
  if (user instanceof Error) return Response.json({ error: user.message }, { status: 401 });

  const conversationId = req.nextUrl.searchParams.get("conversationId");
  if (!conversationId) return fail(400, "缺少 conversationId");

  // 归属校验：只能看到自己会话里的运行
  const conv = await getConversation(conversationId, user.id);
  if (!conv) return fail(404, "会话不存在");

  const running = getRunningTurn(conversationId);
  const question = getPendingQuestion(conversationId);
  const info: TurnStreamInfo = {
    running: Boolean(running),
    turnId: running?.turnId ?? question?.turnId ?? null,
    input: running?.input ?? null,
    awaitingAnswer: Boolean(question),
    question: question
      ? {
          id: question.id,
          turnId: question.turnId,
          question: question.question,
          options: question.options,
          allowCustom: question.allowCustom,
          kind: question.kind,
          context: question.context,
        }
      : null,
  };
  return Response.json(info);
}
