/**
 * 会话与轮次持久化
 *
 * 数据模型：**会话（conversation）是外层容器，轮次（turn）是会话里的一问一答**。
 *   - 会话：标题、所属数据源、最后活动时间（左侧列表按它排序 / 分组）
 *   - 轮次：问题、执行步骤快照、结构化成果、终态（对话流里一行一条）
 *
 * 与旧 `tasks` 的差别：那次设计把「一次执行」当最外层，导致每次提问都孤立成一条记录，
 * 追问时无法接上下文、左侧列表也退化成流水账。现在最外层是会话，轮次天然有序。
 */
import { db } from "@/server/db";
import { conversations, messages, modelConfigs, turns } from "@/server/db/schema";
import { and, desc, eq, sql } from "drizzle-orm";
import { nowSeconds } from "@/lib/utils";
import type { TaskEvidence, TaskInput, TaskOutcome, TaskPhase, TaskScope, TaskStep, TaskStatus, TraceItem } from "./run-stream";

export type TurnRecord = {
  id: string;
  conversationId: string;
  seq: number;
  question: string;
  /** 用户显式收窄的范围；`{}` = 全部可问范围 */
  scope: TaskScope;
  /** 本轮**实际用到**的数据源（execute_sql 收口），可能为空（只是聊天没查数） */
  datasourceIds: string[];
  /** 主数据源（`datasourceIds[0]`）；旧数据可能只有这一个 */
  datasourceId: string;
  datasourceName: string;
  status: TaskStatus;
  summary: string;
  explanation: string;
  steps: TaskStep[];
  phases: TaskPhase[];
  outcome: TaskOutcome | null;
  /** 模型与工具调用的完整轨迹 */
  trace: TraceItem[];
  error: string;
  durationMs: number;
  createdAt: number;
};

export type ConversationRecord = {
  id: string;
  title: string;
  /** 会话级可选范围（首次提问时确定，追问沿用） */
  scope: TaskScope;
  /** 最近一轮实际用到的数据源名（多个用「、」连接）；没有显示意义的旧字段名保留 */
  datasourceName: string | null;
  /** 轮次数 */
  turnCount: number;
  /** 最近一条轮次的摘要（列表副标题） */
  lastSummary: string;
  createdAt: number;
  updatedAt: number;
};

/* ------------------------------------------------------------------ 会话 */

export async function createConversation(params: {
  userId: string;
  title: string;
  /** 可选的会话级范围；不给就是「全部可问范围」 */
  scope?: TaskScope;
}): Promise<ConversationRecord> {
  const id = `conv_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const now = nowSeconds();
  const scope = normalizeScope(params.scope);
  await db.insert(conversations).values({
    id,
    userId: params.userId,
    title: params.title.slice(0, 60) || "新的会话",
    scope: JSON.stringify(scope),
    createdAt: now,
    updatedAt: now,
  });
  return {
    id,
    title: params.title.slice(0, 60),
    scope,
    datasourceName: null,
    turnCount: 0,
    lastSummary: "",
    createdAt: now,
    updatedAt: now,
  };
}

/** 读会话（校验归属：不是自己的会话一律当不存在） */
export async function getConversation(id: string, userId: string) {
  const [row] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
    .limit(1);
  return row ?? null;
}

/**
 * 会话列表（当前用户的全部会话，最近的在前）。
 *
 * 一次查询带出轮次数与最近摘要，避免前端 N+1：
 * 左栏要展示「3 轮 · 最后一条结论」，逐条再查会随会话数线性变慢。
 */
export async function listConversations(userId: string): Promise<ConversationRecord[]> {
  const rows = await db
    .select({
      id: conversations.id,
      title: conversations.title,
      scope: conversations.scope,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
      /**
       * 轮次数与最近摘要：优先取 `turns`（新链路），
       * 没有 turns 的旧会话回落到 `messages`（旧链路），否则历史会话在列表里会显示「0 轮」。
       *
       * ⚠️ 子查询里不能用 `conversations.id`：drizzle 在外层 select 的别名作用域下
       * 会把它渲染成**裸列名** `"id"`，子查询里就变成了 `t.id`（turns.id），条件恒假、计数恒 0（实测）。
       * 必须写全限定名 `conversations.id`。
       */
      /**
       * 新链路优先（turns），旧会话回落到 messages。
       * 用 CASE WHEN 而不是 UNION ALL：后者在 drizzle 的类型映射下会被当成单值返回，
       * 实测旧会话恒为 0。
       */
      turnCount: sql<number>`CASE
        WHEN (SELECT COUNT(*) FROM turns t WHERE t.conversation_id = conversations.id) > 0
          THEN (SELECT COUNT(*) FROM turns t WHERE t.conversation_id = conversations.id)
        ELSE (SELECT COUNT(*) FROM messages m
               WHERE m.conversation_id = conversations.id AND m.role = 'assistant')
      END`,
      lastSummary: sql<string>`COALESCE(
        (SELECT t.summary FROM turns t WHERE t.conversation_id = conversations.id ORDER BY t.seq DESC LIMIT 1),
        (SELECT m.content FROM messages m WHERE m.conversation_id = conversations.id AND m.role = 'assistant' ORDER BY m.seq DESC, m.created_at DESC LIMIT 1),
        ''
      )`,
      /**
       * 会话的「来源」：取**最近一轮实际用到的**数据源名。
       *
       * 链路上有两处写法：新数据在 `turns.datasource_name`（主库名），
       * 一轮跨库时各轮可能不同 —— 显示最近一轮即可，历史回放里每轮有自己的来源。
       */
      datasourceName: sql<string>`COALESCE(
        (SELECT t.datasource_name FROM turns t WHERE t.conversation_id = conversations.id ORDER BY t.seq DESC LIMIT 1),
        (SELECT d.name FROM datasources d WHERE d.id = ${conversations.datasourceId}),
        ''
      )`,
    })
    .from(conversations)
    .where(eq(conversations.userId, userId))
    .orderBy(desc(conversations.updatedAt))
    .limit(100);

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    scope: parseScope(r.scope),
    datasourceName: r.datasourceName || null,
    turnCount: Number(r.turnCount ?? 0),
    lastSummary: r.lastSummary ?? "",
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

export async function renameConversation(id: string, userId: string, title: string): Promise<void> {
  await db
    .update(conversations)
    .set({ title: title.slice(0, 60) })
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)));
}

export async function deleteConversation(id: string, userId: string): Promise<void> {
  const conv = await getConversation(id, userId);
  if (!conv) return;
  await db.delete(turns).where(eq(turns.conversationId, id));
  await db.delete(conversations).where(eq(conversations.id, id));
}

/**
 * 会话有活动（新轮次开始 / 结束）时刷新时间戳；标题保持首次问题不变。
 *
 * 不再写 `datasource_id`：会话不属于某个库。首次提问带了范围时由 `createConversation` 记进
 * `scope`，实际用到哪些库由每一轮的 `datasource_ids` 各自记录。
 */
export async function touchConversation(id: string): Promise<void> {
  await db.update(conversations).set({ updatedAt: nowSeconds() }).where(eq(conversations.id, id));
}

/* ------------------------------------------------------------------ 轮次 */

/** 新建一轮（先落 running，前端立刻能看到它出现在对话流里） */
export async function createTurn(params: {
  conversationId: string;
  userId: string;
  input: TaskInput;
}): Promise<TurnRecord> {
  const [last] = await db
    .select({ seq: turns.seq })
    .from(turns)
    .where(eq(turns.conversationId, params.conversationId))
    .orderBy(desc(turns.seq))
    .limit(1);
  const seq = (last?.seq ?? 0) + 1;
  const id = `turn_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const now = nowSeconds();
  const scope = normalizeScope(params.input.scope);
  await db.insert(turns).values({
    id,
    conversationId: params.conversationId,
    userId: params.userId,
    seq,
    question: params.input.question,
    scope: scopeJson(scope),
    status: "running",
    createdAt: now,
  });
  return {
    id,
    conversationId: params.conversationId,
    seq,
    question: params.input.question,
    scope,
    datasourceIds: [],
    datasourceId: "",
    datasourceName: "",
    status: "running",
    summary: "",
    explanation: "",
    steps: [],
    phases: [],
    outcome: null,
    trace: [],
    error: "",
    durationMs: 0,
    createdAt: now,
  };
}

export async function finishTurn(params: {
  id: string;
  status: TaskStatus;
  steps: TaskStep[];
  phases: TaskPhase[];
  outcome: TaskOutcome | null;
  trace?: TraceItem[];
  error?: string;
  durationMs: number;
}): Promise<void> {
  /**
   * 本轮实际用到的数据源：从成果里取（`execute_sql` 收口）。
   *
   * 顺带把主库写进 `datasource_id` / `datasource_name`：会话首条轮次的标题是问题本身，
   * 但「最近问数」「会话列表」这类只显示一列的地方仍然需要一个库名。
   */
  const used = (params.outcome?.evidence?.datasources ?? []).filter((d) => d.id && d.id !== "workspace");
  const primary = used[0];
  await db
    .update(turns)
    .set({
      status: params.status,
      datasourceIds: JSON.stringify(used.map((d) => d.id)),
      datasourceId: primary?.id ?? "",
      datasourceName: primary?.name ?? "",
      summary: params.outcome?.summary?.slice(0, 1000) ?? "",
      explanation: params.outcome?.explanation?.slice(0, 20000) ?? "",
      steps: JSON.stringify(params.steps),
      phases: JSON.stringify(params.phases),
      outcome: params.outcome ? JSON.stringify(params.outcome) : "",
      trace: JSON.stringify(params.trace ?? []),
      error: (params.error ?? "").slice(0, 2000),
      durationMs: params.durationMs,
    })
    .where(eq(turns.id, params.id));
}

export async function listTurns(conversationId: string, userId: string): Promise<TurnRecord[]> {
  const conv = await getConversation(conversationId, userId);
  if (!conv) return [];
  const rows = await db.select().from(turns).where(eq(turns.conversationId, conversationId)).orderBy(turns.seq);
  if (rows.length > 0) return rows.map(hydrate);
  /**
   * 兼容：这条会话下还没有 `turns` 记录，说明它是旧链路的产物（内容在 `messages` 里）。
   *
   * 旧会话不该在界面上凭空消失 —— 用户点进去看到的应该是它原本的对话。
   * 这里把 messages 按「用户提问 + 紧随其后的助手回答」重建成轮次；
   * 旧 payload 里若有 Agent 的结构化结果（summary/explanation/outcome）就一并还原。
   */
  return legacyTurnsFromMessages(conversationId);
}

export async function getTurn(id: string, userId: string): Promise<TurnRecord | null> {
  const [row] = await db.select().from(turns).where(eq(turns.id, id)).limit(1);
  if (!row || row.userId !== userId) return null;
  return hydrate(row);
}

/**
 * 会话历史：把已完成轮次的「问题 + 结论 + 执行过的 SQL + 用到的表」喂回 Agent。
 *
 * Agent 侧每次运行都是新会话（不依赖 Pi 的持久化），多轮能力靠这里重建上下文。
 * 只挑影响下一轮的要素：完整工具输出既没必要也会挤占上下文。
 */
export async function loadConversationHistory(
  conversationId: string,
  userId: string,
  limit = 12,
): Promise<{ question: string; answer: string; sql?: string; tables?: string[] }[]> {
  const rows = await listTurns(conversationId, userId);
  return rows
    .filter((t) => t.status !== "running" && (t.summary || t.explanation))
    .slice(-limit)
    .map((t) => ({
      question: t.question,
      answer: [t.summary, t.explanation].filter(Boolean).join("\n").slice(0, 2000),
      sql: t.outcome?.query?.executedSql,
      tables: t.outcome?.evidence?.tables?.map((x) => x.name),
    }));
}

/** 会话第一条轮次的问题，用作标题 */
export async function firstQuestionOf(conversationId: string): Promise<string | null> {
  const [row] = await db
    .select({ question: turns.question })
    .from(turns)
    .where(eq(turns.conversationId, conversationId))
    .orderBy(turns.seq)
    .limit(1);
  return row?.question ?? null;
}

function hydrate(row: typeof turns.$inferSelect): TurnRecord {
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    question: row.question,
    scope: parseScope(row.scope),
    /**
     * 老轮次没有 `datasource_ids`（迁移补的默认值是 `'[]'`）：这时回落到 `datasource_id` 单值，
     * 否则「用到的库」会在回放里凭空消失。解析失败也走同一条回落。
     */
    datasourceIds: legacyDatasourceIds(row),
    datasourceId: row.datasourceId,
    datasourceName: row.datasourceName,
    status: (row.status as TaskStatus) ?? "running",
    summary: row.summary,
    explanation: row.explanation,
    steps: parseJson<TaskStep[]>(row.steps, []),
    phases: parseJson<TaskPhase[]>(row.phases, []),
    outcome: row.outcome ? parseJson<TaskOutcome | null>(row.outcome, null) : null,
    trace: parseJson<TraceItem[]>(row.trace, []),
    error: row.error,
    durationMs: row.durationMs,
    createdAt: row.createdAt,
  };
}

/**
 * 本轮用到的数据源 id 列表：**空数组 = 老数据**，回落到 `datasource_id` 单列。
 *
 * 注意不能写成 `parseJson(ids, fallback)`：`'[]'` 是合法 JSON，parse 成功就永远不会走
 * fallback —— 老轮次会显示成「一个库都没用」。判断「空」要在解析**之后**做。
 */
function legacyDatasourceIds(row: typeof turns.$inferSelect): string[] {
  const parsed = parseJson<string[]>(row.datasourceIds, []);
  if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  return row.datasourceId ? [row.datasourceId] : [];
}

/** 去掉空字段：`{ datasourceId: "", domain: "" }` 与「没有范围」是同一件事，不该在库里出现两种写法 */
function normalizeScope(scope: TaskScope | null | undefined): TaskScope {
  const out: TaskScope = {};
  const dsId = scope?.datasourceId?.trim();
  if (dsId) {
    out.datasourceId = dsId;
    const dsName = scope?.datasourceName?.trim();
    if (dsName) out.datasourceName = dsName;
  }
  const domain = scope?.domain?.trim();
  if (domain) out.domain = domain;
  return out;
}

/** 空范围存空串：历史数据（迁移补的默认值）与「没有范围」都解析成 `{}` */
function scopeJson(scope: TaskScope): string {
  return Object.keys(scope).length === 0 ? "" : JSON.stringify(scope);
}

/** 读范围：容忍空串、坏 JSON、以及老库的 `{}` */
function parseScope(raw: string): TaskScope {
  const value = parseJson<TaskScope>(raw, {});
  return normalizeScope(value && typeof value === "object" ? value : {});
}

function parseJson<T>(raw: string, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type { TaskEvidence, TaskInput, TaskOutcome, TaskPhase, TaskScope, TaskStatus, TaskStep, TraceItem };

/**
 * 从 `messages` 表重建旧会话的轮次（只读兼容，不写回 turns 表）。
 *
 * 形状尽量对齐 `TurnRecord`：旧记录没有步骤时间线，`steps` 为空数组，
 * 前端会渲染成「未调用工具」——这是如实反映，好过伪造一条看起来完整的轨迹。
 */
async function legacyTurnsFromMessages(conversationId: string): Promise<TurnRecord[]> {
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(messages.seq, messages.createdAt);

  const out: TurnRecord[] = [];
  let pendingQuestion: string | null = null;
  for (const m of rows) {
    if (m.role === "user") {
      pendingQuestion = m.content;
      continue;
    }
    if (m.role !== "assistant") continue;
    const payload = parseJson<Record<string, unknown>>(m.payload, {});
    const summary =
      (typeof payload.summary === "string" && payload.summary) ||
      (typeof payload.title === "string" && payload.title) ||
      (typeof payload.reply === "string" && payload.reply) ||
      "";
    const explanation =
      (typeof payload.explanation === "string" && payload.explanation) ||
      (typeof payload.reply === "string" && payload.reply) ||
      m.content;
    if (!summary && !explanation) {
      pendingQuestion = null;
      continue;
    }
    out.push({
      id: m.id,
      conversationId,
      seq: out.length + 1,
      question: pendingQuestion ?? "",
      scope: {},
      datasourceIds: typeof payload.datasourceId === "string" && payload.datasourceId ? [payload.datasourceId] : [],
      datasourceId: typeof payload.datasourceId === "string" ? payload.datasourceId : "",
      datasourceName: "",
      status: typeof payload.error === "string" && payload.error ? "error" : "success",
      summary: String(summary),
      explanation: String(explanation),
      steps: [],
      phases: [],
      outcome:
        payload.outcome && typeof payload.outcome === "object"
          ? (payload.outcome as TaskOutcome)
          : buildLegacyOutcome(payload),
      trace: [],
      error: typeof payload.error === "string" ? payload.error : "",
      durationMs: typeof payload.durationMs === "number" ? payload.durationMs : 0,
      createdAt: m.createdAt,
    });
    pendingQuestion = null;
  }
  return out;
}

/** 旧 payload → 成果（尽量还原可展示的部分） */
function buildLegacyOutcome(payload: Record<string, unknown>): TaskOutcome | null {
  const rows = Array.isArray(payload.rows) ? (payload.rows as Record<string, unknown>[]) : [];
  const columns = Array.isArray(payload.columns) ? (payload.columns as { name: string; type: string }[]) : [];
  const sql = typeof payload.sql === "string" ? payload.sql : typeof payload.guardedSql === "string" ? payload.guardedSql : "";
  if (rows.length === 0 && !sql) return null;
  const chartType = typeof payload.chart === "string" ? payload.chart : "table";
  return {
    summary: typeof payload.summary === "string" ? payload.summary : "",
    explanation: typeof payload.explanation === "string" ? payload.explanation : "",
    chart: {
      type: (["line", "bar", "pie", "table", "kpi"].includes(chartType) ? chartType : "table") as TaskOutcome["chart"]["type"],
      xField: typeof payload.xField === "string" ? payload.xField : undefined,
      yFields: Array.isArray(payload.yFields) ? (payload.yFields as string[]) : undefined,
    },
    dataset: rows.length
      ? { columns, rows, totalRows: rows.length, hasMore: false }
      : undefined,
    query: sql
      ? {
          sql,
          executedSql: sql,
          rowFilters: [],
          columnMasks: [],
          defaultFilters: [],
          limitAppended: false,
          warnings: Array.isArray(payload.warnings) ? (payload.warnings as string[]) : [],
        }
      : undefined,
    warnings: Array.isArray(payload.warnings) ? (payload.warnings as string[]) : [],
  };
}

/**
 * 是否已配置可用模型（页面据此提示去「模型管理」）。
 *
 * 从已废弃的 `conversation.ts` 迁来：那里曾经是会话持久化的另一份实现，
 * 与本文件的重合函数（createConversation / getConversation / touchConversation …）
 * 早已全部改走本文件，只留下这一个被页面使用的函数。两份实现并存会让
 * 约束改动只生效一半，因此合并到唯一的会话层。
 */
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
