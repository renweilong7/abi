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
import { conversations, datasources, messages, objects, queryRuns, semanticTerms, semanticRelations, columns } from "@/server/db/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import type { SessionUser } from "@/server/auth";
import { accessPlanFor, loadScopeRows, buildAccessPlan, loadGrantsFor } from "@/server/policy/access";
import { applyRowRules } from "@/server/policy/scope";
import { getDriver } from "@/server/connectors/pool";
import { qualify, withTimeout, type Dialect } from "@/server/connectors";
import { retrieveContext, type RetrievedContext } from "./retrieve";
import { buildSystemPrompt, buildMessageList, buildWidePlanPrompt, buildWideCalcPrompt, turnRecordFromPayload, type TurnMessage } from "./prompt";
import { deriveBase, type RelationEdge, type TableRef } from "./wide-plan";
import { resolvePlan } from "./wide-plan-resolve";
import { buildWideSql, WIDE_ALIAS } from "./wide-sql";
import { checkStage2Sql, composeFinalSql, wideSchemaText } from "./stage2";
import { guardSql } from "./guard";
import { fixChineseIdentifiers } from "./sql-fixup";
import { chat, extractJson, resolveLlm } from "@/server/llm/client";
import { createTrace, type Tracer } from "./trace";
import type { Trace } from "@/app/(console)/ask/trace-types";
import {
  classifyQuestion,
  collectPlatformFacts,
  metaTextFromFacts,
  replyChitchat,
  replyMeta,
} from "./intent";

export type ChartType = "line" | "bar" | "pie" | "table" | "kpi";

export type AskResult = {
  /** clarify：走的是问数链路但模型要求澄清；reply：直接对话回答（闲聊 / 平台问题） */
  status: "success" | "blocked" | "error" | "clarify" | "reply";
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
  /** 直接对话回答时的文本（status = "reply"），不来自任何查询 */
  reply?: string;
  /** 本轮分流结论：chitchat / meta 为直接回答，data 走了完整问数链路 */
  intent?: "data" | "chitchat" | "meta";
  /** 执行轨迹（前端「轨迹」页展示） */
  trace?: Trace;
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
  const trace = createTrace(startedAt);

  // ---- 权限 & 上下文
  const authSpan = trace.start("auth", "数据授权");
  const plan = await accessPlanFor(params.user, dsId, { datasourceDefaultScopeId: ds.defaultScopeId });
  authSpan.end(
    plan.unrestricted ? "全量可见" : `授权模式：${plan.scope.scopes.length} 个数据范围生效`,
    [
      { label: "数据源", value: ds.name },
      { label: "授权范围", value: plan.unrestricted ? "不限（管理员）" : `${plan.allowPatterns.length} 条 allow / ${plan.denyPatterns.length} 条 deny` },
      { label: "数据范围", value: plan.scope.scopes.map((x) => x.name).join("、") || "无" },
    ],
  );
  // 完整会话历史：不限制条数（模型上下文足够大），用户消息原样保留。
  // 助手轮带上 payload 里的查询产物（SQL / 表 / 口径 / 错误），
  // 否则模型只能看到解释文本，下一轮就"忘了"上轮到底写了什么 SQL。
  const history = conversationId ? await loadTurnHistory(conversationId) : [];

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

  const recallSpan = trace.start("recall", "召回治理上下文");
  const ctx = await retrieveContext({
    question,
    datasourceId: dsId,
    datasourceName: ds.name,
    dialect: ds.type,
    plan,
    pinned: convCtx,
  });
  recallSpan.end(
    `召回 ${ctx.tables.length} 张表、${ctx.metrics.length} 个指标、${ctx.terms.length} 个术语`,
    [
      { label: "表", value: ctx.tables.map((t) => t.name).join("、") || "无", mono: true },
      { label: "指标", value: ctx.metrics.map((m) => m.name).join("、") || "无" },
      { label: "术语", value: ctx.terms.map((t) => t.term).join("、") || "无" },
      { label: "关联", value: `${ctx.relations.length} 条` },
      ...(ctx.notes.length ? [{ label: "说明", value: ctx.notes.join("；") }] : []),
    ],
    ctx.tables.length === 0 ? "warn" : "ok",
  );

  // ---- 分流：闲聊 / 平台问题 / 数据问题
  // 放在召回之后：分类模型需要知道「当前数据源有哪些表和指标」，才能区分
  // 「你能做什么」和「你能查哪些数据」。判定失败一律按数据问题处理。
  const intentSpan = trace.start("intent", "判断提问意图");
  const classified = await classifyQuestion({
    question,
    history,
    hint: { tables: ctx.tables.map((t) => t.name), metrics: ctx.metrics.map((m) => m.name) },
    llm,
  });
  intentSpan.tokens(classified.tokens);
  intentSpan.end(
    `${INTENT_LABEL[classified.intent]}${classified.reason ? `：${classified.reason}` : ""}`,
    [
      { label: "判定方式", value: classified.by === "model" ? "模型分类" : "规则兜底" },
      { label: "意图", value: classified.intent },
    ],
    classified.by === "model" ? "ok" : "warn",
  );

  if (classified.intent !== "data") {
    return answerDirectly({
      kind: classified.intent,
      question,
      history,
      dsId,
      plan,
      llm,
      trace,
      runId,
      conversationId: conversationId!,
      userId: params.user.id,
      startedAt,
      tokensSoFar: classified.tokens,
    });
  }

  if (ctx.tables.length === 0) {
    const msg = "当前账号没有可访问的表。请联系管理员在「权限中心 → 数据集授权」中为你的角色授予数据范围。";
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "blocked", error: msg, durationMs: Date.now() - startedAt, contextUsed: { notes: ctx.notes } });
    return { status: "blocked", conversationId: conversationId!, question, error: msg, context: summarizeContext(ctx), trace: trace.finish(), policy: { filters: [], masks: [] } };
  }

  const dialect = ds.type as Dialect;

  const contextSummary = summarizeContext(ctx);

  // ---- LLM 生成
  // 两阶段：≥2 张候选表时，先让模型出「宽表计划」由系统确定性拉宽，
  // 再让模型在宽表 w 上做计算；任何环节失败都回退到单阶段。
  let raw: Awaited<ReturnType<typeof chat>> | null = null;
  let wide: Awaited<ReturnType<typeof planWide>> = null;
  if (ctx.tables.length >= 2) {
    wide = await planWide({ ctx, question, history, llm, dialect, dsId, trace, notice: (m: string) => contextSummary.notes.push(m) }).catch((e: Error) => {
      contextSummary.notes.push(`宽表流程失败，已回退到单阶段：${e.message}`);
      return null;
    });
  }
  if (wide) trace.setTwoStage(true);

  const system = buildSystemPrompt(ctx, dialect);

  if (!wide) {
    const llmSpan = trace.start("llm", "模型生成 SQL");
    try {
      raw = await chat(llm, [
        { role: "system", content: system },
        ...buildMessageList(question, history),
      ], { json: true, timeoutMs: 120_000 });
      llmSpan.tokens(raw.usage.total);
      llmSpan.end(
        `模型返回 ${raw.content.length} 字符`,
        [
          { label: "模型", value: raw.model ?? "-" },
          { label: "prompt", value: `${system.length} 字符` },
          { label: "tokens", value: `${raw.usage.prompt} / ${raw.usage.completion}` },
        ],
      );
    } catch (e) {
      llmSpan.end((e as Error).message, undefined, "error");
      const msg = `模型调用失败：${(e as Error).message}`;
      await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary });
      return { status: "error", conversationId: conversationId!, question, error: msg, context: contextSummary, policy: { filters: [], masks: [] }, trace: trace.finish() };
    }
  }

  let spec: GenSpec;
  try {
    spec = wide
      ? normalizeSpec(wide.spec)
      : normalizeSpec(extractJson<GenSpec>(raw!.content));
    // 两阶段：把宽表 CTE 拼到模型 SQL 前面，后面闸门/改写/执行全部复用
    if (wide) spec.sql = composeFinalSql(wide.wideSql, spec.sql ?? "");
  } catch (e) {
    const msg = `模型输出无法解析：${(e as Error).message}`;
    const bad = wide ? JSON.stringify(wide.spec).slice(0, 300) : (raw?.content.slice(0, 300) ?? "");
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", error: `${msg}｜原文：${bad}`, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: raw?.usage.total ?? wide?.tokens ?? 0 });
    return { status: "error", conversationId: conversationId!, question, error: msg, context: contextSummary, trace: trace.finish(), policy: { filters: [], masks: [] } };
  }

  // 两阶段里模型在阶段 A 就要求澄清的情况
  if (wide?.clarify && !wide.spec.sql) {
    spec.clarify = wide.clarify;
  }

  // 模型名与 token 用量：两阶段是两次调用，token 相加
  const modelName = wide ? wide.model : raw?.model;
  const tokensUsed = (raw?.usage.total ?? 0) + (wide?.tokens ?? 0);
  if (spec.clarify || !spec.sql) {
    const clarify = spec.clarify || "问题中没有可以定位的表或指标，请补充业务口径（例如：按月份统计销售额）。";
    const msgId = await persistAssistant(conversationId!, {
      status: "clarify",
      question,
      title: "需要澄清",
      explanation: clarify,
      context: contextSummary,
    });
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", error: clarify, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: tokensUsed });
    return {
      status: "clarify",
      conversationId: conversationId!,
      messageId: msgId,
      question,
      title: "需要澄清",
      explanation: clarify,
      context: contextSummary,
      policy: { filters: [], masks: [] },
      model: modelName,
      tokens: tokensUsed,
      trace: trace.finish(),
    };
  }

  // ---- 标识符修复：中文别名必须加引号，否则 ClickHouse/MySQL 直接语法报错
  // 模型经常忘记，这里在进闸门之前统一兜住，闸门校验的就是最终会执行的 SQL
  const fixSpan = trace.start("fixup", "标识符修复");
  const fixup = fixChineseIdentifiers(spec.sql ?? "", dialect);
  if (fixup.fixed.length > 0) {
    spec.sql = fixup.sql;
    fixSpan.end(
      `为 ${fixup.fixed.length} 个中文标识符加引号`,
      [{ label: "修复的标识符", value: fixup.fixed.join("、"), mono: true }, { label: "SQL", value: fixup.sql, mono: true }],
    );
  } else {
    fixSpan.end("无需修复", undefined, "skipped");
  }

  // ---- SQL 闸门
  const allowedTables = ctx.tables.map((t) => ({ schema: t.schema, name: t.name }));
  // 已勾选表里被取消勾选的字段，作为黑名单交给闸门
  const disabledColumns = await db
    .select({ name: columns.name, objectId: columns.objectId })
    .from(columns)
    .where(and(inArray(columns.objectId, ctx.tables.map((t) => t.id)), eq(columns.enabled, 0)));
  const guardSpan = trace.start("guard", "SQL 安全闸门");
  const guarded = guardSql(
    spec.sql ?? "",
    dialect,
    { allowedTables, blockedColumns: Array.from(new Set(disabledColumns.map((c) => c.name))) },
    1000,
  );
  if (guarded.ok) {
    guardSpan.end(
      guarded.warnings.length ? `通过（${guarded.warnings.join("；")}）` : "通过",
      [
        { label: "允许的表", value: allowedTables.map((t) => t.name).join("、") || "无" },
        { label: "SQL", value: guarded.sql, mono: true },
      ],
      guarded.warnings.length ? "warn" : "ok",
    );
  } else {
    guardSpan.end(`拦截：${guarded.reason}`, [{ label: "SQL", value: spec.sql ?? "", mono: true }], "error");
  }
  if (!guarded.ok) {
    const msg = `SQL 安全检查未通过：${guarded.reason}`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "blocked", sql: spec.sql, error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: tokensUsed });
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
      model: modelName,
      tokens: tokensUsed,
      trace: trace.finish(),
    };
  }

  // ---- 行级 / 列级
  const policySpan = trace.start("policy", "行级过滤 / 列级遮蔽");
  const rewritten = applyRowRules(dialect, guarded.sql, plan.scope, dsId);
  policySpan.end(
    rewritten.filters.length || rewritten.masks.length
      ? `${rewritten.filters.length} 条行级过滤，${rewritten.masks.length} 个列级遮蔽`
      : "未命中任何数据范围",
    [
      { label: "行级过滤", value: rewritten.filters.map((f) => `${f.column} ${f.operator} (${f.values.join(",")})`).join("；") || "无", mono: true },
      { label: "列级遮蔽", value: rewritten.masks.map((m) => `${m.column}:${m.action}`).join("；") || "无", mono: true },
      { label: "最终 SQL", value: rewritten.sql, mono: true },
    ],
    rewritten.blocked.length ? "error" : "ok",
  );
  if (rewritten.blocked.length > 0) {
    const msg = `字段 ${rewritten.blocked.join("、")} 受数据范围保护，不允许查询`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "blocked", sql: spec.sql, guardedSql: guarded.sql, error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: tokensUsed });
    return {
      status: "blocked",
      conversationId: conversationId!,
      question,
      sql: spec.sql,
      error: msg,
      context: contextSummary,
      policy: { filters: rewritten.filters, masks: rewritten.masks },
      model: modelName,
      trace: trace.finish(),
    };
  }

  // ---- 执行
  const src = await getDriver(dsId);
  const execSpan = trace.start("execute", "执行查询");
  try {
    const result = await withTimeout(src.driver.execute(rewritten.sql, { timeoutMs: 60_000, maxRows: 1000 }), 65_000, "查询超时");
    execSpan.end(
      `${result.rows.length} 行 × ${result.columns.length} 列`,
      [{ label: "耗时", value: `${result.durationMs} ms` }],
    );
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
      model: modelName,
      tokens: tokensUsed,
      trace: trace.finish(),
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
      tokens: tokensUsed,
      contextUsed: contextSummary,
    });
    await bumpConversation(conversationId!, dsId, ctx);
    await bumpPopularity(ctx);
    return { ...(payload as AskResult), conversationId: conversationId!, messageId: msgId, runId };
  } catch (e) {
    const err = (e as Error).message;
    const msg = `执行失败：${err}`;
    await persistRun({ runId, conversationId, userId: params.user.id, datasourceId: dsId, question, status: "error", sql: spec.sql, guardedSql: rewritten.sql, error: msg, durationMs: Date.now() - startedAt, contextUsed: contextSummary, tokens: tokensUsed });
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
      model: modelName,
      tokens: tokensUsed,
      trace: trace.finish(),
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

const INTENT_LABEL = { data: "数据问题，走问数链路", chitchat: "闲聊，直接回复", meta: "平台问题，按元数据回答" } as const;

/**
 * 直接回答：不走 SQL 链路，但同样落库到 messages / query_runs，保证会话时间线完整。
 *
 * status 记为 "reply"（而不是 success/error）：
 *   - 不计入「问数成功率」与失败数，但会话里能看到、审计里查得到
 */
async function answerDirectly(args: {
  kind: "chitchat" | "meta";
  question: string;
  history: TurnMessage[];
  dsId: string;
  plan: Awaited<ReturnType<typeof accessPlanFor>>;
  llm: NonNullable<Awaited<ReturnType<typeof resolveLlm>>>;
  trace: Tracer;
  runId: string;
  conversationId: string;
  userId: string;
  startedAt: number;
  tokensSoFar: number;
}): Promise<AskResult> {
  const { kind, question, history, dsId, plan, llm, trace, runId, conversationId, userId, startedAt } = args;

  const replySpan = trace.start("reply", kind === "chitchat" ? "生成闲聊回复" : "按平台元数据回答");
  let text = "";
  let model = llm.model;
  let tokens = args.tokensSoFar;
  let failed: string | null = null;

  try {
    if (kind === "chitchat") {
      const r = await replyChitchat({ question, history, llm, datasourceName: "" });
      text = r.text;
      model = r.model ?? model;
      tokens += r.tokens;
    } else {
      const facts = await collectPlatformFacts(dsId, plan);
      try {
        const r = await replyMeta({ question, facts, llm });
        text = r.text;
        model = r.model ?? model;
        tokens += r.tokens;
      } catch {
        // 模型挂了也要如实回答：用元数据模板兜底
        text = metaTextFromFacts(facts);
      }
      replySpan.end(
        `${facts.visibleTables}/${facts.totalTables} 张可见表，${facts.metrics.length} 个指标`,
        [
          { label: "可见表", value: facts.tables.map((t) => t.name).join("、") || "无", mono: true },
          { label: "指标", value: facts.metrics.map((m) => m.name).join("、") || "无" },
          { label: "数据范围", value: facts.unrestricted ? "不限" : facts.scopes.join("、") || "无" },
        ],
      );
    }
  } catch (e) {
    failed = (e as Error).message;
  }

  if (!text) {
    text =
      kind === "chitchat"
        ? "我在。你直接说想查什么业务数据，我可以帮你转成查询并画成图表。"
        : "这个数据源里，你可以直接问我业务数据问题，我会在你有权限的范围内生成查询。";
  }
  const isFallback = Boolean(failed);
  if (isFallback) {
    replySpan.end(`模型回复失败，已用兜底话术：${failed}`.slice(0, 120), undefined, "warn");
  } else if (kind === "chitchat") {
    replySpan.end(`回复 ${text.length} 字符`);
  }

  const durationMs = Date.now() - startedAt;
  const payload: AskResult = {
    status: "reply",
    conversationId,
    question,
    intent: kind,
    reply: text,
    title: kind === "chitchat" ? "对话" : "平台说明",
    model,
    tokens,
    durationMs,
    trace: trace.finish(),
  };

  const msgId = await persistAssistant(conversationId, payload);
  await persistRun({
    runId,
    conversationId,
    userId,
    datasourceId: dsId,
    question,
    status: "reply",
    durationMs,
    tokens,
    contextUsed: { intent: kind, skipped: "直接回答，未检索数据" },
  });
  return { ...payload, messageId: msgId, runId };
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

/**
 * 读会话历史，组装成「用户原文 + 带查询产物的助手轮」列表。
 *
 * 需要特殊处理的一类消息：编辑器里的「插入」操作会通过 persistUserMessage
 * 把 SQL 伪装成一条用户消息落库（用户在输入框里点了插入），这一轮模型其实
 * 没有执行它，下一轮看到时会误以为"这句话真的查过了"。这里把它标成
 * inserted_only，并明确告诉模型"未执行"。
 */
async function loadTurnHistory(conversationId: string): Promise<TurnMessage[]> {
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt));

  const isInsertedSql = (content: string) => /^\s*(select|with)\b/i.test(content) && /\bfrom\b/i.test(content);

  return rows.map((m): TurnMessage => {
    if (m.role !== "assistant") return { role: "user", content: m.content };
    const payload = parseJson<Record<string, unknown>>(m.payload, {});
    const record = turnRecordFromPayload("", payload, m.content);
    // 当前问题由本轮传入，不在这里重复；其余轮次保留原始问题
    return { role: "assistant", content: m.content, record };
  }).map((msg, i, arr): TurnMessage => {
    // 被插入的 SQL 挂在它前一条用户消息上
    if (msg.role === "user" && isInsertedSql(msg.content)) {
      const next = arr[i + 1];
      if (next?.role === "assistant" && next.record) {
        return {
          ...next,
          record: { ...next.record, status: "inserted_only", question: msg.content, sql: msg.content, executedSql: undefined, rowCount: undefined, reason: undefined },
        };
      }
    }
    return msg;
  }).filter((msg, i, arr) => !(msg.role === "user" && isInsertedSql(msg.content) && arr[i + 1]?.role === "assistant"));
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

/* ------------------------------------------------------------------ 两阶段宽表流程 */

/**
 * 阶段 A：模型只产出「宽表计划」→ 系统按配置的关联关系确定性拉宽成 w。
 * 阶段 B：模型在 w 上写任意复杂的 SQL（允许子查询 / 窗口函数 / CTE）。
 *
 * 返回 null 表示「本次不走两阶段」（单表、或计划被判定为无需拉宽），调用方回退到单阶段。
 * 抛异常表示两阶段失败，调用方同样回退。
 */
async function planWide(args: {
  ctx: RetrievedContext;
  question: string;
  history: TurnMessage[];
  llm: NonNullable<Awaited<ReturnType<typeof resolveLlm>>>;
  dialect: Dialect;
  dsId: string;
  trace: Tracer;
  notice: (msg: string) => void;
}): Promise<{
  spec: GenSpec & { sql?: string };
  wideSql: string;
  columns: { alias: string; table: string; column: string }[];
  base: string;
  joined: string[];
  model?: string;
  tokens: number;
  /** 阶段 A 就判定要澄清时透传 */
  clarify: string | null;
} | null> {
  const { ctx, question, history, llm, dialect, dsId, trace } = args;
  const tableIds = ctx.tables.map((t) => t.id);

  // 候选表之间的关联关系（两端都在候选集里才有意义）
  const relRows = await db
    .select()
    .from(semanticRelations)
    .where(and(eq(semanticRelations.datasourceId, dsId), eq(semanticRelations.enabled, 1)));
  const edges: RelationEdge[] = relRows.filter(
    (r) => tableIds.includes(r.leftTableId) && tableIds.includes(r.rightTableId),
  );
  // 没有任何关联关系就没有拉宽的基础，直接走单阶段
  if (edges.length === 0) {
    args.notice("候选表之间没有配置关联关系，跳过宽表流程");
    return null;
  }

  const tables: TableRef[] = ctx.tables.map((t) => ({ id: t.id, name: t.name, schema: t.schema }));
  const derived = deriveBase(tableIds, edges);

  // ---- 阶段 A：出计划
  const planSystem = buildWidePlanPrompt(ctx, dialect);
  const planSpan = trace.start("plan", "阶段 A：生成宽表计划");
  const planRaw = await chat(llm, [
    { role: "system", content: planSystem },
    ...buildMessageList(question, history),
  ], { json: true, timeoutMs: 120_000 });
  planSpan.tokens(planRaw.usage.total);

  const planJson = extractJson<{
    base?: string;
    joins?: { table?: string; columns?: string[] }[];
    keepColumns?: string[];
    filters?: { table?: string; column?: string; op?: string; value?: string | string[] }[];
    complexity?: string;
    clarify?: string | null;
  }>(planRaw.content);

  if (planJson.clarify) {
    planSpan.end(`要求澄清：${planJson.clarify}`, undefined, "warn");
    return {
      spec: { clarify: planJson.clarify, sql: "" },
      wideSql: "",
      columns: [],
      base: "",
      joined: [],
      model: planRaw.model,
      tokens: planRaw.usage.total,
      clarify: planJson.clarify,
    };
  }

  // ---- 校验并解析计划
  const candidates = ctx.tables.map((t) => ({
    table: { id: t.id, name: t.name, schema: t.schema },
    columns: new Set(t.columns.map((c) => c.name)),
  }));
  const resolved = resolvePlan(planJson, candidates, edges, derived.baseId);
  if (!resolved.ok) {
    planSpan.end(`计划不可用：${resolved.reason}`, undefined, "warn");
    args.notice(`宽表计划不可用：${resolved.reason}`);
    return null;
  }
  planSpan.end(
    `base=${ctx.tables.find((t) => t.id === resolved.plan.baseTableId)?.name ?? "?"}，${resolved.plan.joins.length} 张关联表，${resolved.plan.keepColumns.length} 列`,
    [
      { label: "基底表", value: ctx.tables.find((t) => t.id === resolved.plan.baseTableId)?.name ?? "?", mono: true },
      { label: "复杂度", value: resolved.plan.complexity === "complex" ? "复杂（走第二阶段）" : "简单" },
      { label: "原始计划", value: JSON.stringify(planJson), mono: true },
    ],
  );

  // ---- 组装拉宽 SQL
  const wideSpan = trace.start("wide", "确定性拉宽成 CTE");
  const wide = buildWideSql(
    { baseTableId: resolved.plan.baseTableId, joins: resolved.plan.joins, keepColumns: resolved.plan.keepColumns },
    tables,
    edges,
    dialect,
  );
  if (!wide.ok) {
    wideSpan.end(`拉宽失败：${wide.reason}`, undefined, "warn");
    args.notice(`拉宽失败：${wide.reason}`);
    return null;
  }
  wideSpan.end(
    `${wide.baseName}${wide.joinedTables.length ? ` + ${wide.joinedTables.join(" + ")}` : ""}，${wide.columns.length} 列`,
    [{ label: "拉宽 SQL", value: wide.sql, mono: true }],
  );
  args.notice(`宽表：${wide.baseName}${wide.joinedTables.length ? ` + ${wide.joinedTables.join(" + ")}` : ""}`);

  // ---- 阶段 B：在 w 上写计算 SQL
  const tableNameOf = (id: string) => ctx.tables.find((t) => t.id === id)?.name ?? id;
  const schemaText = wideSchemaText(wide.columns, tableNameOf);

  const calcSpan = trace.start("calc", "阶段 B：宽表上计算");
  const calcRaw = await chat(llm, [
    { role: "system", content: buildWideCalcPrompt(ctx, dialect, schemaText) },
    ...buildMessageList(question, history),
  ], { json: true, timeoutMs: 120_000 });
  calcSpan.tokens(calcRaw.usage.total);

  const calc = extractJson<GenSpec>(calcRaw.content);
  const guardStage2 = checkStage2Sql(calc.sql ?? "");
  if (!guardStage2.ok) {
    // 模型试图绕过宽表直接查原始表：拒绝，回退单阶段（那里有完整闸门）
    calcSpan.end(`SQL 不合法：${guardStage2.reason}`, undefined, "error");
    trace.note("fallback", "回退到单阶段", guardStage2.reason, "error");
    args.notice(`第二阶段 SQL 不合法：${guardStage2.reason}`);
    return null;
  }
  calcSpan.end(
    `只引用宽表 w，${(calc.sql ?? "").length} 字符`,
    [{ label: "计算 SQL", value: calc.sql ?? "", mono: true }],
  );

  return {
    spec: calc,
    wideSql: wide.sql,
    columns: wide.columns.map((c) => ({ alias: c.alias, table: tableNameOf(c.tableId), column: c.column })),
    base: wide.baseName,
    joined: wide.joinedTables,
    model: calcRaw.model,
    tokens: planRaw.usage.total + calcRaw.usage.total,
    clarify: null,
  };
}
