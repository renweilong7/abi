/**
 * 智能问数主流程。
 *
 *   问题 → 数据授权 → 治理上下文检索 → Prompt → 大模型生成 SQL
 *        → SQL 闸门 + 行级过滤/列级遮蔽 → 执行 → 图表推荐 → 审计落库
 *
 * 每一步的产物都会返回给前端，形成“可解释的问数”：
 * 用户能看到用了哪些指标、哪些表、应用了哪些权限。
 */
import { db } from "@/server/db";
import { conversations, datasources, messages, objects, queryRuns, semanticTerms, columns } from "@/server/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import type { SessionUser } from "@/server/auth";
import { accessPlanFor, loadScopeRows, buildAccessPlan, loadGrantsFor } from "@/server/policy/access";
import { applyRowRules } from "@/server/policy/scope";
import { getDriver } from "@/server/connectors/pool";
import { qualify, withTimeout, type Dialect } from "@/server/connectors";
import { retrieveContext, type RetrievedContext } from "./retrieve";
import { buildSystemPrompt, buildUserPrompt } from "./prompt";
import { guardSql } from "./guard";
import { chat, extractJson, resolveLlm } from "@/server/llm/client";

export type ChartType = "line" | "bar" | "pie" | "table" | "kpi";

export type AskResult = {
  status: "success" | "blocked" | "error" | "clarify";
  conversationId: string;
  messageId?: string;
  runId?: string;
  question: string;
  sql?: string;
  guardedSql?: string;
  title?: string;
  thought?: string;
  explanation?: string;
  chart?: ChartType;
  xField?: string;
  yFields?: string[];
  columns?: { name: string; type: string }[];
  rows?: Record<string, unknown>[];
  rowCount?: number;
  durationMs?: number;
  context?: {
    datasourceId: string;
    datasourceName: string;
    tables: { id: string; name: string; displayName: string; certified: boolean }[];
    metrics: { name: string; code: string; expression: string }[];
    terms: { term: string; definition: string }[];
    notes: string[];
  };
  policy?: {
    filters: { column: string; operator: string; values: string[]; scopeName: string }[];
    masks: { column: string; action: string; scopeName: string }[];
  };
  warnings?: string[];
  error?: string;
  model?: string;
  tokens?: number;
  usedFallback?: boolean;
};

export async function ask(params: {
  user: SessionUser;
  question: string;
  conversationId?: string | null;
  datasourceId?: string | null;
}): Promise<AskResult> {
  const question = params.question.trim();
  if (!question) throw new Error("问题不能为空");

  // ---- 会话
  let conversationId = params.conversationId ?? null;
  let conversation = conversationId
    ? (await db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1))[0]
    : undefined;
  if (conversation && conversation.userId !== params.user.id) throw new Error("无权访问该会话");
  if (!conversation) {
    conversationId = newId("conv");
    await db.insert(conversations).values({
      id: conversationId,
      userId: params.user.id,
      title: question.slice(0, 30),
      datasourceId: params.datasourceId ?? null,
      createdAt: nowSeconds(),
      updatedAt: nowSeconds(),
    });
  }
  const dsId = params.datasourceId ?? conversation?.datasourceId ?? null;
  if (!dsId) throw new Error("请先选择要问数的数据源");

  const [ds] = await db.select().from(datasources).where(eq(datasources.id, dsId)).limit(1);
  if (!ds) throw new Error("数据源不存在");

  const convCtx = parseJson<{ tableIds?: string[]; metricIds?: string[] }>(conversation?.context, {});

  const runId = newId("run");
  const startedAt = Date.now();

  // ---- 权限 & 上下文
  const plan = await accessPlanFor(params.user, dsId, { datasourceDefaultScopeId: ds.defaultScopeId });
  const history = conversationId
    ? (await db.select().from(messages).where(eq(messages.conversationId, conversationId)))
        .slice(-6)
        .map((m) => ({ role: m.role, content: m.content }))
    : [];

  const llm = await resolveLlm();
  if (!llm) {
    const msg =
      "尚未配置大模型。请在「系统设置 → 模型管理」中新增一个 OpenAI 兼容模型，或设置环境变量 ABI_LLM_BASE_URL / ABI_LLM_API_KEY / ABI_LLM_MODEL。";
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", error: msg, durationMs: Date.now() - startedAt });
    return {
      status: "error",
      conversationId: conversationId!,
      question,
      error: msg,
    };
  }

  const ctx = await retrieveContext({
    question,
    datasourceId: dsId,
    datasourceName: ds.name,
    dialect: ds.type,
    plan,
    pinned: convCtx,
  });

  if (ctx.tables.length === 0) {
    const msg = "当前账号没有可访问的表。请联系管理员在「权限中心 → 数据集授权」中为你的角色授予数据范围。";
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "blocked", error: msg, durationMs: Date.now() - startedAt, contextUsed: { notes: ctx.notes } });
    return { status: "blocked", conversationId: conversationId!, question, error: msg, context: summarizeContext(ctx), policy: { filters: [], masks: [] } };
  }

  const dialect = ds.type as Dialect;
  const system = buildSystemPrompt(ctx, dialect);
  const userPrompt = buildUserPrompt(question, history);

  const contextSummary = summarizeContext(ctx);

  // ---- LLM 生成
  let raw: Awaited<ReturnType<typeof chat>>;
  try {
    raw = await chat(llm, [
      { role: "system", content: system },
      { role: "user", content: userPrompt },
    ], { json: true, timeoutMs: 120_000 });
  } catch (e) {
    const msg = `模型调用失败：${(e as Error).message}`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary });
    return { status: "error", conversationId: conversationId!, question, error: msg, context: contextSummary, policy: { filters: [], masks: [] } };
  }

  let spec: GenSpec;
  try {
    spec = normalizeSpec(extractJson<GenSpec>(raw.content));
  } catch (e) {
    const msg = `模型输出无法解析：${(e as Error).message}｜原文：${raw.content.slice(0, 300)}`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: raw.usage.total });
    return { status: "error", conversationId: conversationId!, question, error: msg, context: contextSummary, policy: { filters: [], masks: [] } };
  }

  if (spec.clarify || !spec.sql) {
    const clarify = spec.clarify || "问题中没有可以定位的表或指标，请补充业务口径（例如：按月份统计销售额）。";
    const msgId = await persistAssistant(conversationId!, {
      status: "clarify",
      question,
      title: "需要澄清",
      explanation: clarify,
      context: contextSummary,
    });
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", error: clarify, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: raw.usage.total });
    return {
      status: "clarify",
      conversationId: conversationId!,
      messageId: msgId,
      question,
      title: "需要澄清",
      explanation: clarify,
      context: contextSummary,
      policy: { filters: [], masks: [] },
      model: raw.model,
      tokens: raw.usage.total,
    };
  }

  // ---- SQL 闸门
  const allowedTables = ctx.tables.map((t) => ({ schema: t.schema, name: t.name }));
  // 已勾选表里被取消勾选的字段，作为黑名单交给闸门
  const disabledColumns = await db
    .select({ name: columns.name, objectId: columns.objectId })
    .from(columns)
    .where(and(inArray(columns.objectId, ctx.tables.map((t) => t.id)), eq(columns.enabled, 0)));
  const guarded = guardSql(
    spec.sql,
    dialect,
    { allowedTables, blockedColumns: Array.from(new Set(disabledColumns.map((c) => c.name))) },
    1000,
  );
  if (!guarded.ok) {
    const msg = `SQL 安全检查未通过：${guarded.reason}`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "blocked", sql: spec.sql, error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: raw.usage.total });
    return {
      status: "blocked",
      conversationId: conversationId!,
      question,
      sql: spec.sql,
      error: msg,
      title: spec.title,
      explanation: spec.explanation,
      context: contextSummary,
      policy: { filters: [], masks: [] },
      model: raw.model,
      tokens: raw.usage.total,
    };
  }

  // ---- 行级 / 列级
  const rewritten = applyRowRules(dialect, guarded.sql, plan.scope, dsId);
  if (rewritten.blocked.length > 0) {
    const msg = `字段 ${rewritten.blocked.join("、")} 受数据范围保护，不允许查询`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "blocked", sql: spec.sql, guardedSql: guarded.sql, error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: raw.usage.total });
    return {
      status: "blocked",
      conversationId: conversationId!,
      question,
      sql: spec.sql,
      error: msg,
      context: contextSummary,
      policy: { filters: rewritten.filters, masks: rewritten.masks },
      model: raw.model,
    };
  }

  // ---- 执行
  const src = await getDriver(dsId);
  try {
    const result = await withTimeout(src.driver.execute(rewritten.sql, { timeoutMs: 60_000, maxRows: 1000 }), 65_000, "查询超时");
    const rows = result.rows;
    const durationMs = Date.now() - startedAt;
    const warnings = [...guarded.warnings];
    if (rows.length >= 1000) warnings.push("结果超过 1000 行，已截断");

    const payload: Partial<AskResult> = {
      status: "success",
      question,
      sql: spec.sql,
      guardedSql: rewritten.sql,
      title: spec.title,
      thought: spec.thought,
      explanation: spec.explanation,
      chart: spec.chart,
      xField: spec.xField,
      yFields: spec.yFields,
      columns: result.columns,
      rows,
      rowCount: rows.length,
      durationMs,
      context: contextSummary,
      policy: { filters: rewritten.filters, masks: rewritten.masks },
      warnings,
      model: raw.model,
      tokens: raw.usage.total,
    };

    const msgId = await persistAssistant(conversationId!, payload as AskResult);
    await persistRun({
      runId,
      conversationId,
      userId: params.user.id,
      datasourceId: dsId,
      question,
      status: "success",
      sql: spec.sql,
      guardedSql: rewritten.sql,
      rowCount: rows.length,
      durationMs,
      tokens: raw.usage.total,
      contextUsed: contextSummary,
    });
    await bumpConversation(conversationId!, dsId, ctx);
    await bumpPopularity(ctx);
    return { ...(payload as AskResult), conversationId: conversationId!, messageId: msgId, runId };
  } catch (e) {
    const err = (e as Error).message;
    const msg = `执行失败：${err}`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", sql: spec.sql, guardedSql: rewritten.sql, error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: raw.usage.total });
    return {
      status: "error",
      conversationId: conversationId!,
      question,
      sql: spec.sql,
      guardedSql: rewritten.sql,
      title: spec.title,
      explanation: spec.explanation,
      error: msg,
      context: contextSummary,
      policy: { filters: rewritten.filters, masks: rewritten.masks },
      model: raw.model,
      tokens: raw.usage.total,
    };
  }
}

type GenSpec = {
  thought?: string;
  sql?: string;
  chart?: ChartType;
  xField?: string;
  yFields?: string[];
  title?: string;
  explanation?: string;
  clarify?: string | null;
};

/** 校验模型给出的图表配置：字段必须在 SQL 输出列里，否则回退到合理默认值 */
function normalizeSpec(spec: GenSpec): GenSpec {
  const out: GenSpec = { ...spec };
  const cols = pickOutputColumns(spec.sql ?? "");
  if (!out.xField || !cols.includes(out.xField)) out.xField = cols[0];
  let y = (out.yFields ?? []).filter((f) => cols.includes(f));
  if (y.length === 0) y = cols.slice(1);
  out.yFields = y;
  if (!out.chart || !["line", "bar", "pie", "table", "kpi"].includes(out.chart)) {
    out.chart = y.length === 0 ? "kpi" : cols.length >= 3 ? "bar" : "bar";
  }
  if (out.chart === "kpi" && y.length === 0 && cols.length > 0) {
    out.chart = "table";
  }
  if (!out.title) out.title = "查询结果";
  return out;
}

/** 从 SELECT 里粗略取输出列别名（用于校验模型给的 xField / yFields） */
export function pickOutputColumns(sql: string): string[] {
  const m = sql.match(/^\s*select\s+([\s\S]*?)\bfrom\b/i);
  if (!m) return [];
  const selectList = m[1];
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = "";
  for (const ch of selectList) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.map((p) => {
    const asMatch = p.match(/\bas\s+["`\[]?([\w\u4e00-\u9fa5]+)["`\]]?\s*$/i);
    if (asMatch) return asMatch[1];
    const last = p.split(".").pop() ?? p;
    return last.replace(/["`\[\]]/g, "").trim();
  });
}

function summarizeContext(ctx: RetrievedContext): NonNullable<AskResult["context"]> {
  return {
    datasourceId: ctx.datasourceId,
    datasourceName: ctx.datasourceName,
    tables: ctx.tables.map((t) => ({ id: t.id, name: t.name, displayName: t.displayName, certified: t.certified })),
    metrics: ctx.metrics.map((m) => ({ name: m.name, code: m.code, expression: m.expression || `${m.agg}(${m.metricColumn})` })),
    terms: ctx.terms.map((t) => ({ term: t.term, definition: t.definition })),
    notes: ctx.notes,
  };
}

async function persistAssistant(conversationId: string, payload: Partial<AskResult>): Promise<string> {
  const id = newId("msg");
  await db.insert(messages).values({
    id,
    conversationId,
    role: "assistant",
    content: payload.explanation || payload.error || payload.title || "",
    payload: toJson(payload),
    createdAt: nowSeconds(),
  });
  return id;
}

export async function persistUserMessage(conversationId: string, content: string): Promise<string> {
  const id = newId("msg");
  await db.insert(messages).values({ id, conversationId, role: "user", content, payload: "{}", createdAt: nowSeconds() });
  return id;
}

async function persistRun(r: {
  runId: string;
  conversationId: string | null;
  userId: string;
  datasourceId: string | null;
  question: string;
  status: string;
  sql?: string;
  guardedSql?: string;
  rowCount?: number;
  durationMs?: number;
  tokens?: number;
  contextUsed?: unknown;
  error?: string;
}) {
  await db.insert(queryRuns).values({
    id: r.runId,
    conversationId: r.conversationId,
    userId: r.userId,
    datasourceId: r.datasourceId,
    question: r.question,
    status: r.status,
    sqlText: r.sql ?? "",
    guardedSql: r.guardedSql ?? "",
    rowCount: r.rowCount ?? 0,
    durationMs: r.durationMs ?? 0,
    tokens: r.tokens ?? 0,
    contextUsed: toJson(r.contextUsed ?? {}),
    errorMessage: r.error ?? "",
    createdAt: nowSeconds(),
  });
}

async function bumpConversation(conversationId: string, dsId: string, ctx: RetrievedContext) {
  await db
    .update(conversations)
    .set({
      updatedAt: nowSeconds(),
      context: toJson({ tableIds: ctx.tables.map((t) => t.id), metricIds: ctx.metrics.map((m) => m.id) }),
      ...(dsId ? { datasourceId: dsId } : {}),
    })
    .where(eq(conversations.id, conversationId));
}
async function bumpPopularity(ctx: RetrievedContext) {
  const ids = ctx.tables.map((t) => t.id);
  if (ids.length === 0) return;
  await db.update(objects).set({ popularity: sql`${objects.popularity} + 1` }).where(inArray(objects.id, ids));
}

/* ------------------------------------------------------------------ 供 UI 使用：权限面板 */

export async function explainPolicy(user: SessionUser, datasourceId: string) {
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, datasourceId)).limit(1);
  if (!ds) throw new Error("数据源不存在");
  const [grants, scopeRows] = await Promise.all([loadGrantsFor(user), loadScopeRows()]);
  const plan = buildAccessPlan(grants, datasourceId, scopeRows, user.isAdmin, ds.defaultScopeId);
  const rows = await db.select().from(objects).where(and(eq(objects.datasourceId, datasourceId), eq(objects.missing, 0)));
  const { tableAllowed } = await import("@/server/policy/access");
  const visible = rows.filter((o) => tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));
  return {
    plan,
    visibleTables: visible.length,
    totalTables: rows.length,
    scope: plan.scope,
    unrestricted: plan.unrestricted,
  };
}

export { semanticTerms, qualify };
