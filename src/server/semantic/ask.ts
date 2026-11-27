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
import { accessPlanFor, loadScopeRows, buildAccessPlan, loadGrantsFor, tableAllowed } from "@/server/policy/access";
import { applyRowRules, type DefaultFilterSpec } from "@/server/policy/scope";
import { getDriver } from "@/server/connectors/pool";
import { qualify, withTimeout, type Dialect } from "@/server/connectors";
import { retrieveContext, type MatchReason, type RetrievedContext } from "./retrieve";
import { buildSystemPrompt, buildMessageList, buildWidePlanPrompt, turnRecordFromPayload, type TurnMessage } from "./prompt";
import { runWideEngine, renderWhereSafe, WIDE_ALIAS, type GraphEdge, type TableWorld, type WidePlan } from "./wide-plan";
import { parseCols } from "@/server/govern/relation-cols";
import { parseConditions } from "@/server/govern/relation-conditions";
import { loadDefaultFilters } from "@/server/govern/default-filter";

import { composeFinalSql } from "./stage2";
import { guardSql } from "./guard";
import { fixChineseIdentifiers } from "./sql-fixup";
import { buildSchemaIndex, qualifyTableRefs } from "./qualify-tables";
import { shouldRetryExecution } from "./sql-retry";
import { extractJson, resolveLlm, type LlmConfig } from "@/server/llm/client";
import { runTask, type TaskResult, type TaskSpec } from "@/server/llm/tasks";
import { createTrace, traceMessages, type Tracer } from "./trace";
import { normalizeClarify, withClarifyAnswer, normalizeJudgment, JUDGE_SYSTEM, type ClarifyRequest, type Judgment, type JudgeInput } from "./clarify";
import { getRecallSettings } from "@/server/settings";
import type { Trace, TraceOutput, TraceTable } from "@/app/(console)/ask/trace-types";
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
    /** 召回置信度：仅作提示 */
    confidence: "high" | "medium" | "low";
    notes: string[];
  };
  policy?: {
    filters: { column: string; operator: string; values: string[]; scopeName: string; sql?: string }[];
    masks: { column: string; action: string; scopeName: string }[];
    /** 执行前被强制补上的表级默认筛选 */
    defaultFilters?: { table: string; sql: string }[];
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
  /** 结构化澄清请求（status = "clarify" 时）：前端据此渲染可点选的卡片 */
  clarify?: ClarifyRequest;
  /**
   * 多结果集：当 IR 里的表互相不连通时，引擎会拆成多组分别查询。
   * 长度 > 1 时前端应按「多张表并列」展示，各结果集之间不做合并（设计文档 §9.1）。
   */
  parts?: {
    /** 参与该结果集的物理表（base 在前） */
    tables: string[];
    columns: { name: string; type: string }[];
    rows: Record<string, unknown>[];
    rowCount: number;
    /** 该结果集实际执行的 SQL */
    sql: string;
    /** 一行代表什么 */
    grain: string;
  }[];
  /** 执行轨迹（前端「轨迹」页展示） */
  trace?: Trace;
};

export async function ask(params: {
  user: SessionUser;
  question: string;
  conversationId?: string | null;
  datasourceId?: string | null;
  /** HITL：上一轮澄清卡片的作答，拼进本轮问题后继续 */
  clarifyAnswer?: { selected?: string[]; text?: string } | null;
  /**
   * 落进 messages 的用户原文（由 API 算好，含澄清作答的括号补充）。
   * 省略时由 ask 自己按 params.question + clarifyAnswer 拼。
   */
  storedQuestion?: string;
}): Promise<AskResult> {
  const rawQuestion = params.question.trim();
  if (!rawQuestion) throw new Error("问题不能为空");
  /**
   * 澄清作答如何进入本轮问题。
   *
   * - **自由文本补充**（如「只要华东」）：属于对问题本身的细化，拼进问题是对的
   * - **选项选择**（表名 / 口径）：不进问题文本。
   *   表名一旦出现在问题里，会命中「表名」词表项（权重 1.20）把该表分数虚抬高
   *   （实测 1.84 → 3.62），且会与真正的语义匹配混在一起。
   *   选择改由 `applyConfirmedTable` 以「确认加分 + 注释」的形式传给下游。
   */
  const answerText = params.clarifyAnswer?.text?.trim();
  const question = answerText ? withClarifyAnswer(rawQuestion, { selected: [], text: answerText }) : rawQuestion;
  /**
   * ---- 本轮用户提问何时落库
   *
   * 必须和「本轮回答」在同一次插入里按先后写入，否则刷新后时间线会错位：
   * 澄清轮在召回阶段就能返回（不调模型，通常 < 1 秒），如果由 API 先落用户消息、
   * 再跑 ask，助手消息反而更早拿到 seq，历史里就变成「澄清卡片 → 用户提问」。
   *
   * 所以正常流程到这里还没写用户消息：第一个落库的回答（成功 / 失败 / 拦截 / 直接回答 /
   * 澄清）把它一起写下去；澄清续问时原问题已在时间线上，写的是本次的作答，
   * 这样历史里能直接看出用户选了什么。
   */
  let userTextPending: string | null =
    params.storedQuestion?.trim() ||
    (params.clarifyAnswer ? withClarifyAnswer(rawQuestion, params.clarifyAnswer) : rawQuestion);
  /** 首次落库时取走待写的用户提问（取走后清空，保证同一轮只写一次） */
  const userTextFor = (_conversationId: string): string | undefined => {
    const t = userTextPending;
    userTextPending = null;
    return t ?? undefined;
  };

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
  const authSpan = trace.start("auth", "数据授权", {
    metrics: [
      { label: "用户", value: params.user.name },
      { label: "数据源", value: ds.name },
    ],
  });
  /**
   * 授权与历史**互不依赖**，并发发起，只在各自结果被用到时 await。
   *
   * 完整会话历史：不限制条数（模型上下文足够大），用户消息原样保留。
   * 助手轮带上 payload 里的查询产物（SQL / 表 / 口径 / 错误），
   * 否则模型只能看到解释文本，下一轮就"忘了"上轮到底写了什么 SQL。
   */
  const planPromise = accessPlanFor(params.user, dsId, { datasourceDefaultScopeId: ds.defaultScopeId });
  const historyPromise = conversationId ? loadTurnHistory(conversationId) : Promise.resolve([]);
  const plan = await planPromise;
  authSpan.end(
    plan.unrestricted ? "全量可见" : `授权模式：${plan.scope.scopes.length} 个数据范围生效`,
    {
      metrics: [
        { label: "授权范围", value: plan.unrestricted ? "不限（管理员）" : `${plan.allowPatterns.length} 条 allow / ${plan.denyPatterns.length} 条 deny` },
        { label: "数据范围", value: plan.scope.scopes.map((x) => x.name).join("、") || "无" },
      ],
    },
  );
  const history = await historyPromise;

  const llm = await resolveLlm();
  /**
   * 统一出口的上下文：所有出口共用的字段在这里一次性装配。
   * 出口只需要说明「结果是什么」，不必再重复 runId / conversationId / question 等。
   */
  const finishCtx = (extra?: { conversationTables?: RetrievedContext }) => ({
    runId,
    conversationId: conversationId!,
    userId: params.user.id,
    datasourceId: dsId!,
    question,
    startedAt,
    trace,
    takeUserText: () => userTextFor(conversationId!),
    ...extra,
  });

  if (!llm) {
    const msg =
      "尚未配置大模型。请在「系统设置 → 模型管理」中新增一个 OpenAI 兼容模型，或设置环境变量 ABI_LLM_BASE_URL / ABI_LLM_API_KEY / ABI_LLM_MODEL。";
    return finish({
      outcome: { status: "error", error: msg, payload: {}, run: {} },
      ctx: finishCtx(),
    });
  }

  // ---- 治理上下文检索：输入是「问题 + 授权范围 + 会话 pinned 表」，输出是「候选表 + 列 + 命中原因」
  const recallSpan = trace.start("recall", "召回治理上下文", {
    metrics: [
      { label: "问题", value: question },
      { label: "数据源", value: ds.name },
      { label: "已授权表", value: plan.unrestricted ? "全部可见（管理员）" : `${plan.allowPatterns.length} 条 allow / ${plan.denyPatterns.length} 条 deny` },
      { label: "数据范围", value: plan.scope.scopes.map((x) => x.name).join("、") || "无" },
      { label: "会话沿用", value: convCtx.tableIds?.length ? `上一轮命中的 ${convCtx.tableIds.length} 张表（+2.5 分）` : "无（首轮）" },
    ],
    sections: [
      {
        label: "检索规则",
        value: [
          "实体提取：问题 ↔ 治理词典双向匹配（列名 / 中文名 / 别名 / 关键词 / 标签 / 注释 / 表名），长词优先、已消费片段不重复计分",
          "列级打分：命中词权重 × 强度（整词 1.0，部分命中 0.45~0.9 按覆盖率衰减）；标签类合计封顶 0.6；样例值命中 +0.8",
          "表级打分：命中列取 Top-4 求和 + 表名命中 + 业务域命中 0.5 + 认证 0.5 + 会话沿用 2.5 + 热度（上限 0.6）",
          "筛选：按分数取 Top-6；指标所在表强制入选；零命中时给出最高分候选并置为低置信",
          "置信度：只看顶点表与第二名的分差（≥30% 高 / ≥12% 中 / 其余低），仅作提示",
        ].join("\n"),
        collapsed: true,
        tone: "muted",
      },
    ],
  });
  /**
   * 澄清续问：复用第一轮的召回结果，**跳过重新检索**。
   *
   * 用户点卡片时针对的是第一轮那批候选表；重新召回会因问题文本变化而漂移
   * （实测同一张表分数 1.84 → 3.62），甚至把用户选过的表挤出 TopN。
   * 这里直接把快照拿回来用，并给用户确认过的表打上标记。
   */
  const confirmedFromAnswer = (params.clarifyAnswer?.selected ?? []).filter(Boolean);
  /**
   * 恢复点优先级：
   *   1. checkpoint（独立列，成功轮不会覆盖它 —— 澄清后先问别的问题再回来作答仍有效）
   *   2. recallSnapshot（历史数据兼容，存在 conversations.context 里，容易被覆盖）
   */
  const checkpoint = params.clarifyAnswer ? readCheckpoint(conversation?.clarifyCheckpoint, dsId) : null;
  const snapshot = params.clarifyAnswer ? readRecallSnapshot(conversation?.context, dsId) : null;

  /**
   * 把本轮作答记进 checkpoint。
   *
   * checkpoint 里最后一条是「问了但还没答」（answer 为空串），在这里补上答案，
   * 下一轮判断节点就能看到「问过什么、用户怎么答的」，不会重复问同一件事。
   */
  const answerTextForCheckpoint = [params.clarifyAnswer?.selected?.join("、"), params.clarifyAnswer?.text]
    .filter((x) => x && String(x).trim())
    .join("；");
  if (checkpoint && answerTextForCheckpoint) {
    const pendingIdx = [...checkpoint.answered].map((a) => a.answer).lastIndexOf("");
    if (pendingIdx >= 0) checkpoint.answered[pendingIdx] = { ...checkpoint.answered[pendingIdx], answer: answerTextForCheckpoint };
    else checkpoint.answered.push({ question: "", answer: answerTextForCheckpoint });
  }

  /**
   * ---- 分流与召回**并发发起**
   *
   * 分类只需要「问题 + 历史」，召回是纯本地计算，两者没有先后依赖。
   * 过去分类排在召回之后，用户要多等一整次模型往返（0.5~2s）才看到结果。
   *
   * 代价：分类拿不到「本数据源有哪些表」这个提示。该提示只用于帮模型区分
   * 「你能查什么」和「查某一个数」，去掉后仍可依据问题文本判断；
   * 换来的是每次数据提问都省掉一次串行的模型延迟。
   *
   * 澄清续问（有 checkpoint）不走这条：那一轮直接用新的问题再判一次即可。
   */
  const intentSpan = trace.start("intent", "判断提问意图");
  const classifiedPromise = classifyQuestion({
    question,
    history,
    // 不再等召回：提示留空（见上）
    hint: { tables: [], metrics: [] },
    llm,
  });

  let ctx: RetrievedContext;
  if (checkpoint || snapshot) {
    const savedCtx = (checkpoint ?? snapshot)!.ctx;
    ctx = applyConfirmedTable(savedCtx, snapshot?.confirmedTable ?? confirmedFromAnswer[0]);
    recallSpan.end(
      `复用上一轮召回：${ctx.tables.length} 张表（跳过重新检索）`,
      {
        metrics: [
          { label: "来源", value: checkpoint ? "澄清 checkpoint" : "上一轮快照", tone: checkpoint ? "success" : "warn" },
          { label: "候选表", value: String(ctx.tables.length) },
          { label: "用户确认", value: snapshot?.confirmedTable ?? confirmedFromAnswer[0] ?? "—", tone: "success" },
        ],
      },
      "ok",
    );
  } else {
    // TopN 由「系统设置」配置，默认 6；非法值在 settings 层已 clamp
    const { maxTables } = await getRecallSettings();
    ctx = await retrieveContext({
      question,
      datasourceId: dsId,
      datasourceName: ds.name,
      dialect: ds.type,
      plan,
      maxTables,
      pinned: convCtx,
      /** 统计信息只给轨迹用，不影响召回结果 */
      stats: (s) => recallSpan.input({ metrics: s.metrics }),
    });
    recallSpan.end(...recallTraceOutput(ctx), ctx.confidence === "low" ? "warn" : "ok");
  }

  // ---- 分流：等并发发起的分类结果（与召回的耗时互相重叠）
  const classified = await classifiedPromise;
  intentSpan.tokens(classified.tokens);
  intentSpan.end(
    `${INTENT_LABEL[classified.intent]}${classified.reason ? `：${classified.reason}` : ""}`,
    {
      metrics: [
        { label: "判定方式", value: classified.by === "model" ? "模型分类" : "规则兜底", tone: classified.by === "model" ? "default" : "warn" },
        { label: "意图", value: classified.intent },
        ...(classified.reason ? [{ label: "理由", value: classified.reason }] : []),
      ],
    },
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
      userTextFor,
    });
  }

  if (ctx.tables.length === 0) {
    const msg = "当前账号没有可访问的表。请联系管理员在「权限中心 → 数据集授权」中为你的角色授予数据范围。";
    return finish({
      outcome: {
        status: "blocked",
        error: msg,
        payload: { context: summarizeContext(ctx), policy: { filters: [], masks: [] } },
        // 这张表还没有候选集上下文，run 里只记召回提示
        run: { contextUsedOverride: { notes: ctx.notes } },
      },
      ctx: finishCtx(),
    });
  }

  const dialect = ds.type as Dialect;

  const contextSummary = summarizeContext(ctx);

  /**
   * 用户有权访问的全部表（用于 SQL 闸门的白名单）。
   *
   * 与召回无关：只要 accessPlan 允许，模型或引擎引用它就是合法的。
   * 单独查一次目录，避免把「未召回」误报成「未授权」。
   */
  const visibleTables = await (async () => {
    const rows = await db
      .select({ id: objects.id, name: objects.name, schemaName: objects.schemaName })
      .from(objects)
      .where(and(eq(objects.datasourceId, dsId!), eq(objects.missing, 0)));
    return rows
      .filter((o) => tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name))
      .map((o) => ({ id: o.id, schema: o.schemaName, name: o.name }));
  })();

  /**
   * 表级默认筛选：在**召回之前**加载，prompt 与 SQL 改写共用同一份。
   *
   * `defaultFilters.list` 是本数据源所有配置了默认筛选的表：
   * prompt 只展示候选表里命中的那些，SQL 改写则覆盖最终 SQL 里出现的所有表。
   * 加载失败按「没有默认筛选」处理：不能因为一条治理配置读不出来就让整次问数失败，
   * 这一步的产物会写进轨迹，异常不会被悄悄吞掉。
   */
  const dfSpan = trace.start("policy", "表级默认筛选", { metrics: [{ label: "数据源", value: ds.name }] });
  const defaultFilters = await loadDefaultFilters(dsId!, dialect).catch(() => ({ byKey: new Map(), list: [] }));
  if (defaultFilters.list.length > 0) {
    dfSpan.end(
      `${defaultFilters.list.length} 张表配置了默认筛选：${defaultFilters.list.map((f) => f.name).join("、")}`,
      {
        metrics: [{ label: "配置表数", value: String(defaultFilters.list.length) }],
        tables: [
          {
            label: "本数据源的表级默认筛选",
            columns: ["表", "条件"],
            rows: defaultFilters.list.map((f) => [`${f.schema}.${f.name}`, f.sql]),
            note: "这些表在问数时会被强制带上条件：写进提示词 + 宽表下推 + 执行前 SQL 改写兜底",
          },
        ],
      },
    );
  } else {
    dfSpan.end("未配置", undefined, "skipped");
  }

  /**
   * ---- 判断节点：这些表和列能否回答用户的问题？
   *
   * 由**模型**判定（不再用规则预判）。只看「够不够」，不产出 IR、不做承诺 ——
   * 一旦让模型同时写 IR，它会倾向于说服自己信息已经够了。
   *
   * 输入里除了候选表/列，还带两样关键信息：
   *   - `unmatched`：问题里没匹配到任何字段的片段（代码算出，指出「可能缺什么」）
   *   - `answered`：本轮之前已答的澄清问答（否则每轮都会重复问同一个问题）
   *
   * 是否继续澄清**完全由模型决定**，不设轮次上限：
   * 模型说「不够」就再问一轮（用户也可以不答、直接换个问法），
   * 说「够了」就往下生成。轮次只用于轨迹展示，不参与控制。
   */
  // 已答问答来自 checkpoint（本轮作答已在上面补进去）；没有 checkpoint 时为空
  const answered = (checkpoint?.answered ?? []).filter((a) => a.answer);
  const clarifyRound = answered.length;
  {
    const judgeSpan = trace.start("clarify", "判断能否回答", {
      metrics: [
        { label: "候选表", value: String(ctx.tables.length) },
        { label: "未命中片段", value: ctx.unmatchedTokens.join("、") || "无" },
        { label: "已答澄清", value: clarifyRound ? `${clarifyRound} 轮` : "无" },
      ],
    });
    /**
     * 判断器是**辅助**环节：模型输出不可靠（空正文、非 JSON、超时）时不能拖垮整轮问数。
     * 失败一律当作「判定不了 → 放行继续生成」，由后续阶段自己的澄清/兜底负责。
     * 过去这里裸调用，空响应会直接抛穿 ask()，连 run/message 都不落库。
     */
    let judgment: { result: Judgment; tokens: number } | null = null;
    try {
      judgment = await judgeAnswerability({
        question,
        tables: ctx.tables,
        unmatched: ctx.unmatchedTokens,
        answered,
        round: clarifyRound + 1,
        llm,
      });
    } catch (e) {
      judgeSpan.end(`判断失败，按足够处理：${(e as Error).message}`, undefined, "warn");
      contextSummary.notes.push(`可回答性判断失败，已跳过澄清：${(e as Error).message}`);
    }
    if (judgment) judgeSpan.tokens(judgment.tokens);

    if (judgment && !judgment.result.sufficient && judgment.result.questions) {
      const req = judgment.result.questions;
      judgeSpan.end(`不够回答：${judgment.result.missing?.join("、") || req.question}`, {
        metrics: [
          { label: "判定", value: "sufficient = false", tone: "warn" as const },
          { label: "轮次", value: `第 ${clarifyRound + 1} 次追问` },
        ],
        sections: [
          { label: "缺失成分", value: judgment.result.missing?.join(" | ") || "（模型未说明）", tone: "warn" as const },
          { label: "澄清问题", value: req.question },
        ],
      }, "warn");

      // 存 checkpoint：下一轮作答时据此恢复（不重新召回）
      await saveCheckpoint(conversationId!, {
        question: rawQuestion,
        datasourceId: dsId!,
        ctx,
        answered: [...answered, { question: req.question, answer: "" }],
        savedAt: Date.now(),
      });

      return finish({
        outcome: {
          status: "clarify",
          payload: {
            title: "需要补充信息",
            explanation: req.question,
            clarify: req,
            context: contextSummary,
            policy: { filters: [], masks: [] },
            tokens: judgment.tokens,
          },
          run: { contextUsed: contextSummary, tokens: judgment.tokens },
        },
        ctx: finishCtx(),
      });
    }

    // 判断失败时 span 已在 catch 里以 warn 收尾，这里不再重复 end
    if (judgment) {
      judgeSpan.end(
        judgment.result.sufficient ? "足够回答，继续生成" : "判定不足但未给出澄清问题，继续生成",
        { metrics: [{ label: "判定", value: judgment.result.sufficient ? "sufficient = true" : "sufficient = false（无问题）" }],
          sections: judgment.result.missing?.length ? [{ label: "仍缺", value: judgment.result.missing.join(" | "), tone: "warn" as const }] : undefined },
        judgment.result.sufficient ? "ok" : "warn",
      );
    }
  }

  // ---- LLM 生成
  // ≥2 张候选表时：模型出 IR → 引擎确定性拉宽出宽表 → 宽表即最终结果（不再有阶段 B 计算）；
  // 任何环节失败都回退到单阶段（模型直接写 SQL）。
  /** 单阶段结果（宽表链路下为 null） */
  let raw: TaskResult<GenSpec> | null = null;
  let wide: Awaited<ReturnType<typeof planWide>> = null;
  if (ctx.tables.length >= 2) {
    wide = await planWide({
      ctx,
      question,
      history,
      llm,
      dialect,
      dsId,
      trace,
      defaultFilters: defaultFilters.byKey,
      notice: (m: string) => contextSummary.notes.push(m),
    }).catch((e: Error) => {
      contextSummary.notes.push(`宽表流程失败，已回退到单阶段：${e.message}`);
      return null;
    });
  }
  if (wide) trace.setTwoStage(true);

  const system = buildSystemPrompt(ctx, dialect, defaultFilters.byKey);

  if (!wide) {
    const llmSpan = trace.start("llm", "模型生成 SQL");
    try {
      raw = await runTask(SINGLE_STAGE_TASK(system), { question, history }, llm);
      llmSpan.tokens(raw.usage.total);
      llmSpan.end(
        `模型返回 ${raw.raw.length} 字符`,
        {
          metrics: [
            { label: "模型", value: raw.model ?? "-" },
            { label: "tokens", value: `${raw.usage.prompt} / ${raw.usage.completion}` },
          ],
          sections: [{ label: "模型原始输出", value: raw.raw, mono: true, collapsed: true }],
        },
      );
    } catch (e) {
      llmSpan.end((e as Error).message, undefined, "error");
      return finish({
        outcome: {
          status: "error",
          error: `模型调用失败：${(e as Error).message}`,
          payload: { context: contextSummary, policy: { filters: [], masks: [] } },
          run: { contextUsed: contextSummary },
        },
        ctx: finishCtx(),
      });
    }
  }

  let spec: GenSpec;
  try {
    // 宽表链路：planWide 返回的 spec.sql 已经是完整语句（宽表 CTE + 主体查询），
    // 这里不能再拼一次 composeFinalSql，否则会出现两个 WITH w AS。
    spec = wide
      ? normalizeSpec(wide.spec)
      : normalizeSpec(raw!.data);
  } catch (e) {
    const msg = `模型输出无法解析：${(e as Error).message}`;
    const bad = wide ? JSON.stringify(wide.spec).slice(0, 300) : (raw?.raw.slice(0, 300) ?? "");
    return finish({
      outcome: {
        status: "error",
        // 给用户看的是简短原因；run 里额外留一段原文，便于排查是哪段输出坏了
        error: msg,
        payload: { context: contextSummary, policy: { filters: [], masks: [] } },
        run: {
          contextUsed: contextSummary,
          tokens: raw?.usage.total ?? wide?.tokens ?? 0,
          errorDetail: `${msg}｜原文：${bad}`,
        },
      },
      ctx: finishCtx(),
    });
  }

  // 两阶段里模型在阶段 A 就要求澄清的情况（结构化对象原样透传）
  // 宽表链路里模型要求澄清（结构化的对象原样透传）
  const planClarify = wide?.clarify ?? null;

  // 模型名与 token 用量：两阶段是两次调用，token 相加
  const modelName = wide ? wide.model : raw?.model;
  let tokensUsed = (raw?.usage.total ?? 0) + (wide?.tokens ?? 0);
  if (spec.clarify || !spec.sql) {
    const req =
      planClarify ??
      normalizeClarify(
        spec.clarify,
        "问题中没有可以定位的表或指标，请补充业务口径（例如：按月份统计销售额）。",
        "sql",
      );
    return finish({
      outcome: {
        status: "clarify",
        payload: {
          title: "需要澄清",
          explanation: req.question,
          clarify: req,
          context: contextSummary,
          policy: { filters: [], masks: [] },
          model: modelName,
          tokens: tokensUsed,
        },
        run: { contextUsed: contextSummary, tokens: tokensUsed, errorDetail: req.question },
      },
      ctx: finishCtx(),
    });
  }

  /**
   * 执行失败重试。
   *
   * 结构：把「后处理（库名/中文标识符/闸门/权限）+ 执行」包进循环，
   * 失败且错误可修复时，只重跑**生成**部分（模型重写 / IR 重拉），再走一遍后处理。
   *
   * 为什么重跑整段而不是打补丁：SQL 被改过（补库名、加引号、注入行级过滤），
   * 在原 SQL 上做局部替换很容易改出新错；重新生成 + 重新校验，结果确定得多。
   */
  const MAX_ATTEMPTS = 2;
  /** 上一轮失败的错误信息，用于拼重试提示词 */
  let retryFeedback: string | null = null;
  let attempt = 1;

  /**
   * 重新生成 SQL。
   *
   * 两条路径统一为「模型直接写 SQL」：
   *   - 单阶段：本来就是模型写的，把数据库错误丢回去让它改
   *   - 宽表链路：**降级到单阶段**，让模型绕过引擎直接写 SQL
   *
   * 为什么宽表链路也降级而不是重跑 IR：
   *   宽表 SQL 是引擎按 IR 确定性生成的，模型只能控制「要哪些列」。
   *   如果失败原因是 SQL 写法（类型不匹配、方言函数、表达式），
   *   重跑 IR 只会生成一模一样的 SQL，再失败一次，白烧一轮。
   *   降级后模型拿得到完整候选表和错误原文，能绕过引擎的固有写法。
   *
   * 代价：SQL 不再由引擎保证 JOIN 正确性 —— 但闸门、库名补全、权限改写仍然全覆盖，
   * 安全性不受影响，只是关联逻辑回到「模型自己拼」。
   */
  async function regenerate(reason: string): Promise<{ sql: string; downgraded: boolean } | null> {
    const downgraded = Boolean(wide);
    const retrySpan = trace.start(
      "retry",
      downgraded ? `第 ${attempt - 1} 次失败，降级为单阶段重试` : `第 ${attempt - 1} 次失败，重试生成`,
      {
        metrics: [
          { label: "失败原因", value: reason.slice(0, 200), tone: "error" },
          ...(downgraded ? [{ label: "策略", value: "宽表 SQL 由引擎生成，写法问题重跑 IR 无用，改为模型直写", tone: "warn" as const }] : []),
        ],
      },
    );
    try {
      // 与首次生成用同一个任务定义，只多带一条失败反馈
      const retryRaw = await runTask(SINGLE_STAGE_TASK(system), { question, history, feedback: retryFeedback ?? reason }, llm!);
      retrySpan.tokens(retryRaw.usage.total);
      tokensUsed += retryRaw.usage.total;
      const next = normalizeSpec(retryRaw.data);
      if (!next.sql) {
        retrySpan.end("模型重写后仍未给出 SQL", undefined, "error");
        return null;
      }
      retrySpan.end(downgraded ? "已降级为由模型直写 SQL" : "模型已重写", {
        metrics: [{ label: "模型", value: retryRaw.model ?? "-" }],
        sections: [{ label: "新 SQL", value: next.sql, mono: true }],
      });

      // 降级后，后续轮次都按「模型写 SQL」处理：
      // 清掉 wide 标记，避免下一轮 regenerate 又走宽表判断；
      // title/chart 等元信息也改用模型给的。
      if (downgraded) {
        wide = null;
        trace.note("retry", "已降级到单阶段", "宽表链路执行失败，改由模型直接编写 SQL", "warn");
        spec = next;
      }
      return { sql: next.sql, downgraded };
    } catch (e) {
      retrySpan.end(`重试生成异常：${(e as Error).message}`, undefined, "error");
      return null;
    }
  }

  /**
   * 后处理：库名 → 中文标识符 → 闸门 → 权限。
   *
   * 抽成函数的原因：重试时要对**新生成的 SQL** 再走一遍完全相同的处理，
   * 保证「校验的就是最终执行的」这一约束在每一轮都成立。
   *
   * 返回 kind 区分三种结果：
   *   ok      通过，可以直接执行
   *   blocked 闸门拦截（SQL 不合规，不去打数据库）
   *   denied  权限拦截（引用了被禁止的列）
   */
  /** 重写结果 + 改写前的 SQL（展示「模型原样写的」用） */
  type Rewrite = ReturnType<typeof applyRowRules> & { beforeRewrite: string };
  async function postProcess(rawSql: string): Promise<
    | { ok: true; rewrites: Rewrite; warnings: string[] }
    | { ok: false; kind: "blocked" | "denied"; message: string; filters: Rewrite["filters"]; masks: Rewrite["masks"]; guardedSql: string }
  > {
    let sql = rawSql;

    // ---- 表名库限定
    const qualSpan = trace.start("qualify", "表名库限定");
    const index = buildSchemaIndex(ctx.tables.map((t) => ({ name: t.name, schema: t.schema })));
    const q = qualifyTableRefs(sql, dialect, index);
    if (q.added.length > 0) {
      sql = q.sql;
      qualSpan.end(`补全 ${q.added.length} 张表的库名`, {
        metrics: [{ label: "补全数", value: String(q.added.length) }],
        sections: [
          { label: "补全的表", value: q.added.map((a) => `${a.schema}.${a.table}`).join("、"), mono: true },
          { label: "SQL", value: q.sql, mono: true },
        ],
      });
    } else {
      qualSpan.end("无需补全", undefined, "skipped");
    }

    // ---- 标识符修复
    const fixSpan = trace.start("fixup", "标识符修复");
    const fixup = fixChineseIdentifiers(sql, dialect);
    if (fixup.fixed.length > 0) {
      sql = fixup.sql;
      fixSpan.end(`为 ${fixup.fixed.length} 个中文标识符加引号`, {
        metrics: [{ label: "修复数", value: String(fixup.fixed.length), tone: "warn" }],
        sections: [
          { label: "修复的标识符", value: fixup.fixed.join("、"), mono: true },
          { label: "修复后 SQL", value: fixup.sql, mono: true },
        ],
      });
    } else {
      fixSpan.end("无需修复", undefined, "skipped");
    }

    // ---- SQL 闸门
    /**
     * 闸门白名单 = **用户有权访问的全部表**，而不是召回出来的 TopN。
     *
     * 为什么不能只用召回表：
     *   宽表引擎在**全量关联图**上寻路，会把桥接表补进 SQL（如 sys_dict_info_time）。
     *   这些表授权是合法的，但相关度排不进 TopN、不在 ctx.tables 里，
     *   于是被闸门误判成「引用了未授权的表」。
     *
     * 授权的真正来源是 accessPlan（tableAllowed），闸门只负责确认「这张表用户本来就有权访问」，
     * 不应额外收紧到召回子集 —— 那会把「未召回」错报成「未授权」。
     */
    /**
     * 闸门的两条约束必须**口径一致**：白名单是「授权内全部可见表」，
     * 黑名单（未启用字段）也取同一集合的禁用列。
     *
     * 过去黑名单只取召回 TopN 的列 —— 于是「没被召回的表上的禁用列」照样能过闸门，
     * 管理员取消勾选某列后，只要那张表没进本轮召回，拦截就失效。
     */
    const allowedTables = visibleTables;
    const disabledColumns = await db
      .select({ name: columns.name })
      .from(columns)
      .where(and(inArray(columns.objectId, visibleTables.map((t) => t.id)), eq(columns.enabled, 0)));
    const guardSpan = trace.start("guard", "SQL 安全闸门");
    const guarded = guardSql(sql, dialect, { allowedTables, blockedColumns: Array.from(new Set(disabledColumns.map((c) => c.name))) }, 1000);
    if (!guarded.ok) {
      guardSpan.end(`拦截：${guarded.reason}`, {
        metrics: [{ label: "拦截原因", value: guarded.reason, tone: "error" }],
        sections: [{ label: "SQL", value: sql, mono: true }],
      }, "error");
      return { ok: false, kind: "blocked", message: `SQL 安全检查未通过：${guarded.reason}`, filters: [], masks: [], guardedSql: "" };
    }
    guardSpan.end(
      guarded.warnings.length ? `通过（${guarded.warnings.join("；")}）` : "通过",
      {
        metrics: [{ label: "允许的表", value: String(allowedTables.length) }, ...(guarded.warnings.length ? [{ label: "告警", value: guarded.warnings.join("；"), tone: "warn" as const }] : [])],
        sections: [
          { label: "允许的表", value: allowedTables.map((t) => t.name).join("、") || "无", mono: true },
          { label: "闸门放行的 SQL", value: guarded.sql, mono: true },
        ],
      },
      guarded.warnings.length ? "warn" : "ok",
    );

    // ---- 行级 / 列级 / 表级默认筛选
    /**
     * 表级默认筛选在这里**最后一道兜底**：不管模型是否按 prompt 写了条件、
     * 宽表链路是否已经把筛选下推到源表，只要 SQL 里引用了配置了默认筛选的表，
     * 就把条件补进该表所在的最内层查询块。prompt 是「让模型写对」，这里是「保证一定带上」。
     */
    const policySpan = trace.start("policy", "行级过滤 / 列级遮蔽 / 默认筛选");
    const rewritten = {
      ...applyRowRules(dialect, guarded.sql, plan.scope, dsId!, { defaultFilters: defaultFilters?.byKey }),
      beforeRewrite: guarded.sql,
    };
    policySpan.end(
      rewritten.filters.length || rewritten.masks.length || rewritten.enforced.length
        ? [
            rewritten.filters.length ? `${rewritten.filters.length} 条行级过滤` : "",
            rewritten.enforced.length ? `${rewritten.enforced.length} 个默认筛选` : "",
            rewritten.masks.length ? `${rewritten.masks.length} 个列级遮蔽` : "",
          ]
            .filter(Boolean)
            .join("，")
        : "未命中任何数据范围",
      {
        metrics: [
          { label: "行级过滤", value: String(rewritten.filters.length) },
          { label: "默认筛选", value: String(rewritten.enforced.length) },
          { label: "列级遮蔽", value: String(rewritten.masks.length) },
          ...(rewritten.blocked.length ? [{ label: "被拦截字段", value: rewritten.blocked.join("、"), tone: "error" as const }] : []),
        ],
        sections: [
          { label: "行级过滤", value: rewritten.filters.map((f) => `${f.column} ${f.operator} (${f.values.join(",")})`).join("；") || "无", mono: true },
          {
            label: "表级默认筛选（强制带上）",
            value: rewritten.enforced.map((f) => `${f.table}：${f.sql}`).join("；") || "无",
            mono: true,
          },
          { label: "列级遮蔽", value: rewritten.masks.map((m) => `${m.column}:${m.action}`).join("；") || "无", mono: true },
          { label: "改写后 SQL（实际执行）", value: rewritten.sql, mono: true },
        ],
      },
      rewritten.blocked.length ? "error" : "ok",
    );
    if (rewritten.blocked.length > 0) {
      return {
        ok: false,
        kind: "denied",
        message: `字段 ${rewritten.blocked.join("、")} 受数据范围保护，不允许查询`,
        filters: rewritten.filters,
        masks: rewritten.masks,
        guardedSql: guarded.sql,
      };
    }

    return { ok: true, rewrites: rewritten, warnings: guarded.warnings };
  }

  // ---- 执行（含失败重试）
  const src = await getDriver(dsId);
  /** 执行 + 重试：失败且可修复时重新生成 SQL，再走一遍后处理与执行 */
  let lastError: string | null = null;
  for (let round = 1; round <= MAX_ATTEMPTS; round++) {
    attempt = round;

    /**
     * 本轮要执行的 SQL 列表。
     *
     * 宽表链路可能产出多个结果集（IR 里的表互不连通），它们**各自独立执行**、
     * 各自并列返回（设计文档 §9.1：组合与呈现由代码决定，不做跨结果集合并）。
     * 单阶段 / 单结果集时就只有一条。
     */
    const sqlList: { sql: string; tables: string[]; grain: string; columns: WideResultPart["columns"] }[] =
      wide && (wide.parts?.length ?? 0) > 1
        ? wide.parts!.map((p) => ({ sql: p.sql, tables: p.tables, grain: p.grain, columns: p.columns }))
        : [{ sql: spec.sql ?? "", tables: wide?.joined ? [wide.base, ...wide.joined] : [], grain: "", columns: [] }];

    // ---- 后处理：库名 / 中文标识符 / 闸门 / 权限（逐条）
    const pipelines = [];
    for (const item of sqlList) {
      const pl = await postProcess(item?.sql ?? "");
      pipelines.push(pl);
      if (!pl.ok) break;
    }
    const failed = pipelines.find((x) => !x.ok);
    const pipeline = failed ?? pipelines[0];
    if (!pipeline.ok) {
      // 后处理被拦截（闸门 / 权限）：重试没有意义，错误性质与执行失败不同
      if (pipeline.kind === "blocked") {
        return finish({
          outcome: {
            status: "blocked",
            error: pipeline.message,
            payload: {
              sql: spec.sql,
              title: spec.title,
              explanation: spec.explanation,
              context: contextSummary,
              policy: { filters: [], masks: [] },
              model: modelName,
              tokens: tokensUsed,
            },
            run: { sql: spec.sql, contextUsed: contextSummary, tokens: tokensUsed },
          },
          ctx: finishCtx(),
        });
      }
      // 权限拦截（deny 列）
      return finish({
        outcome: {
          status: "blocked",
          error: pipeline.message,
          payload: {
            sql: spec.sql,
            context: contextSummary,
            policy: { filters: pipeline.filters, masks: pipeline.masks },
            model: modelName,
          },
          run: { sql: spec.sql, guardedSql: pipeline.guardedSql, contextUsed: contextSummary, tokens: tokensUsed },
        },
        ctx: finishCtx(),
      });
    }

    const okPipelines = pipelines as Extract<typeof pipelines[number], { ok: true }>[];
    const rewrites = okPipelines[0].rewrites;
    const guardWarnings = okPipelines.flatMap((x) => x.warnings);
    const multi = okPipelines.length > 1;

    const execSpan = trace.start(
      "execute",
      multi
        ? `执行查询（${okPipelines.length} 个结果集${round === 1 ? "" : `，第 ${round} 次`}）`
        : round === 1 ? "执行查询" : `执行查询（第 ${round} 次）`,
      { sections: okPipelines.map((x, i) => ({ label: multi ? `结果集 ${i + 1} 的 SQL` : "执行的 SQL", value: x.rewrites.sql, mono: true })) },
    );
    try {
      /** 逐个执行：多结果集互不依赖，任何一条失败都算本轮失败（避免半套结果） */
      const execs = [];
      for (const pl of okPipelines) {
        const r = await withTimeout(src.driver.execute(pl.rewrites.sql, { timeoutMs: 60_000, maxRows: 1000 }), 65_000, "查询超时");
        execs.push(r);
      }
      const result = execs[0];

      execSpan.end(
        multi
          ? `${execs.length} 个结果集：${execs.map((r) => `${r.rows.length} 行`).join(" / ")}`
          : `${result.rows.length} 行 × ${result.columns.length} 列`,
        {
          metrics: multi
            ? [
                { label: "结果集", value: String(execs.length) },
                { label: "总行数", value: String(execs.reduce((n, r) => n + r.rows.length, 0)) },
                { label: "耗时", value: `${execs.reduce((n, r) => n + r.durationMs, 0)} ms` },
              ]
            : [
                { label: "行数", value: String(result.rows.length) },
                { label: "列数", value: String(result.columns.length) },
                { label: "耗时", value: `${result.durationMs} ms` },
              ],
          tables: [{ label: "结果列", columns: ["列名", "类型"], rows: result.columns.map((c) => [c.name, c.type]) }],
          sections: okPipelines.map((x, i) => ({ label: multi ? `结果集 ${i + 1} 的 SQL` : "执行的 SQL", value: x.rewrites.sql, mono: true })),
        },
      );

      const rows = result.rows;
      const durationMs = Date.now() - startedAt;
      const warnings = [...guardWarnings];
      if (rows.length >= 1000) warnings.push("结果超过 1000 行，已截断");

      /**
       * 多结果集：按设计文档 §9.1 以多张表并列返回，代码决定组合，不做合并计算。
       * 每个结果集带自己的列、行、粒度与来源表。
       */
      const parts: AskResult["parts"] = multi
        ? execs.map((r, i) => ({
            tables: sqlList[i].tables,
            columns: r.columns,
            rows: r.rows,
            rowCount: r.rows.length,
            sql: okPipelines[i].rewrites.sql,
            grain: sqlList[i].grain,
          }))
        : undefined;

      /**
       * 展示用的「实际执行 SQL」= 改写前（闸门补过 LIMIT）的 SQL。
       * 行级过滤/遮蔽/默认筛选已经分别通过 policy 展示，不再混进这一行；
       * 历史轮次据此判断「有没有被改写」，避免每次都重复贴一遍长 SQL。
       */
      const executedForDisplay = rewrites.beforeRewrite;
      return finish({
        outcome: {
          status: "success",
          payload: {
            sql: spec.sql,
            guardedSql: executedForDisplay,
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
            policy: {
              filters: rewrites.filters,
              masks: rewrites.masks,
              defaultFilters: rewrites.enforced.map((f) => ({ table: f.table ?? "", sql: f.sql ?? "" })),
            },
            warnings,
            model: modelName,
            tokens: tokensUsed,
            ...(parts ? { parts, explanation: spec.explanation } : {}),
          },
          run: {
            sql: spec.sql,
            guardedSql: executedForDisplay,
            rowCount: rows.length,
            tokens: tokensUsed,
            contextUsed: contextSummary,
            // 在执行返回时定格，不含组装 payload 的耗时
            durationMs,
          },
          bump: true,
        },
        // 成功轮：把本轮候选表写回会话（pinned）并加热度
        ctx: finishCtx({ conversationTables: ctx }),
      });
    } catch (e) {
      lastError = (e as Error).message;
      execSpan.end(`执行失败：${lastError.slice(0, 160)}`, {
        sections: [
          { label: "错误", value: lastError, tone: "error" },
          { label: "SQL", value: rewrites.sql, mono: true },
        ],
      }, "error");

      // ---- 判定是否重试
      const verdict = shouldRetryExecution(lastError, round, MAX_ATTEMPTS);
      if (!verdict.retry) {
        trace.note("retry", "不再重试", `${verdict.reason}：${lastError.slice(0, 120)}`, "warn");
        break;
      }
      trace.note("retry", `将重试（第 ${round + 1} 次）`, verdict.reason, "warn");

      retryFeedback = verdict.hint ?? null;
      const regen = await regenerate(lastError);
      if (!regen || !regen.sql) {
        trace.note("retry", "放弃重试", "重新生成未产出可用 SQL", "error");
        break;
      }
      // 降级场景下 regenerate 已整体替换 spec（含 title/chart），这里只补 sql；
      // 非降级场景也要覆盖 sql，因为模型可能同时改了图表配置。
      spec.clarify = null;
      if (!regen.downgraded) {
        spec.sql = regen.sql;
      }
    }
  }

  // ---- 所有尝试都失败
  const msg = `执行失败：${lastError ?? "未知错误"}${attempt > 1 ? `（已尝试 ${attempt} 次）` : ""}`;
  return finish({
    outcome: {
      status: "error",
      error: msg,
      payload: {
        sql: spec.sql,
        title: spec.title,
        explanation: spec.explanation,
        context: contextSummary,
        policy: { filters: [], masks: [] },
        model: modelName,
        tokens: tokensUsed,
      },
      run: { sql: spec.sql, contextUsed: contextSummary, tokens: tokensUsed },
    },
    ctx: finishCtx(),
  });
}

/** 一个结果集：一条可独立执行的完整 SQL + 列信息 + 粒度说明 */
type WideResultPart = {
  sql: string;
  /** 参与该结果集的物理表（base 在前） */
  tables: string[];
  columns: { alias: string; table: string; column: string }[];
  /** 一行代表什么 */
  grain: string;
};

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

/**
 * 单阶段任务：模型直接写 SQL（宽表链路不可用时走这条）。
 *
 * system prompt 由调用方按候选表构造后传入（`buildSystemPrompt` 依赖召回上下文与方言，
 * 属于编排层职责，不搬进任务层）。
 *
 * `feedback`：执行失败后重写时，把库报错原文追加成一条 user 消息，让模型据此纠正。
 */
function SINGLE_STAGE_TASK(system: string): TaskSpec<{ question: string; history: TurnMessage[]; feedback?: string }, GenSpec> {
  return {
    name: "generate-sql",
    system: () => system,
    messages: ({ question, history, feedback }) => [
      ...buildMessageList(question, history),
      ...(feedback ? [{ role: "user" as const, content: feedback }] : []),
    ],
    options: { json: true, timeoutMs: 120_000 },
  };
}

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

/* ------------------------------------------------------------------ 统一出口 */

/**
 * 一次问数的终态。
 *
 * 过去每个出口都手写「组装 payload → persistRun → persistAssistant → return」，
 * 17 处抄下来，口径已经不一致（有的带 trace 有不带、有的补 contextUsed 有的不补）。
 * 现在出口只**声明结果**，落库细节统一由 `finish()` 负责。
 */
export type Outcome =
  | { status: "success"; payload: Omit<AskResult, "status" | "conversationId" | "question">; run: RunExtras & { rowCount: number }; bump: true }
  | { status: "clarify"; payload: Omit<AskResult, "status" | "conversationId" | "question">; run: RunExtras }
  | { status: "reply"; payload: Omit<AskResult, "status" | "conversationId" | "question">; run: RunExtras }
  | { status: "blocked"; error: string; payload: Omit<AskResult, "status" | "conversationId" | "question" | "error">; run: RunExtras }
  | { status: "error"; error: string; payload: Omit<AskResult, "status" | "conversationId" | "question" | "error">; run: RunExtras };

/** run 记录里除了通用字段（会由 finish 补）之外的部分 */
type RunExtras = {
  sql?: string;
  guardedSql?: string;
  tokens?: number;
  contextUsed?: unknown;
  /** 覆盖默认的 contextUsed（少数出口需要自定义，如 notes-only） */
  contextUsedOverride?: unknown;
  /** 落 run 时使用的错误文本（比展示给用户的更详细，如附上模型原文） */
  errorDetail?: string;
  /**
   * 覆盖轮次耗时。
   *
   * 成功出口需要在**执行返回**的那一刻定格耗时（不含后续组装 payload 的时间）；
   * 其余出口用 finish 里的 Date.now() 即可。
   */
  durationMs?: number;
};

/**
 * 统一出口：落库 run + message，返回 AskResult。
 *
 * 这里集中了三件以前散落各处的口径：
 *   1. 用户提问与助手消息**同一次插入**（seq 相邻，避免时间线倒序）
 *   2. `status=reply` 不进成功率分子，但仍落 query_runs（审计可查）
 *   3. trace 保留策略统一：**所有终态都保留 trace**，便于回放排查
 *      （此前 blocked/error 被 persistFailure 剥掉，恰恰是最需要排查的轮次没有轨迹）
 */
async function finish(args: {
  outcome: Outcome;
  ctx: {
    runId: string;
    conversationId: string;
    userId: string;
    datasourceId: string;
    question: string;
    startedAt: number;
    trace: Tracer;
    /** 取走待写的用户提问（同一轮只写一次） */
    takeUserText: () => string | undefined;
    /** 成功轮要写回会话的候选表（pinned + 热度），其他终态不需要 */
    conversationTables?: RetrievedContext;
  },
}): Promise<AskResult> {
  const { outcome, ctx } = args;
  const { runId, conversationId, userId, datasourceId, question, startedAt, trace } = ctx;

  // 所有终态的 trace 都在这里取一次快照，保证 payload 与返回一致
  const traceSnapshot = trace.finish();

  const payload = {
    ...outcome.payload,
    status: outcome.status,
    conversationId,
    question,
    ...(outcome.status === "blocked" || outcome.status === "error" ? { error: outcome.error } : {}),
    trace: traceSnapshot,
  } as AskResult;

  // ---- 落 run
  await persistRun({
    runId,
    conversationId,
    userId,
    datasourceId,
    question,
    status: outcome.status,
    sql: outcome.run.sql,
    guardedSql: outcome.run.guardedSql,
    rowCount: outcome.status === "success" ? outcome.run.rowCount : undefined,
    durationMs: outcome.run.durationMs ?? Date.now() - startedAt,
    tokens: outcome.run.tokens,
    startedAt,
    contextUsed: "contextUsedOverride" in outcome.run && outcome.run.contextUsedOverride !== undefined
      ? outcome.run.contextUsedOverride
      : outcome.run.contextUsed ?? payload.context ?? {},
    error:
      outcome.status === "blocked" || outcome.status === "error"
        ? outcome.run.errorDetail ?? outcome.error
        : undefined,
  });

  // ---- 落 message（带本轮用户提问）
  const { messageId } = await persistAssistant(conversationId, payload, ctx.takeUserText());

  // ---- 成功轮才推进会话上下文与表热度（注意：不碰 clarifyCheckpoint）
  if (outcome.status === "success" && outcome.bump && ctx.conversationTables) {
    await bumpConversation(conversationId, datasourceId, ctx.conversationTables);
    await bumpPopularity(ctx.conversationTables);
    // 澄清流程已经走完，恢复点用完即弃
    await clearCheckpoint(conversationId);
  }

  return { ...payload, messageId, runId };
}

function summarizeContext(ctx: RetrievedContext): NonNullable<AskResult["context"]> {
  return {
    datasourceId: ctx.datasourceId,
    datasourceName: ctx.datasourceName,
    tables: ctx.tables.map((t) => ({ id: t.id, name: t.name, displayName: t.displayName, certified: t.certified })),
    confidence: ctx.confidence,
    notes: ctx.notes,
  };
}

/** 一句话概括 system prompt 的结构（章节标题），展开后看全文 */
function promptDigest(system: string): string {
  const heads = Array.from(system.matchAll(/^#{2,3}\s+(.+)$/gm)).map((m) => m[1].trim());
  return heads.length ? `${system.length} 字符 · ${heads.length} 个章节：${heads.join(" / ")}` : `${system.length} 字符`;
}

/** IR 生成（含失败重试）的尝试记录 */
function attemptsTable(rows: (string | number)[][]): TraceOutput["tables"] {
  if (rows.length === 0) return undefined;
  return [
    {
      label: "IR 生成尝试",
      columns: ["次", "结果码", "说明", "tokens"],
      rows,
      tones: Object.fromEntries(rows.map((r, i) => [`${i}:1`, r[1] === "ok" ? "success" : "error" as const])),
    },
  ];
}

/** 命中原因 → 一句人能读的短语（与列级/表级 matchedBy 的 kind 一一对应） */
const MATCH_LABEL: Record<MatchReason["kind"], string> = {
  name: "列名",
  displayName: "中文名",
  alias: "别名",
  keyword: "关键词",
  sample: "样例值",
  comment: "注释",
  confirmed: "用户确认",
  tag: "标签",
  tableName: "表名",
};

function whyMatched(reasons: MatchReason[], max = 4): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of reasons) {
    const text = `${MATCH_LABEL[r.kind] ?? r.kind}「${r.text}」`;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= max) break;
  }
  return out.join(" + ");
}

/**
 * 检索阶段的输出：候选表排行表 + 表内命中列 + 被排除/被遮蔽的列。
 *
 * 治理人员最关心的是「为什么是这几张表」以及「哪张表差一点没被召回」，
 * 所以这里把全部候选（而不只是入选的）按分数排序后都列出来。
 */
function recallTraceOutput(ctx: RetrievedContext): [string, TraceOutput] {
  const cands = [...(ctx.candidates ?? [])];
  const maxScore = Math.max(0, ...cands.map((c) => c.score));
  const selected = new Set(ctx.tables.map((t) => t.name));

  /** 分数构成：把加分项写成 `列命中 4.20 + 沿用 2.50`，一眼看出高分是谁贡献的 */
  const partsText = (c: (typeof cands)[number]): string => {
    const p = c.parts;
    const items: [string, number][] = [
      ["列命中", p.columnHits],
      ["表名", p.tableName],
      ["业务域", p.domain],
      ["认证", p.certified],
      ["会话沿用", p.pinned],
      ["热度", p.popularity],
    ];
    const shown = items.filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v.toFixed(2)}`);
    return shown.length ? shown.join(" + ") : "无加分";
  };

  const rank: TraceTable = {
    label: "表级打分（全部候选，按分数降序）",
    columns: ["#", "表", "分数", "状态", "命中列", "分数构成", "为什么命中"],
    rows: cands.map((c, i) => [
      i + 1,
      c.displayName && c.displayName !== c.name ? `${c.name}（${c.displayName}）` : c.name,
      c.score.toFixed(2),
      selected.has(c.name) ? "入选" : "落选",
      `${c.hitColumns}/${c.totalColumns}`,
      partsText(c),
      whyMatched(c.matchedBy) || "—",
    ]),
    // 只有真正被选中的行才高亮（指标表强制入选时排名可能在 TopN 之外）
    highlight: cands.flatMap((c, i) => (selected.has(c.name) ? [i] : [])),
    tones: Object.fromEntries(
      cands.flatMap((c, i) => [
        [`${i}:2`, c.score >= maxScore * 0.999 && c.score > 0 ? "success" : c.score > 0 ? "default" : "muted"],
        [`${i}:3`, selected.has(c.name) ? "success" : "muted"],
      ]),
    ),
    note:
      cands.length > ctx.tables.length
        ? `共 ${cands.length} 张候选，取前 ${ctx.tables.length} 张入选（指标所在表强制入选、会话沿用的表 +2.5 分）`
        : `共 ${cands.length} 张候选，全部入选`,
  };

  const tables: TraceTable[] = [rank];
  for (const t of ctx.tables) {
    const hits = t.columns.filter((c) => c.score > 0);
    const masked = t.maskedColumns ?? [];
    const denied = t.deniedColumns ?? [];
    tables.push({
      label: `${t.name} · 命中列（${hits.length}/${t.columns.length}）`,
      columns: ["列", "分数", "命中原因", "类型"],
      rows: (hits.length ? hits : t.columns.slice(0, 8)).map((c) => [
        c.displayName && c.displayName !== c.name ? `${c.name}（${c.displayName}）` : c.name,
        c.score > 0 ? c.score.toFixed(2) : "—",
        whyMatched(c.matchedBy) || "未命中（按语义类型排在前列）",
        c.semanticType || c.dataType,
      ]),
      note: [
        hits.length ? `${hits.length} 列命中；其余 ${t.columns.length - hits.length} 列作为未命中列一并交给下游（拉宽需要时间和关联键）` : "无命中列",
        masked.length ? `列级遮蔽：${masked.join("、")}` : "",
        denied.length ? `列级禁用（未输出）：${denied.join("、")}` : "",
      ]
        .filter(Boolean)
        .join("；"),
    });
  }

  const sections: NonNullable<TraceOutput["sections"]> = [];
  if (ctx.notes.length) sections.push({ label: "提示", value: ctx.notes.join("\n"), tone: "warn" });

  const summary = `召回 ${ctx.tables.length} 张表（${ctx.tables.map((t) => t.name).join("、") || "无"}），置信度 ${ctx.confidence}`;
  return [
    summary,
    {
      summary,
      metrics: [
        { label: "入选表", value: String(ctx.tables.length) },
        { label: "候选表", value: String(cands.length), tone: "muted" },
        { label: "置信度", value: ctx.confidence, tone: ctx.confidence === "low" ? "warn" : ctx.confidence === "high" ? "success" : "default" },
      ],
      tables,
      sections: sections.length ? sections : undefined,
    },
  ];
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
  /** 首次落库时取走本轮用户提问（与助手回答同一次写入） */
  userTextFor: (conversationId: string) => string | undefined;
}): Promise<AskResult> {
  const { kind, question, history, dsId, plan, llm, trace, runId, conversationId, userId, startedAt, userTextFor } = args;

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
        {
          metrics: [
            { label: "可见表", value: `${facts.visibleTables}/${facts.totalTables}` },
            { label: "指标", value: String(facts.metrics.length) },
            { label: "数据范围", value: facts.unrestricted ? "不限" : facts.scopes.join("、") || "无" },
          ],
          sections: [
            { label: "可见表", value: facts.tables.map((t) => t.name).join("、") || "无", mono: true },
            { label: "指标", value: facts.metrics.map((m) => m.name).join("、") || "无" },
          ],
        },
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

  return finish({
    outcome: {
      status: "reply",
      payload: {
        intent: kind,
        reply: text,
        title: kind === "chitchat" ? "对话" : "平台说明",
        model,
        tokens,
        durationMs: Date.now() - startedAt,
      },
      // 直接回答不检索数据，contextUsed 里留一句话说明为何没有候选表
      run: { tokens, contextUsedOverride: { intent: kind, skipped: "直接回答，未检索数据" } },
    },
    ctx: {
      runId,
      conversationId,
      userId,
      datasourceId: dsId,
      question,
      startedAt,
      trace,
      takeUserText: () => userTextFor(conversationId),
    },
  });
}

/**
 * 取会话内下一个写入序号。
 *
 * 为什么需要：createdAt 只有秒级精度，一次问数里 user 与 assistant 常在同一秒落库，
 * 单靠 createdAt 排序不稳定，刷新后时间线会错乱。seq 保证写入顺序可复现。
 */
/** 老库尚未跑迁移时补建 seq 列（幂等），避免写入直接报 no such column */
let seqColumnEnsured = false;
async function ensureSeqColumn(): Promise<void> {
  if (seqColumnEnsured) return;
  try {
    const { client } = await import("@/server/db");
    await client.execute("ALTER TABLE messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0");
  } catch {
    // 列已存在或表不存在都会抛错：忽略，由后续写入暴露真正的问题
  }
  seqColumnEnsured = true;
}

async function nextSeq(conversationId: string): Promise<number> {
  await ensureSeqColumn();
  const [row] = await db
    .select({ maxSeq: sql<number>`coalesce(max(${messages.seq}), 0)` })
    .from(messages)
    .where(eq(messages.conversationId, conversationId));
  return (row?.maxSeq ?? 0) + 1;
}

/**
 * 写入一条助手消息，**可以顺带补写本轮的用户提问**。
 *
 * 为什么要这里写用户消息：时间线由 seq 决定，而 seq 是「写的时候」取的。
 * 过去 API 先把用户消息落库、再跑 ask —— 澄清轮只要在 1 秒内返回（召回命中直接问，
 * 不调模型），助手消息反而更早落库，于是历史顺序变成「澄清卡片 → 用户提问」，
 * 刷新页面后卡片会跑到问题上面。同一轮的提问与回答必须在**同一次插入**里按先后落库。
 */
async function persistAssistant(
  conversationId: string,
  payload: Partial<AskResult>,
  /** 本轮用户提问：非空时与助手消息一起写入，保证提问在前 */
  userText?: string,
): Promise<{ messageId: string; userMessageId?: string }> {
  const messageId = newId("msg");
  const userMessageId = userText?.trim() ? newId("msg") : undefined;
  const createdAt = nowSeconds();
  const base = await nextSeq(conversationId);
  await db.insert(messages).values([
    ...(userMessageId ? [{ id: userMessageId, conversationId, role: "user", content: userText!.trim(), payload: "{}", createdAt, seq: base }] : []),
    {
      id: messageId,
      conversationId,
      role: "assistant",
      content: payload.explanation || payload.error || payload.title || "",
      payload: toJson(payload),
      createdAt,
      seq: base + (userMessageId ? 1 : 0),
    },
  ]);
  return { messageId, userMessageId };
}

export async function persistUserMessage(conversationId: string, content: string): Promise<string> {
  const id = newId("msg");
  await db.insert(messages).values({
    id,
    conversationId,
    role: "user",
    content,
    payload: "{}",
    createdAt: nowSeconds(),
    seq: await nextSeq(conversationId),
  });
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
    .orderBy(asc(messages.seq), asc(messages.createdAt));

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
  /** 本轮开始时间：落库时间由它推出来，避免把「写完消息之后再写 run」的耗时算进轮次 */
  startedAt?: number;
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
    createdAt: r.startedAt != null ? Math.floor(r.startedAt / 1000) : nowSeconds(),
  });
}

/**
 * 澄清期间的召回快照。
 *
 * 澄清是**召回之后**的决策：用户看到的候选集就是第一轮的结果。
 * 如果第二轮重新召回，候选集会因为问题文本变化而漂移（实测同一张表分数从 1.84 → 3.62），
 * 用户明确选过的表甚至可能被挤出 TopN。
 *
 * 所以第一轮把完整 RetrievedContext 存进会话，第二轮原样复用，跳过召回。
 */
type RecallSnapshot = {
  /** 第一轮的问题原文（还原「用户最初问的是什么」） */
  question: string;
  /** 快照所属数据源，换了数据源就不能复用 */
  datasourceId: string;
  ctx: RetrievedContext;
  /** 用户确认的表名（在候选集里会被标注为「已确认」） */
  confirmedTable?: string;
  savedAt: number;
};

/**
 * 澄清 checkpoints —— 澄清循环的恢复点。
 *
 * 与 RecallSnapshot 的区别（这也是设计文档 §5 要修的问题）：
 *   - RecallSnapshot 存在 `conversations.context.recallSnapshot`，而 `bumpConversation`
 *     在成功轮结束时把 `context` **整体覆盖**成 `{ tableIds }`，快照随即丢失。
 *   - checkpoint 存在**独立的列**（`clarify_checkpoint`），成功轮不写它，
 *     所以澄清后先问了别的问题、再回来作答，恢复点依然有效。
 *
 * 内容包含「已问过的问题 + 用户的回答」，否则第二轮会重复问同一件事。
 */
type ClarifyCheckpoint = {
  /** 最初的问题（用户作答是围绕它展开的） */
  question: string;
  datasourceId: string;
  /** 第一轮的召回结果：作答后直接复用，不再重新召回（避免候选集漂移） */
  ctx: RetrievedContext;
  /** 已问过的澄清问答：answer 为空串表示「问了但还没答」 */
  answered: { question: string; answer: string }[];
  savedAt: number;
};

/** checkpoint 有效期：超过则视为上一轮陈述已过时 */
const CHECKPOINT_TTL_MS = 30 * 60_000;

/** 判断节点的一次调用：结果 + token */
async function judgeAnswerability(args: {
  question: string;
  tables: RetrievedContext["tables"];
  unmatched: string[];
  answered: { question: string; answer: string }[];
  /** 第几次追问（仅用于 prompt 里的措辞，不参与控制） */
  round: number;
  llm: LlmConfig;
}): Promise<{ result: Judgment; tokens: number }> {
  const input: JudgeInput = {
    question: args.question,
    // 只给「有意义的列」：每表最多 24 列，命中列在前 —— 防御宽表把 prompt 撑爆
    tables: args.tables.map((t) => ({
      name: t.name,
      displayName: t.displayName,
      comment: t.comment,
      certified: t.certified,
      score: t.score,
      columns: [...t.columns]
        .sort((a, b) => b.score - a.score)
        .slice(0, 24)
        .map((c) => ({ name: c.name, displayName: c.displayName, hit: c.score > 0 })),
    })),
    unmatched: args.unmatched,
    answered: args.answered.filter((a) => a.answer),
    round: args.round,
  };
  const r = await runTask(JUDGE_TASK, input, args.llm);
  return { result: normalizeJudgment(r.data, "问题中的部分信息无法对应到已有的表，请补充说明。"), tokens: r.usage.total };
}

/** 判断任务：把输入渲染成 prompt（候选表/列 + 未命中片段 + 已答问答） */
const JUDGE_TASK: TaskSpec<JudgeInput, unknown> = {
  name: "judge-answerability",
  /**
   * 不设轮次上限，但要在 prompt 里提醒模型「什么时候该停」——
   * 否则它可能为越来越细的细节（排序、小数位、含不含税）无限追问。
   * 这不是硬约束，只是判断依据；最终仍由模型自己决定。
   */
  system: (i) => {
    const roundHint =
      i.round <= 1
        ? ""
        : `\n\n（这是第 ${i.round} 次判断）如果此前已经问过几轮，请确认新的缺口是否**真的会改变答案**：\n` +
          `只有当缺失的信息会让结果完全不同（选错表、口径相反、时间范围不同）时才继续追问；\n` +
          `像排序方式、小数精度、是否包含某类明细这类**细节不影响主要结论**，请直接判定 sufficient = true 继续生成。`;
    return `${JUDGE_SYSTEM}${roundHint}`;
  },
  messages: (i) => {
    const tableLines = i.tables
      .map((t) => {
        const cols = t.columns.map((c) => `${c.name}${c.displayName && c.displayName !== c.name ? `(${c.displayName})` : ""}${c.hit ? "★" : ""}`).join("、");
        return `- ${t.name}${t.displayName && t.displayName !== t.name ? `（${t.displayName}）` : ""} 相关度 ${t.score.toFixed(1)}${t.certified ? " ·已认证" : ""}${t.comment ? ` — ${t.comment}` : ""}\n  列：${cols || "（无）"}`;
      })
      .join("\n");
    const parts = [
      `用户的问题：${i.question}`,
      ``,
      `候选表（★ 表示该列与问题直接相关）：`,
      tableLines || "（无）",
    ];
    if (i.unmatched.length) {
      parts.push(``, `问题里**没有匹配到任何字段**的片段（重点核对这些是否缺字段）：`, i.unmatched.map((u) => `- ${u}`).join("\n"));
    }
    if (i.answered.length) {
      parts.push(``, `此前已经问过、用户已作答的内容（不要再问同样的）：`, i.answered.map((a) => `- 问：${a.question}\n  答：${a.answer}`).join("\n"));
    }
    return [{ role: "user", content: parts.join("\n") }];
  },
  // 不限制 maxTokens：推理型模型会先花大量 token 内部推理再输出，
  // 写死小上限（曾为 600）会在推理阶段就把预算耗尽，导致 content 为空、JSON 解析失败。
  // 上限统一由「系统设置 → 模型管理」的 maxTokens 决定。
  options: { json: true, timeoutMs: 30_000 },
};

/**
 * 写入 checkpoint：存到 `conversations` 的独立列，**不与会话上下文共用字段**。
 * 成功后立即清空（下一轮不再需要）。
 */
async function saveCheckpoint(conversationId: string, cp: ClarifyCheckpoint) {
  await db
    .update(conversations)
    .set({ clarifyCheckpoint: toJson(cp), updatedAt: nowSeconds() })
    .where(eq(conversations.id, conversationId));
}

/** 读取 checkpoint（不存在 / 数据源不符 / 过期 → null） */
function readCheckpoint(raw: string | null | undefined, datasourceId: string): ClarifyCheckpoint | null {
  const cp = parseJson<ClarifyCheckpoint | null>(raw, null);
  if (!cp || !cp.ctx || !Array.isArray(cp.ctx.tables)) return null;
  if (cp.datasourceId !== datasourceId) return null;
  if (Date.now() - (cp.savedAt ?? 0) > CHECKPOINT_TTL_MS) return null;
  return cp;
}

/** 清空 checkpoint */
async function clearCheckpoint(conversationId: string) {
  await db.update(conversations).set({ clarifyCheckpoint: "" }).where(eq(conversations.id, conversationId));
}

/**
 * 澄清时保存召回快照，供第二轮直接复用（跳过重新检索）。
 *
 * 保留会话原有的 tableIds（pinned 用），只把 recallSnapshot 塞进去。
 */
async function saveRecallSnapshot(conversationId: string, snap: RecallSnapshot) {
  const [row] = await db.select({ context: conversations.context }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  const prev = parseJson<Record<string, unknown>>(row?.context, {});
  await db
    .update(conversations)
    .set({ context: toJson({ ...prev, recallSnapshot: snap }), updatedAt: nowSeconds() })
    .where(eq(conversations.id, conversationId));
}

/** 用户确认过的表额外加分：足够让它排到第一，又不至于压过任何绝对性判断 */
export const CONFIRMED_TABLE_BONUS = 5;

/**
 * 把「用户确认的表」写进召回结果。
 *
 * 两件事：
 *   1. **加分**：确保它在候选表里排第一（后续 IR 生成会优先以它作 base）
 *   2. **加注释**：在表上标注来源，`buildSystemPrompt` 会把注释渲染给模型，
 *      让模型知道「这张表是用户明确选过的」，而不是它自己猜的
 *
 * 注意：只标注，不改变用户原问题 —— 不把表名拼回问题文本，
 * 避免表名整词命中（权重 1.20）污染分数。
 */
function applyConfirmedTable(ctx: RetrievedContext, tableName?: string | null): RetrievedContext {
  if (!tableName) return ctx;
  const key = tableName.toLowerCase();
  const tables = ctx.tables.map((t) => {
    if (t.name.toLowerCase() !== key) return t;
    return {
      ...t,
      score: t.score + CONFIRMED_TABLE_BONUS,
      /** 供 prompt 渲染的标记 */
      confirmed: true,
      matchedBy: [
        ...t.matchedBy,
        { kind: "confirmed" as const, text: "用户已确认使用此表", token: t.name, strength: 1 },
      ],
    };
  });
  // 重新排序：确认过的表必然在最前
  tables.sort((a, b) => b.score - a.score);
  return { ...ctx, tables, notes: [...ctx.notes, `用户已确认使用 ${tableName}`] };
}

/** 会话上下文 → 召回快照（不存在/已失效则返回 null） */
function readRecallSnapshot(raw: string | null | undefined, datasourceId: string): RecallSnapshot | null {
  const c = parseJson<{ recallSnapshot?: RecallSnapshot }>(raw, {});
  const snap = c.recallSnapshot;
  if (!snap || !snap.ctx || !Array.isArray(snap.ctx.tables)) return null;
  // 数据源变了就不能复用（候选表属于特定数据源）
  if (snap.datasourceId !== datasourceId) return null;
  // 超过 30 分钟视为过期，避免拿很久以前的候选集回答新问题
  if (Date.now() - (snap.savedAt ?? 0) > 30 * 60_000) return null;
  return snap;
}

async function bumpConversation(conversationId: string, dsId: string, ctx: RetrievedContext) {
  await db
    .update(conversations)
    .set({
      updatedAt: nowSeconds(),
      context: toJson({ tableIds: ctx.tables.map((t) => t.id) }),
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

/* ------------------------------------------------------------------ 两阶段宽表流程（IR 引擎） */

/** 读取物理表 → 列，供引擎校验表/列存在性 */
async function loadTableWorld(dsId: string): Promise<TableWorld> {
  const objs = await db.select().from(objects).where(and(eq(objects.datasourceId, dsId), eq(objects.missing, 0)));
  const ids = objs.map((o) => o.id);
  const cols = ids.length ? await db.select().from(columns).where(inArray(columns.objectId, ids)) : [];
  const byObject = new Map<string, Set<string>>();
  for (const c of cols) {
    if (c.enabled !== 1) continue;
    if (!byObject.has(c.objectId)) byObject.set(c.objectId, new Set());
    byObject.get(c.objectId)!.add(c.name);
  }
  const map = new Map<string, Set<string>>();
  // ClickHouse / PG 必须带库名，MySQL / SQLite 由连接绑定库，不走这里
  const schemas = new Map<string, string>();
  for (const o of objs) {
    const key = o.name.toLowerCase();
    map.set(key, byObject.get(o.id) ?? new Set());
    if (o.schemaName) schemas.set(key, o.schemaName);
  }
  return { columns: map, schemas };
}

/** 数据库里的关联关系 → 引擎的 GraphEdge（用物理表名表达，不依赖 id） */
async function loadGraphEdges(dsId: string): Promise<GraphEdge[]> {
  const [relRows, objs] = await Promise.all([
    db.select().from(semanticRelations).where(and(eq(semanticRelations.datasourceId, dsId), eq(semanticRelations.enabled, 1))),
    db.select().from(objects).where(eq(objects.datasourceId, dsId)),
  ]);
  const nameOf = new Map(objs.map((o) => [o.id, o.name]));
  const out: GraphEdge[] = [];
  for (const r of relRows) {
    const l = nameOf.get(r.leftTableId);
    const rr = nameOf.get(r.rightTableId);
    if (!l || !rr) continue;
    out.push({
      id: r.id,
      leftTable: l,
      leftColumns: parseCols(r.leftColumn),
      rightTable: rr,
      rightColumns: parseCols(r.rightColumn),
      conditions: parseConditions(r.conditions),
      joinType: r.joinType === "inner" ? "inner" : "left",
      cardinality: r.cardinality as GraphEdge["cardinality"],
      // 维度退化：lookup 边由引擎自动展开（设计文档 §6.3）
      role: r.role === "lookup" ? "lookup" : "join",
      displayColumns: parseJson<string[]>(r.displayColumns, []),
    });
  }
  return out;
}

/**
 * IR 生成任务。
 *
 * system 与 messages 都由 `planWide` 预先构造好（含失败码重试时追加的反馈消息），
 * 所以输入为空 —— 任务层只负责「发出去、回文本、记账」。
 * JSON 解析留给调用方：解析失败要走 plan_invalid 重试，不能直接抛。
 */
function WIDE_PLAN_TASK(planSystem: string, messages: { role: "system" | "user" | "assistant"; content: string }[]): TaskSpec<null, string> {
  return {
    name: "plan-wide-ir",
    system: () => planSystem,
    messages: () => messages.slice(1),
    options: { json: true, timeoutMs: 120_000 },
    parse: (raw) => raw.content,
  };
}

/**
 * 阶段 A：模型产出 IR（只要表 + 列 + 行过滤），引擎确定性拉宽成宽表 w。
 * 阶段 B：模型在 w 上写计算 SQL。
 *
 * 失败码是确定性的（no_path / fanout / direction_violation …），带错误重试一次 IR 生成。
 * 返回 null 表示「本次不走两阶段」，调用方回退单阶段。
 */
async function planWide(args: {
  ctx: RetrievedContext;
  question: string;
  history: TurnMessage[];
  llm: NonNullable<Awaited<ReturnType<typeof resolveLlm>>>;
  dialect: Dialect;
  dsId: string;
  trace: Tracer;
  /** 表级默认筛选（按 schema.table / 裸表名索引）：写进 IR 提示词，并告诉模型引擎会强制下推 */
  defaultFilters: Map<string, DefaultFilterSpec>;
  notice: (msg: string) => void;
  /** 上一轮执行失败的错误原文：作为额外提示交给模型，让它避开同样的错 */
  failureHint?: string;
}): Promise<{
  spec: GenSpec & { sql?: string };
  wideSql: string;
  columns: { alias: string; table: string; column: string }[];
  base: string;
  joined: string[];
  model?: string;
  tokens: number;
  clarify: ClarifyRequest | null;
  /**
   * IR 里的表互不连通时会被拆成多个结果集（设计文档 §6.2）。
   * 长度 > 1 表示本轮的查询答案由多张表共同组成。
   */
  parts?: WideResultPart[];
} | null> {
  const { ctx, question, history, llm, dialect, dsId, trace } = args;

  const [edges, world] = await Promise.all([loadGraphEdges(dsId), loadTableWorld(dsId)]);
  /**
   * 宽表即最终结果，默认筛选必须在**源表**层生效（见 wide-plan/sql.ts）。
   * 条件树（含 AND / OR / NOT 与括号）原样交给引擎，由它按方言渲染。
   */
  const engineFilters = new Map<string, DefaultFilterSpec["predicates"]>();
  for (const spec of args.defaultFilters.values()) {
    engineFilters.set(spec.name.toLowerCase(), spec.predicates);
    if (spec.schema) engineFilters.set(`${spec.schema}.${spec.name}`.toLowerCase(), spec.predicates);
  }
  if (edges.length === 0) {
    args.notice("数据源没有配置关联关系，跳过宽表流程");
    return null;
  }

  // ---- 阶段 A：产出 IR
  const planSystem = buildWidePlanPrompt(ctx, dialect, args.defaultFilters);
  const planMessages = buildMessageList(question, history);
  const planSpan = trace.start("plan", "阶段 A：生成拉宽计划（IR）", {
    metrics: [
      { label: "问题", value: question },
      { label: "上下文", value: `${ctx.tables.length} 张候选表、${ctx.tables.reduce((n, t) => n + t.columns.length, 0)} 个列` },
      { label: "模型", value: llm.model },
      { label: "方言", value: dialect },
    ],
    /** 真正发给模型的消息：input 先放入首轮的 system + 历史 + 本轮问题 */
    messages: [{ role: "system" as const, content: planSystem }, ...planMessages],
    sections: [{ label: "提示词摘要", value: promptDigest(planSystem), mono: true }],
  });
  let tokensUsed = 0;
  let modelName: string | undefined;

  let engine: ReturnType<typeof runWideEngine> | null = null;
  let rawPlan: unknown = null;
  let lastFail: { code: string; detail: string } | null = null;
  const attempts: (string | number)[][] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [
      { role: "system" as const, content: planSystem },
      ...planMessages,
    ];
    if (lastFail) {
      // 带失败原因重试：失败码是结构化的，模型能据此修正
      messages.push({
        role: "user" as const,
        content: `上一份计划无法执行：${lastFail.detail}（错误码 ${lastFail.code}）。请修正后重新只输出 JSON。`,
      });
    } else if (attempt === 0 && args.failureHint) {
      // 上一轮执行失败（SQL 层面）：让模型调整要拉的列，避免再写出同样的错
      messages.push({
        role: "user" as const,
        content: `上一次按这份计划拉宽后执行失败了，数据库返回：\n「${args.failureHint.slice(0, 500)}」\n请据此调整要拉取的列（例如换成正确的字段、补上缺失的列）后重新输出 JSON。`,
      });
    }
    /**
     * 每次真正发出的 messages 都记一份（带失败原因的重试会多一条 user 消息）。
     * 首轮已在 span.start 的 input 里，重试轮在这里追加，保持「实际请求」的真实形态。
     */
    if (attempt > 0) {
      planSpan.input(traceMessages(messages));
    }
    // IR 解析失败不抛异常，而是转成 plan_invalid 失败码走重试 —— 所以任务层保留原始文本，
    // 由这里做 JSON 解析（不能用 runTask 的默认 parse，那会把可重试的错误直接抛到上层）
    const planRaw = await runTask(WIDE_PLAN_TASK(planSystem, messages), null, llm);
    planSpan.tokens(planRaw.usage.total);
    tokensUsed += planRaw.usage.total;
    modelName = planRaw.model;

    let planJson: unknown;
    try {
      planJson = extractJson<unknown>(planRaw.raw);
    } catch (e) {
      lastFail = { code: "plan_invalid", detail: `输出不是合法 JSON：${(e as Error).message}` };
      attempts.push([attempt + 1, "plan_invalid", "输出不是合法 JSON", planRaw.usage.total]);
      continue;
    }
    rawPlan = planJson;

    // 模型要求澄清（字符串或结构化对象都接受）
    const maybeClarify = (planJson as { clarify?: unknown })?.clarify;
    const hasClarify =
      (typeof maybeClarify === "string" && maybeClarify.trim()) ||
      (maybeClarify && typeof maybeClarify === "object");
    if (hasClarify) {
      const req = normalizeClarify(maybeClarify, "无法确定要用哪些表和字段，请补充说明。", "plan");
      planSpan.end(`要求澄清：${req.question}`, {
        metrics: [{ label: "模型", value: planRaw.model ?? "-" }],
        sections: [{ label: "澄清问题", value: req.question, tone: "warn" }],
      }, "warn");
      return {
        spec: { clarify: null, sql: "" },
        wideSql: "",
        columns: [],
        base: "",
        joined: [],
        model: modelName,
        tokens: tokensUsed,
        clarify: req,
      };
    }

    engine = runWideEngine({ rawPlan: planJson, edges, world, dialect, defaultFilters: engineFilters });
    attempts.push([attempt + 1, engine.ok ? "ok" : engine.code, engine.ok ? "通过" : engine.detail, planRaw.usage.total]);
    if (engine.ok) break;
    lastFail = { code: engine.code, detail: engine.detail };
    trace.note("fallback", `IR 第 ${attempt + 1} 次执行失败`, `${engine.code}：${engine.detail}`, "warn");
  }

  if (!engine || !engine.ok) {
    planSpan.end(
      `IR 无法执行：${lastFail?.detail ?? "未知"}`,
      {
        metrics: [{ label: "失败码", value: lastFail?.code ?? "-", tone: "error" }],
        sections: [{ label: "模型输出的 IR", value: JSON.stringify(rawPlan, null, 2), mono: true }],
        tables: attemptsTable(attempts),
      },
      "warn",
    );
    args.notice(`宽表计划不可用：${lastFail?.detail ?? "未知"}，已回退单阶段`);
    return null;
  }

  const wide = engine;

  // 阶段 A 的结果：模型给了什么计划、引擎校验通过了第几次
  /**
   * trace 展示用的 refs。
   *
   * 注意：这里读到的是**模型给的原始 IR**，不保证符合契约
   * （例如 where 是对象而不是数组）。展示代码绝不能让整个流程挂掉 ——
   * 之前 (r.where ?? []).map 就因 where 是对象而抛错，
   * 被上层 catch 后整条宽表链路被判失败并回退单阶段。
   */
  const irRefs = Array.isArray((rawPlan as WidePlan)?.refs) ? (rawPlan as WidePlan).refs : [];
  const renderWhere = renderWhereSafe;
  planSpan.end(
    `base=${irRefs.find((r) => r.ref === (rawPlan as WidePlan).base)?.table ?? "-"}，${irRefs.length} 个引用、${irRefs.reduce(
      (n, r) => n + (r.columns?.length ?? 0),
      0,
    )} 列`,
    {
      metrics: [
        { label: "尝试次数", value: `${attempts.length} 次`, tone: attempts.length > 1 ? "warn" : "default" },
        { label: "模型", value: modelName ?? "-" },
        { label: "IR 引用", value: `${irRefs.length} 个（${irRefs.map((r) => String(r?.ref ?? "?")).join("、") || "-"}）` },
      ],
      tables: [
        {
          label: "IR：要拉进宽表的表与列",
          columns: ["ref", "表", "列", "行过滤"],
          rows: irRefs.map((r) => [
            String(r.ref ?? "?") + (r.ref === (rawPlan as WidePlan).base ? "（base）" : ""),
            String(r.table ?? "?"),
            Array.isArray(r.columns) ? r.columns.join("、") : String(r.columns ?? "—"),
            renderWhere(r.where),
          ]),
          note: "IR 只表达「哪些表的哪些原始列」；JOIN 路径、方向、扇出由下一步的拉宽引擎判定",
        },
        ...(attempts.length > 1 ? attemptsTable(attempts) ?? [] : []),
      ],
      sections: [{ label: "模型输出原文（IR）", value: JSON.stringify(rawPlan, null, 2), mono: true }],
    },
  );

  // ---- 拉宽：确定性引擎把 IR + 关联关系 → 明细宽表
  const wideSpan = trace.start("wide", "拉宽：IR → 宽表 SQL", {
    metrics: [
      { label: "base", value: rawPlan && typeof rawPlan === "object" ? String((rawPlan as { base?: unknown }).base ?? "-") : "-" },
      { label: "IR 引用", value: `${wide.involved.length - wide.bridges.length} 张表` },
      { label: "关联关系", value: `${edges.length} 条可用` },
      { label: "参与表", value: wide.involved.join("、") },
    ],
    tables: [
      {
        label: "引擎输入：IR 声明的引用",
        columns: ["ref", "表", "列"],
        rows: irRefs.map((r) => [r.ref, r.table, r.columns.join("、")]),
        note: `关联图：${edges.length} 条启用关系；表世界：${world.columns.size} 张表的列快照`,
      },
    ],
    sections: attempts.length > 1 ? [{ label: "IR 生成记录", value: attempts.map((a) => `第 ${a[0]} 次：${a[1]}（${a[2]}）`).join("\n"), mono: true, tone: "muted" }] : undefined,
  });

  wideSpan.end(
    `${wide.involved.length} 张表 → ${wide.columns.length} 列宽表${wide.bridges.length ? `（补桥接 ${wide.bridges.join("、")}）` : ""}`,
    {
      metrics: [
        { label: "参与表", value: String(wide.involved.length) },
        { label: "输出列", value: String(wide.columns.length) },
        { label: "桥接表", value: String(wide.bridges.length), tone: wide.bridges.length ? "warn" : "muted" },
        { label: "JOIN 步数", value: String(wide.path.length) },
      ],
      tables: [
        {
          label: "寻路与 JOIN 决策（由引擎在关联图上确定性推导）",
          columns: ["#", "接入方", "被接入", "连接条件", "JOIN", "基数", "方向"],
          rows: wide.path.map((s, i) => [
            i + 1,
            s.fromTable,
            s.toTable + (s.bridge ? "（桥接）" : ""),
            `${s.fromColumns.join(",")} = ${s.toColumns.join(",")}`,
            s.joinType === "inner" ? "INNER" : "LEFT",
            s.cardinality,
            s.manyToOne ? "多→一" : "一→多",
          ]),
          tones: Object.fromEntries(wide.path.map((s, i) => [`${i}:6`, s.manyToOne ? "success" : "error"])),
          note: wide.bridges.length
            ? `${wide.bridges.join("、")} 不在 IR 中，由引擎作为桥接表补入（只参与 JOIN，不出现在宽表列里）`
            : "全部表都来自 IR，未补桥接表",
        },
        {
          label: "宽表列（交给阶段 B 的 schema）",
          columns: ["别名", "来源", "原列"],
          rows: wide.columns.map((c) => [c.alias, c.table, c.column]),
        },
        // 维度退化：这一列是怎么自动带出来的（排查「这列哪来的」）
        ...(wide.lookupTriggers.length
          ? [{
              label: "维度退化（自动展开）",
              columns: ["触发列", "接进表", "带出的列"],
              rows: wide.lookupTriggers.map((t) => [
                `${t.fromTable}.${t.fromColumn}`,
                t.toTable,
                t.columns.map((c) => c.alias).join("、"),
              ]),
              note: "这些列由治理配置的 lookup 关系自动带出，不在 IR 的声明里",
            }]
          : []),
        // 多结果集：让用户看出「为什么会拆开」
        ...(wide.parts.length > 1
          ? [{
              label: `结果集拆分（共 ${wide.parts.length} 组）`,
              columns: ["#", "参与表", "列数", "粒度"],
              rows: wide.parts.map((p, i) => [i + 1, p.involved.join(" + "), p.columns.length, p.grain.rows]),
              note: "这些表之间没有配置关联关系，无法 JOIN，已按连通性拆成多组分别查询",
            }]
          : []),
      ],
      sections: [
        { label: "粒度", value: wide.grain.rows },
        ...(wide.grain.fanoutRisk.length ? [{ label: "重复计数风险", value: wide.grain.fanoutRisk.join("\n"), tone: "warn" as const }] : []),
        ...(wide.path.some((s) => s.conditions.length)
          ? [
              {
                label: "ON 上的治理条件",
                value: wide.path
                  .flatMap((s) => s.conditions.map((c) => `${s.toTable}: ${c.side} 端 ${c.column} ${c.op} ${c.values.join(",")}`))
                  .join("\n"),
                mono: true,
              },
            ]
          : []),
        { label: "拉宽 SQL", value: wide.sql, mono: true },
      ],
    },
  );
  args.notice(
    `宽表：${wide.involved.join(" + ")}` +
      (wide.lookupTriggers.length ? `（退化展开 ${wide.lookupTriggers.map((t) => `${t.fromTable}.${t.fromColumn}→${t.toTable}`).join("、")}）` : ""),
  );

  /**
   * 拉宽完成即终点。
   *
   * 体系里不再有「阶段 B 计算」：宽表 SQL 就是最终 SQL，直接进闸门 / 权限改写 / 执行。
   * 也就是说 IR → 宽表（w 为主体查询）→ 执行，中间不再插入一次模型调用。
   *
   * 宽表 CTE 的包装从 `WITH w AS (...)` 改为「w 作为内联子查询」难以保证可读性，
   * 因此这里保留 CTE 形式，并把主体查询固定为 `SELECT * FROM w`。
   */
  args.notice(
    `宽表：${wide.involved.join(" + ")}` +
      (wide.lookupTriggers.length ? `（退化展开 ${wide.lookupTriggers.map((t) => `${t.fromTable}.${t.fromColumn}→${t.toTable}`).join("、")}）` : ""),
  );

  /**
   * 多结果集：引擎按连通性拆出了多组，每组各自成一条完整 SQL。
   *
   * 组合与呈现由**代码**决定（设计文档 §9.1）：
   *   - 不做跨结果集合并计算
   *   - 交给上层按「多张表」并列返回
   */
  const parts: WideResultPart[] = wide.parts.map((p) => ({
    sql: composeFinalSql(p.sql, `SELECT * FROM ${WIDE_ALIAS}`),
    tables: p.involved,
    columns: p.columns.map((c) => ({ alias: c.alias, table: c.table, column: c.column })),
    grain: p.grain.rows,
  }));

  // 兼容字段：主结果集（与 parts[0] 一致）
  const first = parts[0];
  const multi = parts.length > 1;

  return {
    spec: {
      sql: first.sql,
      chart: undefined,
      title: undefined,
      explanation: multi
        ? `按连通性拆成 ${parts.length} 组：${parts.map((p) => p.tables.join("+")).join(" | ")}`
        : `宽表：${wide.involved.join(" + ")}（${wide.columns.length} 列，一行 = ${wide.grain.rows}）`,
    },
    wideSql: wide.sql,
    columns: first.columns,
    base: wide.involved[0],
    joined: wide.involved.slice(1),
    model: modelName,
    tokens: tokensUsed,
    clarify: null,
    parts,
  };
}
