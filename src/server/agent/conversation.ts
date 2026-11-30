/**
 * 问数会话持久化（Agent 链路复用）
 *
 * 与旧 `semantic/ask.ts` 里的私有实现是**同一份约定**，但在这里独立成模块，原因是：
 *   - 新链路（Agent + 工具）不再走 ask.ts，却必须写进同一套 `conversations` / `messages` 表，
 *     否则「历史会话」在两条链路之间会断裂；
 *   - 旧链路随时可能下线，新链路不能依赖它的私有函数。
 *
 * 落库规则（与旧实现保持一致，历史时间线才不会被读乱）：
 *   - 同一轮的「用户提问 + 助手回答」必须在**同一次插入**里按 seq 先后写入；
 *   - seq 单调递增，同秒消息靠它排序（createdAt 只有秒级精度）。
 */
import { db } from "@/server/db";
import { conversations, messages, modelConfigs } from "@/server/db/schema";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";

export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;

export async function getConversation(id: string, userId: string): Promise<ConversationRow | null> {
  const [row] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
    .limit(1);
  return row ?? null;
}

export async function createConversation(params: {
  userId: string;
  title: string;
  datasourceId?: string | null;
}): Promise<ConversationRow> {
  const id = newId("conv");
  const now = nowSeconds();
  await db.insert(conversations).values({
    id,
    userId: params.userId,
    title: params.title.slice(0, 30) || "新的问数",
    datasourceId: params.datasourceId ?? null,
    createdAt: now,
    updatedAt: now,
  });
  const [row] = await db.select().from(conversations).where(eq(conversations.id, id)).limit(1);
  return row;
}

export async function listConversations(userId: string, limit = 50) {
  return db
    .select()
    .from(conversations)
    .where(eq(conversations.userId, userId))
    .orderBy(desc(conversations.pinned), desc(conversations.updatedAt))
    .limit(limit);
}

export async function listMessages(conversationId: string): Promise<MessageRow[]> {
  // 按写入序号排序：createdAt 只有秒级精度，同秒消息单靠它顺序不稳定
  return db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.seq), asc(messages.createdAt));
}

export async function touchConversation(conversationId: string, datasourceId?: string | null, title?: string) {
  await db
    .update(conversations)
    .set({
      updatedAt: nowSeconds(),
      ...(datasourceId ? { datasourceId } : {}),
      ...(title ? { title: title.slice(0, 30) } : {}),
    })
    .where(eq(conversations.id, conversationId));
}

async function nextSeq(conversationId: string): Promise<number> {
  const [row] = await db
    .select({ maxSeq: sql<number>`coalesce(max(${messages.seq}), 0)` })
    .from(messages)
    .where(eq(messages.conversationId, conversationId));
  return (row?.maxSeq ?? 0) + 1;
}

/**
 * 写入一轮对话：用户提问（可选）+ 助手消息，同一次插入、seq 连续。
 *
 * @param assistantPayload 助手消息的 payload（前端按 `AskResult` 渲染）
 * @param assistantContent 助手消息的纯文本（历史列表与检索用）
 */
export async function persistTurn(params: {
  conversationId: string;
  userText?: string;
  assistantContent: string;
  assistantPayload: unknown;
}): Promise<{ messageId: string; userMessageId?: string }> {
  const messageId = newId("msg");
  const userText = params.userText?.trim();
  const userMessageId = userText ? newId("msg") : undefined;
  const createdAt = nowSeconds();
  const base = await nextSeq(params.conversationId);

  await db.insert(messages).values([
    ...(userMessageId
      ? [{ id: userMessageId, conversationId: params.conversationId, role: "user", content: userText!, payload: "{}", createdAt, seq: base }]
      : []),
    {
      id: messageId,
      conversationId: params.conversationId,
      role: "assistant",
      content: params.assistantContent.slice(0, 20000),
      payload: toJson(params.assistantPayload),
      createdAt,
      seq: base + (userMessageId ? 1 : 0),
    },
  ]);
  return { messageId, userMessageId };
}

/** 历史里一条消息 → 给 Agent 看的「轮次摘要」（只保留影响下一轮的要素） */
export type HistoryTurn = { question: string; answer: string; sql?: string; tables?: string[] };

/**
 * 读会话历史，组装成 Agent 可读的轮次列表。
 *
 * Agent 的多轮能力靠它：Pi 侧每次都是新会话（会话状态不进进程内存），
 * 所以历史必须以文本形式重新喂回去。这里只挑**对下一轮有用**的字段
 * （问题、结论、执行过的 SQL、用到的表），不把整份 payload 塞进上下文。
 */
export async function loadAgentHistory(conversationId: string, limit = 20): Promise<HistoryTurn[]> {
  const rows = await listMessages(conversationId);
  const turns: HistoryTurn[] = [];
  let pendingQuestion: string | null = null;
  for (const m of rows) {
    if (m.role === "user") {
      pendingQuestion = m.content;
      continue;
    }
    if (m.role !== "assistant") continue;
    const payload = parseJson<Record<string, unknown>>(m.payload, {});
    const answer =
      (typeof payload.summary === "string" && payload.summary) ||
      (typeof payload.explanation === "string" && payload.explanation) ||
      (typeof payload.reply === "string" && payload.reply) ||
      (typeof payload.error === "string" && payload.error) ||
      m.content;
    if (!answer) continue;
    turns.push({
      question: pendingQuestion ?? "",
      answer: String(answer).slice(0, 2000),
      sql: typeof payload.sql === "string" ? payload.sql.slice(0, 4000) : undefined,
      tables: Array.isArray(payload.sources)
        ? (payload.sources as { table?: string }[]).map((s) => s.table ?? "").filter(Boolean)
        : undefined,
    });
    pendingQuestion = null;
  }
  // 只保留最近 N 轮：更早的历史对当前问题帮助有限，反而挤占上下文
  return turns.slice(-limit);
}

/** 是否已配置可用模型（页面据此提示去「模型管理」） */
export async function hasUsableModel(): Promise<boolean> {
  try {
    const rows = await db.select().from(modelConfigs);
    if (rows.some((m) => m.isDefault === 1 && m.apiKey)) return true;
    if (rows.some((m) => m.apiKey)) return true;
  } catch {
    /* 库不可用时回落环境变量 */
  }
  return Boolean(process.env.ABI_LLM_BASE_URL || process.env.OPENAI_BASE_URL);
}
