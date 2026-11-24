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
import type { Dialect } from "@/server/connectors";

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
        "标识符用双引号，表名格式 database.table",
      ].join("；");
    case "mysql":
      return [
        "日期截断用 DATE_FORMAT(col, '%Y-%m')（年份 '%Y'、日 '%Y-%m-%d'）",
        "百分比用 ROUND(100 * a / NULLIF(b,0), 2)",
        "字符串拼接用 CONCAT()，条件计数用 SUM(CASE WHEN cond THEN 1 ELSE 0 END)",
        "标识符用反引号，若需要写库名可用 database.table",
      ].join("；");
    case "postgres":
      return [
        "日期截断用 date_trunc('month', col)（year / day 同理）",
        "百分比用 ROUND(100.0 * a / NULLIF(b,0), 2)",
        "字符串拼接用 || 或 concat()，条件计数用 COUNT(*) FILTER (WHERE cond)",
        "标识符用双引号，表名格式 schema.table",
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

function tableBlock(t: TableContext, dialect: Dialect): string {
  const lines: string[] = [];
  const full = dialect === "mysql" || dialect === "sqlite" ? t.name : `${t.schema}.${t.name}`;
  const meta = [
    t.displayName && t.displayName !== t.name ? `中文名：${t.displayName}` : "",
    t.comment ? `说明：${t.comment}` : "",
    t.timeDimension ? `时间维度：${t.timeDimension}` : "",
    t.certified ? "已认证" : "",
  ]
    .filter(Boolean)
    .join("，");
  lines.push(`### 表 ${full}${meta ? `（${meta}）` : ""}`);
  if (t.deniedColumns.length) lines.push(`- 禁止访问的列（不可出现在 SQL 中）：${t.deniedColumns.join(", ")}`);
  if (t.maskedColumns.length) lines.push(`- 以下列查询时会被系统自动遮蔽：${t.maskedColumns.join(", ")}`);
  lines.push("- 字段：");
  for (const c of t.columns) {
    const bits = [`  - \`${c.name}\``, `[${c.dataType}]`];
    // 业务角色：指标（可聚合） / 维度（可分组筛选）
    if (c.role === "metric") bits.push("<指标:可聚合>");
    else if (c.role === "dimension") bits.push("<维度:可分组>");
    const labels = [c.displayName && c.displayName !== c.name ? c.displayName : "", c.comment].filter(Boolean);
    if (labels.length) bits.push(labels.join("，"));
    if (c.classification !== "none") bits.push(`[敏感:${c.classification}]`);
    lines.push(bits.join(" "));
  }
  return lines.join("\n");
}

export function buildSystemPrompt(ctx: RetrievedContext, dialect: Dialect): string {
  const parts: string[] = [];
  parts.push(
    `你是企业级数据分析助手，负责把业务问题翻译成可执行的 ${DIALECT_NAME[dialect]} 查询，并给出结论。` +
      `你必须严格依据下面提供的「治理上下文」工作——这是企业数据治理团队维护的唯一权威口径。`,
  );

  parts.push(`## 数据源\n名称：${ctx.datasourceName}，方言：${DIALECT_NAME[dialect]}`);
  parts.push(`## 语法要点\n${dialectHints(dialect)}`);

  if (ctx.metrics.length > 0) {
    parts.push(`## 指标口径（优先级最高，必须按此定义计算，不得自行发挥）`);
    for (const m of ctx.metrics) {
      const tbl = ctx.tables.find((t) => t.id === m.semanticTableId);
      const calc = m.expression
        ? `表达式：${m.expression}`
        : m.agg === "count"
          ? `口径：COUNT(*)`
          : m.agg === "count_distinct"
            ? `口径：COUNT(DISTINCT ${m.metricColumn})`
            : `口径：${m.agg.toUpperCase()}(${m.metricColumn})`;
      parts.push(
        `- 指标「${m.name}」(${m.code}) 绑定表 ${tbl ? tbl.name : "?"}；${calc}` +
          (m.extraFilter ? `；附加过滤：${m.extraFilter}` : "") +
          (m.unit ? `；单位：${m.unit}` : "") +
          (m.description ? `；说明：${m.description}` : ""),
      );
    }
  }

  if (ctx.terms.length > 0) {
    parts.push(`## 业务术语（用户提问里的这些词，按此定义理解）`);
    for (const t of ctx.terms) {
      parts.push(`- ${t.term}${t.synonyms.length ? `（又称：${t.synonyms.join(" / ")}）` : ""}：${t.definition}`);
    }
  }

  if (ctx.synonyms.length > 0) {
    parts.push(`## 同义词映射（把用户叫法映射到实际对象）`);
    for (const s of ctx.synonyms) parts.push(`- “${s.term}” → ${s.targetType} ${s.targetRef}`);
  }

  const withTime = ctx.tables.filter((t) => t.timeDimension);
  if (withTime.length > 0) {
    parts.push(`## 时间维度（“本月/近 7 天/按月份”等时间问题一律基于这些字段截断）`);
    for (const t of withTime) parts.push(`- ${t.name}.${t.timeDimension}`);
  }

  parts.push(`## 可用表（只能使用这些表，不得引用其他表）`);
  for (const t of ctx.tables) parts.push(tableBlock(t, dialect));

  // 跨表关联：优先用平台配置的关联关系（左表=多端），没配置时才让模型按同名字段推断
  const multiTable = ctx.tables.length > 1;
  const rels = ctx.relations ?? [];
  if (multiTable && rels.length > 0) {
    const lines = rels.map((r) => {
      const join = r.joinType === "inner" ? "INNER JOIN" : "LEFT JOIN";
      // 复合键：多列用 AND 连接，缺任何一列都会算错；附加条件一并拼进 ON
      const on = onCondition(r.leftTable, r.leftColumns, r.rightTable, r.rightColumns, r.conditions);
      return `- ON ${on}（建议 ${join}；${CARDINALITY_TEXT[r.cardinality] ?? "多对一"}）`;
    });
    parts.push(
      `## 表间关联（企业已配置，跨表时必须使用这些 JOIN 条件，不得自行发明其他关联）\n` +
        `格式为「多端.字段 = 一端.字段」，左边是「多」的一方：\n` +
        lines.join("\n") +
        `\n\n跨表规则：\n` +
        `- 只能按上面列出的条件连接表；没有列出关联的表之间不要强行 JOIN\n` +
        `- 从「多」的一端出发，按需要关联到「一」的一端\n` +
        `- 用 AND 连接的多列条件是一个整体，必须全部写进 ON，不能只取其中一列\n` +
        `- 关联里带出的附加条件（如 c.status = 1）属于 ON，不要挪到 WHERE 里——挪过去 LEFT JOIN 会变成 INNER JOIN\n` +
        `- 多对一关联不会放大行数，可以放心聚合；一个查询里关联多条路径时注意重复计数\n` +
        `- explanation 里要写明用了哪条关联`,
    );
  } else if (multiTable) {
    parts.push(
      `## 跨表查询\n当前问题涉及多张表，但平台未配置表间关联关系。若必须跨表，只能用两表中**同名且语义相同的字段**（如 xxx_id）做关联，并在 explanation 中明确写出关联条件；无法确定时优先单表作答。`,
    );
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
  "clarify": null | "如果问题歧义太大导致无法确定口径，用一句话向用户澄清，此时 sql 置空"
}

图表选择规则：
- 时间趋势 → line；类别对比/排名 → bar；占比且类别 ≤ 8 → pie；单个汇总值 → kpi；明细/多列 → table
- 默认按时间或数值倒序排序，排名类问题限制前 10
- 不要使用未在表中出现的字段；不要写 WHERE 1=1 之类的废话
- 列别名使用中文，便于展示`);

  return parts.join("\n\n");
}

export function buildUserPrompt(question: string, history: { role: string; content: string }[]): string {
  if (history.length === 0) return `问题：${question}`;
  const recent = history
    .slice(-4)
    .map((h) => `${h.role === "user" ? "用户" : "助手"}：${h.content.slice(0, 300)}`)
    .join("\n");
  return `对话历史：\n${recent}\n\n当前问题：${question}`;
}
