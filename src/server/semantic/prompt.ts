/**
 * Prompt 构建：把“治理上下文”翻译成模型可执行的任务说明。
 *
 * 关键设计（与企业级问数平台一致）：
 *   - 只给出召回的表，而不是整库 schema
 *   - 指标口径、业务术语、同义词优先于模型自身的常识
 *   - 输出严格的 JSON，包含 SQL + 图表建议 + 口径解释
 *   - 明确禁止访问未列出的表、禁止猜测字段
 */
import type { RetrievedContext, TableContext } from "./retrieve";
import { onCondition } from "@/server/govern/relation-conditions";
import { conditionTreeSql } from "@/server/govern/predicate";
import type { DefaultFilterSpec } from "@/server/policy/scope";
import type { Dialect } from "@/server/connectors";
import type { ChatMessage } from "@/server/llm/client";

const DIALECT_NAME: Record<Dialect, string> = {
  clickhouse: "ClickHouse",
  mysql: "MySQL",
  postgres: "PostgreSQL",
  sqlite: "SQLite",
};

/** 关联基数 → 给模型看的中文说明 */
const CARDINALITY_TEXT: Record<string, string> = {
  many_to_one: "多对一，不会放大行数",
  one_to_one: "一对一",
  one_to_many: "一对多，注意重复计数",
  many_to_many: "多对多，容易重复计数，务必去重",
};

function dialectHints(dialect: Dialect): string {
  switch (dialect) {
    case "clickhouse":
      return [
        "日期截断用 toStartOfMonth(col) / toStartOfDay(col) / toStartOfWeek(col) / toStartOfYear(col)",
        "百分比用 round(100.0 * a / nullIf(b, 0), 2)",
        "字符串拼接用 concat()，条件计数用 countIf(cond)",
        "标识符用双引号",
        "表名**只写裸表名**，不要加库名前缀（如不要写 default.xxx）——库名由系统按目录统一补全，写错会导致表不存在",
      ].join("；");
    case "mysql":
      return [
        "日期截断用 DATE_FORMAT(col, '%Y-%m')（年份 '%Y'、日 '%Y-%m-%d'）",
        "百分比用 ROUND(100 * a / NULLIF(b,0), 2)",
        "字符串拼接用 CONCAT()，条件计数用 SUM(CASE WHEN cond THEN 1 ELSE 0 END)",
        "标识符用反引号",
        "表名**只写裸表名**，不要加库名前缀（如不要写 db.xxx）——连接已绑定库，加了反而会报错",
      ].join("；");
    case "postgres":
      return [
        "日期截断用 date_trunc('month', col)（year / day 同理）",
        "百分比用 ROUND(100.0 * a / NULLIF(b,0), 2)",
        "字符串拼接用 || 或 concat()，条件计数用 COUNT(*) FILTER (WHERE cond)",
        "标识符用双引号",
        "表名**只写裸表名**，不要加 schema 前缀（如不要写 public.xxx）——库名由系统按目录统一补全",
      ].join("；");
    case "sqlite":
      return [
        "日期截断用 strftime('%Y-%m', col)（'%Y' 年份、'%Y-%m-%d' 日）",
        "百分比用 ROUND(100.0 * a / NULLIF(b,0), 2)",
        "条件计数用 SUM(CASE WHEN cond THEN 1 ELSE 0 END)",
        "标识符用双引号",
      ].join("；");
  }
}

/** 表名（带库名时一并写出，便于模型区分同名表） */
function tableLabel(f: DefaultFilterSpec): string {
  return f.schema && f.schema !== "main" ? `${f.schema}.${f.name}` : f.name;
}

/**
 * 条件编译成 SQL 片段（不带别名，模型自己按 sql 里的别名加前缀）。
 * 条件树里的 AND / OR / NOT 与括号按原样渲染，模型需要据此理解「哪些行算数」。
 */
function filterSql(f: DefaultFilterSpec, dialect: Dialect): string {
  const tree = Array.isArray(f.predicates) ? { items: f.predicates } : f.predicates;
  return conditionTreeSql(tree, "", true, dialect);
}

/** 表 DDL：带治理资产，让模型看到"这列大概是什么" */
function tableBlock(t: TableContext, dialect: Dialect): string {
  const lines: string[] = [];
  const full = dialect === "mysql" || dialect === "sqlite" ? t.name : `${t.schema}.${t.name}`;
  const meta = [
    t.displayName && t.displayName !== t.name ? `中文名：${t.displayName}` : "",
    t.comment ? `说明：${t.comment}` : "",
    t.certified ? "已认证" : "",
  ]
    .filter(Boolean)
    .join("，");
  lines.push(`### 表 ${full}${meta ? `（${meta}）` : ""}`);
  lines.push("- 字段：");
  for (const c of t.columns) {
    const bits = [`  - \`${c.name}\``, `[${c.dataType}]`];
    if (c.role === "metric") bits.push("<指标:可聚合>");
    else if (c.role === "dimension") bits.push("<维度:可分组>");

    const labels: string[] = [];
    if (c.displayName && c.displayName !== c.name) labels.push(c.displayName);
    if (c.comment) labels.push(c.comment);
    if (labels.length) bits.push(labels.join("，"));

    // 治理资产：别名推进理解（保义），关键词不保义所以不写进 prompt，避免污染口径
    if (c.aliases.length) bits.push(`又叫：${c.aliases.join("、")}`);
    if (c.tags.length) bits.push(`标签：${c.tags.map((x) => x.name).join("、")}`);

    lines.push(bits.join(" "));
  }
  return lines.join("\n");
}

export function buildSystemPrompt(
  ctx: RetrievedContext,
  dialect: Dialect,
  defaultFilters?: Map<string, DefaultFilterSpec>,
): string {
  const parts: string[] = [];
  parts.push(
    `你是企业级数据分析助手，负责把业务问题翻译成可执行的 ${DIALECT_NAME[dialect]} 查询，并给出结论。` +
      `你必须严格依据下面提供的「候选表」工作——这些表是系统根据问题相关度挑出来的，按分数从高到低排列。`,
  );

  parts.push(`## 数据源\n名称：${ctx.datasourceName}，方言：${DIALECT_NAME[dialect]}`);
  parts.push(`## 语法要点\n${dialectHints(dialect)}`);

  // ---- 召回结果说明：模型需要知道"哪些表和列被认为相关"，也要知道"分数低意味着什么"
  const hitCount = ctx.tables.reduce((n, t) => n + t.columns.filter((c) => c.score > 0).length, 0);
  parts.push(`## 召回情况
系统从数据源中挑出了 ${ctx.tables.length} 张候选表，其中 ${hitCount} 个字段与问题直接相关（标记「命中」）。
置信度：${ctx.confidence}（high=候选明确；medium=有候选但区分度一般；low=多表分数接近或整体偏低，必要时先向用户澄清）
${ctx.notes.length ? `说明：${ctx.notes.join("；")}` : ""}`);

  parts.push(`## 候选表（按相关度降序，只能使用这些表，不得引用其他表）
每列标注了 [类型]、角色（<指标:可聚合> / <维度:可分组>）、中文名与注释、别名与标签；命中列额外标注「命中」及命中依据。
分数为 0 的列表示问题没有直接提到它，但它属于该表——**拉宽表或做过滤时仍可能需要它们**（比如时间列、关联键）。
标有「★用户已确认」的表是用户在澄清时明确选择过的：**除非与问题直接矛盾，否则应以它作为宽表基底（base）**。`);

  for (const t of ctx.tables) {
    const hits = t.columns.filter((c) => c.score > 0);
    const why = t.matchedBy
      .slice(0, 4)
      .map((m) => {
        if (m.kind === "tableName") return `表名「${m.token}」`;
        if (m.kind === "tag") return `标签「${m.text}」`;
        if (m.kind === "sample") return `样例值「${m.token}」`;
        if (m.kind === "alias") return `别名「${m.token}」`;
        if (m.kind === "keyword") return `关键词「${m.token}」`;
        return `字段名「${m.token}」`;
      })
      .join("、");
    const confirmedMark = t.confirmed ? "★用户已确认★" : "";
    const header = `### ${t.schema}.${t.name}（相关度 ${t.score.toFixed(1)}${hits.length ? `，${hits.length} 列命中` : ""}${confirmedMark ? `，${confirmedMark}` : ""}${why ? `；命中依据：${why}` : ""}）`;
    parts.push([header, tableBlock(t, dialect)].join("\n"));
  }

  /**
   * 表级默认筛选：**硬约束**，不是建议。
   *
   * 为什么必须写进 prompt：引擎在最终执行前会把条件补进 SQL（见 policy/scope.ts），
   * 但那是「兜底」——若模型自己写的口径里没有带上它，模型给出的口径解释、排序依据、
   * 指标口径都可能与实际执行结果不一致。先让模型写对，再由引擎保证一定生效。
   */
  if (defaultFilters && defaultFilters.size > 0) {
    const rows = ctx.tables
      .map((c) => defaultFilters.get(c.name.toLowerCase()) ?? defaultFilters.get(`${c.schema}.${c.name}`.toLowerCase()))
      .filter((f): f is DefaultFilterSpec => Boolean(f));
    if (rows.length > 0) {
      parts.push(`## 表级默认筛选（硬约束，必须照做）
下列表在业务上**只代表满足条件的那部分行**。凡是在 SQL 里用到这些表，都必须在该表的查询中带上对应条件；
不满足条件的行在业务口径上**不存在**（引擎也会在最终 SQL 里强制补上，但你的口径解释必须与之一致）：
${rows.map((f) => `- 表 \`${tableLabel(f)}\` 必须带上 \`${filterSql(f, dialect)}\`（列属于该表，写法按你给它起的别名加前缀）`).join("\n")}
注意：条件加在**该表的查询**上（例如子查询里、或 JOIN 前先过滤），不要把它当成用户的特殊要求去反问。`);
    }
  }

  parts.push(`## 输出要求
只输出一个 JSON 对象，不要输出任何解释性文字或 Markdown 代码块之外的字符：
{
  "thought": "一句话说明思路（中文，≤60字）",
  "sql": "可直接执行的 SQL，单条 SELECT，只写 SELECT 部分",
  "chart": "line" | "bar" | "pie" | "table" | "kpi",
  "xField": "横轴/分类列名（SQL 别名，chart=kpi 时留空）",
  "yFields": ["数值列名，chart=kpi 时填单值列名"],
  "title": "结论式标题（中文，≤20字）",
  "explanation": "口径与业务解释（中文，≤120字），必须说明用了哪个指标口径/表/过滤条件",
  "clarify": null | { "question": "向用户澄清的问题", "options": [{"value":"...","label":"...","hint":"..."}], "multiple": false }
}

需要澄清时（问题歧义太大、无法确定口径），把 sql 置空，并在 clarify 里给出**可以直接点选**的选项：
- question：一句话说清缺什么信息，别问「你想查什么」这种空话
- options：2~5 个可落地的选项，value 是回填用的具体值（表名/字段名/口径/时间范围），label 是给人看的中文
- multiple：当用户需要同时选多个（如要看哪些指标）时填 true
- 每个选项的 hint 可选，用来说明这个选择意味着什么

图表选择规则：
- 时间趋势 → line；类别对比/排名 → bar；占比且类别 ≤ 8 → pie；单个汇总值 → kpi；明细/多列 → table
- 默认按时间或数值倒序排序，排名类问题限制前 10
- 不要使用未在表中出现的字段；不要写 WHERE 1=1 之类的废话
- 列别名使用中文，便于展示，但中文别名必须用反引号包裹，例如 AS \u0060平均风速\u0060，否则会语法报错`);

  return parts.join("\n\n");
}

/**
 * 组装对话消息列表（message list）。
 *
 * 历史策略：**完整带上，不截断条数、不截断用户消息**。
 * 大模型上下文足够大，多轮修正（"不要省间现货"、"用 xxx 表"）如果被截掉，
 * 模型就会反复问同样的问题。助手消息可能很长（口径解释），但同样保留——
 * 因为下一轮要沿用上一轮确定的口径。
 *
 * 与旧版 buildUserPrompt 的区别：历史以独立的 user / assistant 消息送入，
 * 而不是拼进同一条 user 消息。这样模型能区分"谁说的"，也能吃到
 * OpenAI 兼容接口对 assistant 消息的预填充能力（格式比"用户：/助手："更稳）。
 * system prompt 不在这里拼，由调用方放在列表最前面。
 *
 * record 渲染策略（按消息形态分三类）：
 *   - user：原文
 *   - 成功的助手轮：渲染成「结论 + 执行记录」，含 SQL / 表 / 指标，**不是**只拿解释文本
 *   - 失败与澄清：Markdown 引用块前缀，让模型把它们读成"上一轮没查到"，
 *     而不是当成已经确认过的结论（旧版会把报错原样当成助手说的话）
 */
export function buildMessageList(
  question: string,
  history: TurnMessage[],
): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const h of history) {
    const content = renderTurnMessage(h);
    if (!content) continue;
    out.push({ role: h.role === "assistant" ? "assistant" : "user", content });
  }
  out.push({ role: "user", content: question });
  return out;
}

/** 历史消息：用户原文，或一条带查询产物的助手轮 */
export type TurnMessage =
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string;
      /** 结构化查询产物；缺失（历史数据 / 闲聊）时退化为纯文本 */
      record?: TurnRecord;
    };

/** 上一轮真正执行过的东西 —— 这些内容决定模型的"记忆"是否可靠 */
export type TurnRecord = {
  status: "success" | "inserted_only" | "blocked" | "error" | "clarify" | "reply";
  /** 上轮问题（插入被拦截时，用户那句话本身其实没执行过） */
  question?: string;
  /** 模型生成的 SQL（未过闸门） */
  sql?: string;
  /** 真正执行的 SQL（含行级过滤 / 列级遮蔽 / 补的 LIMIT） */
  executedSql?: string;
  tables?: string[];
  metrics?: { name: string; expression?: string }[];
  terms?: string[];
  rowCount?: number;
  /** 被截断之类的警告 */
  warnings?: string[];
  /** 错误或澄清原因 */
  reason?: string;
};

/** 各状态给模型的一句话定性，避免模型把失败当成既成事实 */
const STATUS_NOTE: Record<TurnRecord["status"], string> = {
  success: "已执行成功",
  inserted_only: "已执行（但本轮问题没有实际执行，只是把上一段 SQL 插进了编辑器）",
  blocked: "未执行，被安全闸门或数据权限拦截",
  error: "未执行成功",
  clarify: "未执行，当时向你提出了澄清问题",
  reply: "非查询轮（闲聊或平台说明）",
};

export function renderTurnMessage(h: TurnMessage): string | null {
  if (h.role === "user") return (h.content ?? "").trim() || null;
  const text = (h.content ?? "").trim();
  const rec = h.record;
  if (!rec) return text || null;

  if (rec.status === "reply") {
    // 闲聊 / 平台说明：普通助手发言，不复述
    return text || "（简要回复，未查询数据）";
  }

  const lines: string[] = [];
  const header = `【${STATUS_NOTE[rec.status]}】`;
  lines.push(rec.question ? `${header}上一轮问题：${rec.question}` : header);
  // 失败/拦截/澄清时 reason 就是核心信息；成功时 reason 是口径解释，放在结论位置
  if (rec.reason && rec.status !== "success") lines.push(`原因：${rec.reason}`);

  if (rec.sql) lines.push(`SQL：\n${rec.sql}`);
  // 与原始 SQL 不同才展示 —— 行级过滤是安全要求，模型必须知道"这个账号看到的数是被限制过的"
  if (rec.executedSql && rec.executedSql !== rec.sql) lines.push(`实际执行的 SQL（含行级过滤与遮蔽）：\n${rec.executedSql}`);
  if (rec.tables?.length) lines.push(`涉及表：${rec.tables.join("、")}`);
  if (rec.metrics?.length) {
    lines.push(`使用的指标口径：${rec.metrics.map((m) => (m.expression ? `${m.name}（${m.expression}）` : m.name)).join("；")}`);
  }
  if (rec.terms?.length) lines.push(`命中的业务术语：${rec.terms.join("、")}`);
  if (typeof rec.rowCount === "number") lines.push(`返回行数：${rec.rowCount}`);
  if (rec.warnings?.length) lines.push(`提示：${rec.warnings.join("；")}`);
  if (text) lines.push(`结论：${text}`);
  // 成功的轮次：口径解释比 SQL 更值得留一句话（SQL 上文已完整给出）
  else if (rec.reason) lines.push(`结论：${rec.reason}`);
  return lines.join("\n");
}

/**
 * 把历史助手消息的 payload 压缩成 TurnRecord。
 * 只看真正影响"下一轮该怎么做"的字段，不把整份 payload 带进上下文。
 */
export function turnRecordFromPayload(
  question: string,
  payload: Record<string, unknown> | null | undefined,
  text?: string,
): TurnRecord | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const status = payload.status as TurnRecord["status"] | undefined;
  if (!status) return undefined;
  if (status === "reply") return { status };

  const ctx = payload.context as { tables?: { name: string }[]; metrics?: { name: string; expression?: string }[]; terms?: { term: string }[] } | undefined;
  return {
    status,
    question,
    sql: typeof payload.sql === "string" && payload.sql ? payload.sql : undefined,
    executedSql: typeof payload.guardedSql === "string" && payload.guardedSql ? payload.guardedSql : undefined,
    tables: ctx?.tables?.map((t) => t.name),
    metrics: ctx?.metrics?.map((m) => ({ name: m.name, expression: m.expression })),
    terms: ctx?.terms?.map((t) => t.term),
    rowCount: typeof payload.rowCount === "number" ? payload.rowCount : undefined,
    warnings: Array.isArray(payload.warnings) ? (payload.warnings as string[]) : undefined,
    reason: typeof payload.error === "string" ? payload.error : typeof payload.explanation === "string" ? payload.explanation : text || undefined,
  };
}

/* ------------------------------------------------------------------ 两阶段问数 */

/**
 * 阶段 A：让模型产出「拉宽计划 IR」——**只要表、列和行过滤，不要任何计算**。
 *
 * 关键约束（见 docs/wide-plan-ir-design.md §0）：
 *   - 不写 JOIN：路径由系统在关联图上确定性推导
 *   - 不写聚合/分组/排序：那是阶段 B（计算层）的事
 *   - 不写时间截断：截断是计算
 *
 * 输出的 IR 会交给 runWideEngine 做校验与拉宽，失败码会带回来重试。
 */
export function buildWidePlanPrompt(
  ctx: RetrievedContext,
  dialect: Dialect,
  defaultFilters?: Map<string, DefaultFilterSpec>,
): string {
  const base = buildSystemPrompt(ctx, dialect, defaultFilters);
  const tableNames = ctx.tables.map((t) => t.name);

  return `${base}

## 本轮任务（重要：只决定「要哪些表的哪些列」，不要写 SQL、不要做计算）
你不负责写查询语句，也不负责聚合/分组/排序。
请只输出一个「拉宽计划」JSON：说明为了回答这个问题，需要把哪些表的哪些**原始列**拉进一张宽表。
系统会按已配置的关联关系自动把表连起来（你不写 JOIN），拉宽成宽表 w。

**宽表 w 就是最终结果**：系统不会再在 w 上做二次计算，而是直接返回 w 的全部明细行。
所以请务必把用户可能要看的列都列出来（包括维度列、数值列、可能的过滤/展示用列），
宁可多带几列，也不要漏 —— 漏掉的列不会出现在结果里。

要求：
- base：宽表的基底表 —— 必须选「多」端的事实表（例如订单、明细行），
  它的行数决定宽表粒度。选错方向会导致行数被放大，系统会拒绝。
- refs：要拉进宽表的表。每张表给 ref（引用名，英文小写）、table（表名）、columns（原始列名）。
  - 同一张表要用两次（如买家和卖家都是 user），就写两个 ref，用不同引用名。
  - columns 只填你需要用到的原始列，越少越好。
  - 不要写聚合函数、不要写表达式，只写列的原始名字。
- where：可选，某张表上的行过滤条件（如地区、状态），格式 {"column":"字段","op":"=","values":["值"]}。
  op 只允许 = != > >= < <= IN NOT IN IS NULL IS NOT NULL。它会挂在**该表**上、在关联之前生效。
  **表级默认筛选已经在系统侧强制下推到源表**，你不需要在 where 里重复；也不要因为它而拒绝回答。
- clarify：如果问题歧义太大无法确定口径，给结构化澄清（其它字段置空）：
  {"question":"一句话说明缺什么","options":[{"value":"回填值","label":"中文选项","hint":"可选说明"}],"multiple":false}
  选项要能直接落地成表名/列名/过滤值，用户点选后系统据此重建计划。

可用的表：${tableNames.join("、")}

只输出 JSON：
{
  "base": "ref 名",
  "refs": [
    { "ref": "o", "table": "表名", "columns": ["列1", "列2"] }
  ],
  "clarify": null | { "question": "...", "options": [{"value":"...","label":"..."}], "multiple": false }
}`;
}

/**
 * 阶段 B：在已经拉宽的宽表 w 上自由计算。
 *
 * 允许子查询、窗口函数、CTE、CASE WHEN —— 这些是最需要模型发挥的部分。
 * 唯一的硬约束：只能引用 w，不能碰原始表。
 */
export function buildWideCalcPrompt(ctx: RetrievedContext, dialect: Dialect, schemaText: string): string {
  return `你是企业级数据分析助手。系统已经把所需的数据表按企业配置的关联关系拉成了一张宽表 \`w\`，
你的任务是在这张宽表上完成计算并给出结论。

## 方言\n${DIALECT_NAME[dialect]}（日期截断用 ${dialectDateHint(dialect)}）

## 宽表的列（只能使用这些列）
${schemaText}

## 硬性约束
- 只能查询宽表 \`w\`，禁止引用任何原始表（${ctx.tables.map((t) => t.name).join("、")} 等一律不可用）
- 单条 SELECT 语句；可以使用子查询、CTE、窗口函数、CASE WHEN、聚合比值
- 结果列别名用中文，便于展示；中文别名必须用反引号包裹（如 AS \u0060订单数\u0060），否则会语法报错

## 口径说明
- 无预设指标，按问题语义自行聚合

## 输出要求
只输出一个 JSON 对象：
{
  "thought": "一句话说明思路（中文，≤60字）",
  "sql": "只查询 w 的单条 SELECT，不含 WITH w AS(...) 部分",
  "chart": "line" | "bar" | "pie" | "table" | "kpi",
  "xField": "横轴/分类列名（SQL 别名）",
  "yFields": ["数值列名"],
  "title": "结论式标题（中文，≤20字）",
  "explanation": "口径与业务解释（中文，≤120字）"
}

图表选择规则：
- 时间趋势 → line；类别对比/排名 → bar；占比且类别 ≤ 8 → pie；单个汇总值 → kpi；明细/多列 → table`;
}

function dialectDateHint(dialect: Dialect): string {
  switch (dialect) {
    case "clickhouse":
      return "toStartOfMonth(col) / toStartOfDay(col)";
    case "mysql":
      return "DATE_FORMAT(col, '%Y-%m')";
    case "postgres":
      return "date_trunc('month', col)";
    case "sqlite":
      return "strftime('%Y-%m', col)";
  }
}
