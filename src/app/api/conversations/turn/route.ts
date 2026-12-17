/**
 * 会话内执行一轮（SSE）
 *
 *   POST /api/conversations/turn
 *   { conversationId?, question, scope? }        scope = { datasourceId?, domain? }
 *
 * **默认在全部可问范围内提问**：不传 `scope` 时，模型自己去挑表、挑库 ——
 * 「执行落在哪个库」是模型每次调 `execute_sql` 时自己给的 `datasourceId`。
 * `scope` 只是用户主动收窄时的**可选筛选**（知道要查哪个库 / 哪个域时才有）。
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
import { can, requirePermission } from "@/server/auth";
import { ApiError, fail } from "@/server/http";
import { db } from "@/server/db";
import { datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { streamTurn, SSE_HEADERS } from "@/server/agent/turn-runner";
import { listProposalsOfConversation } from "@/server/govern/proposals";
import { getPendingQuestion } from "@/server/agent/ask-user";
import { getRunningTurn, type TurnStreamInfo } from "@/server/agent/turn-registry";
import { hasTurnBus, subscribeTurn } from "@/server/agent/turn-bus";
import type { TaskInput, TaskScope } from "@/server/agent/run-stream";
import {
  createConversation,
  createTurn,
  getConversation,
  loadConversationHistory,
  normalizeMode,
  touchConversation,
  type ConversationMode,
} from "@/server/agent/turns";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const scopeInput = z
  .object({
    datasourceId: z.string().trim().optional(),
    domain: z.string().trim().optional(),
  })
  .nullish();

const input = z.object({
  conversationId: z.string().nullish(),
  question: z.string().min(1, "请输入问题").max(2000),
  /** 可选的范围筛选；省略 = 全部可问范围 */
  scope: scopeInput,
  /** 会话模式；省略 = ask。同一会话不允许中途换模式（见下方校验） */
  mode: z.enum(["ask", "govern", "chart"]).nullish(),
});

export async function POST(req: NextRequest) {
  /**
   * 鉴权：`HttpError` 在 `handle` 之外抛出会变成未捕获异常，所以这里自己接住。
   *
   * 状态码要**忠实于错误本身**：`requirePermission` 抛的是 403（登录了但没 ask:use），
   * 一律改写成 401 会让前端以为「会话过期」而把用户踢去登录页 ——
   * 实际上他登录得好好的，只是没有这个权限。
   */
  const user = await requirePermission("ask:use").catch((e) => e as Error);
  if (user instanceof Error) {
    const status = (user as { status?: number }).status ?? 401;
    return Response.json({ error: user.message }, { status });
  }

  const parsed = input.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? "参数不合法");

  /**
   * 范围（可选）：**不做「数据源必须有可问表」的拒绝**，只验证它存在。
   *
   * 为什么值得放宽：今天成立的「没有可问表就不许提问」，前提是「必须先选一个库」。
   * 现在默认就是全部可问范围，把这一点卡死反而会让「库刚接入、还没扫描」时连问题都问不出去；
   * 而且模型自己看 `list_datasources` 就能判断「这个库现在查不到东西」，
   * 比在入口处把用户挡回去的体验更好。权限仍在执行层（`execute_sql`）硬拦。
   */
  const scope = await resolveScope(parsed.data.scope);

  /**
   * 模式：治理模式需要 `catalog:write`（与提案工具同一道门）。
   * 在这里拦而不是只靠工具内部拦，是为了「无权限用户看不到治理模式」这条验收标准：
   * 直接构造请求也该被拒，而不是让模型拿到一个必然 403 的工具。
   */
  const requestedMode: ConversationMode = normalizeMode(parsed.data.mode ?? undefined);
  if (requestedMode === "govern" && !can(user, "catalog:write")) {
    return fail(403, "没有治理写权限（需要 catalog:write），无法使用资产治理模式");
  }

  // 会话：有则复用（校验归属），无则新建
  let conversationId = parsed.data.conversationId ?? null;
  let mode: ConversationMode = requestedMode;
  if (conversationId) {
    const conv = await getConversation(conversationId, user.id);
    if (!conv) return fail(404, "会话不存在");
    /**
     * **同一会话不允许混跑两种模式**（设计文档 §5.2 A）。
     *
     * 模式决定工具集与提示词，也决定历史上下文是什么内容：治理会话里满屏的
     * 「公有数据域该写什么边界」，对问数模型是纯噪音；反过来问数会话里的结论
     * 不该被当成治理依据。历史里已经混了两种语境时，模型很容易把「上次查出的数字」
     * 当成「配置事实」。所以宁可让前端新开一个会话。
     */
    const convMode = normalizeMode(conv.mode);
    if (parsed.data.mode != null && convMode !== requestedMode) {
      return fail(
        409,
        convMode === "govern"
          ? "该会话是治理会话，不能在其中发起其他类型的任务。请新开一个会话。"
          : "该会话是问数会话，不能在其中发起治理。请切换到治理模式新开会话。",
      );
    }
    mode = convMode;
  } else {
    const conv = await createConversation({
      userId: user.id,
      title: parsed.data.question.trim(),
      scope,
      mode,
    });
    conversationId = conv.id;
  }

  const taskInput: TaskInput = {
    question: parsed.data.question.trim(),
    ...(Object.keys(scope).length > 0 ? { scope } : {}),
    ...(mode === "govern" || mode === "chart" ? { mode } : {}),
  };

  const turn = await createTurn({ conversationId, userId: user.id, input: taskInput });
  await touchConversation(conversationId);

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
  /** 本会话的治理提案（含已应用的）：前端重连 / 回放时据此把卡片挂回对应轮次 */
  const proposals = await listProposalsOfConversation(conversationId, user);
  const info: TurnStreamInfo & { proposals?: unknown } = {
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
    ...(proposals.length > 0 ? { proposals } : {}),
  };

  /**
   * `stream=1`：挂到这一轮的**实时事件流**上（不是再执行一遍）。
   *
   * 三个场景都靠它，语义完全一致：
   *   1. 等答案时刷新了页面 → 重挂回还在跑的那一轮
   *   2. 用户作答后 → 前端不需要另开执行，只是继续读
   *   3. 长任务中途切回来 → 先补历史再跟实时
   *
   * 没有活着的轮次时，返回一条立即结束的空流（前端 pipeStream 会马上返回），
   * 而不是 404 —— 「正常，只是没人跑」不该是错误。
   */
  if (req.nextUrl.searchParams.get("stream") === "1") {
    return streamTurnEvents(info.turnId);
  }

  return Response.json(info);
}

/**
 * 把前端传来的可选范围解析成 `TaskScope`。
 *
 * 只有两件事要做：**库必须存在**（否则让模型对着一个不存在的 id 检索，它只会白跑），
 * **库名顺带补上**（提示词里写库名比写 id 好读，也免得模型为拿名字再调一次 list_datasources）。
 */
async function resolveScope(raw: z.infer<typeof scopeInput>): Promise<TaskScope> {
  const scope: TaskScope = {};
  const dsId = raw?.datasourceId?.trim();
  if (dsId) {
    const [ds] = await db.select().from(datasources).where(eq(datasources.id, dsId)).limit(1);
    if (!ds) throw new ApiError(404, "数据源不存在");
    scope.datasourceId = ds.id;
    scope.datasourceName = ds.name;
  }
  if (raw?.domain?.trim()) scope.domain = raw.domain.trim();
  return scope;
}

/**
 * 把一轮的事件包成 SSE 响应（补历史 + 跟实时）。
 *
 * 与 `POST /turn` 的响应不是同一回事：那个流是**执行者**，这个只是订阅者。
 * 多个订阅者可以同时挂；谁断开都不影响这一轮继续跑。
 */
function streamTurnEvents(turnId: string | null): Response {
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      /** 退订函数：流被取消时调用，避免订阅者集合泄漏 */
      let unsubscribe: () => void = () => undefined;

      const heartbeat = setInterval(() => write(": ping\n\n"), 15_000);

      function write(chunk: string): void {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      }

      function finish(): void {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* 已经关了 */
        }
      }

      if (!turnId || !hasTurnBus(turnId)) {
        // 没有可跟的轮次：立刻收流（「正常，只是没人跑」不该是错误）
        finish();
        return;
      }

      unsubscribe = subscribeTurn(turnId, (event) => write(`data: ${JSON.stringify(event)}\n\n`), finish);
    },
    cancel() {
      // 消费者取消（页面关了 / 切走了）：由上面的 finish 负责退订
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
