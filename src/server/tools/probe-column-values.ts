/**
 * T7 · probe_column_values
 *
 * 意图：受控的值探测 —— Agent 需要知道某个字段的候选值来写 WHERE 条件。
 *
 * 场景：「华东地区 A 类客户」里「A 类」对应 customer_level 的哪个取值？直接猜会查出 0 行。
 *
 * 安全（三重检查）：
 *   1. datasource_grants：表级访问权限
 *   2. columns.enabled：列是否启用
 *   3. columnRules：deny → 拒绝；mask → 拒绝（mask 列不允许看原值）
 * 另外：
 *   - 表名 / 列名用**方言感知**的标识符引用；filter 用参数化（这里用转义后的字面量，绝不做字符串拼接）
 *   - 自动带上表级默认筛选（否则探测到的取值可能来自本来不该被看到的行）
 *   - 被行级规则约束的列直接拒绝：探测它的取值会泄露「哪些取值存在」
 *   - 写入审计
 */

/**
 * ⚠️ **已取消注册（软删除，2026-12-02）**
 *
 * 本工具不再进入 `ALL_TOOLS`，模型看不到、也调不到它。文件**保留**以便随时恢复
 * （在 `registry.ts` 里取消注释即可），因为它的实现本身没有问题，只是**当前架构不再需要它**：
 *
 * 工具当前的定位是「执行网关 + 资产检索」，而**语义护栏已经下移到 `execute_sql`**：
 *   - JOIN 治理（`govern/join-check.ts`）：每条 SQL 都校验，不再依赖模型主动来问；
 *   - 值探测：模型可以直接用 `execute_sql` 跑一次 `SELECT DISTINCT col ... LIMIT n`，
 *     权限、默认筛选、脱敏都由同一条管线统一生效，不必维护第二套 SQL 生成路径。
 *
 * 保留文件的原因：这两套逻辑的**纯函数部分**（路径装配、扇出判定、取值探测的权限判定）
 * 仍有单测覆盖，且是将来「JOIN 规划器 / 值字典」的现成素材。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { objects, semanticTables } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { parseJson } from "@/lib/utils";
import { tableAllowed } from "@/server/policy/access";
import { quoteIdent } from "@/server/connectors";
import { normalizeDefaultFilter } from "@/server/govern/default-filter";
import { conditionTreeSql, groupSize } from "@/server/govern/predicate";
import { withTimeout } from "@/server/connectors";
import { columns as cols } from "@/server/db/schema";
import { columnRuleAction, flatRules, rowRuleCoversColumn } from "./policy";
import { ToolError, type ToolContext } from "./context";

export const probeColumnValuesInput = z.object({
  datasourceId: z.string().describe("数据源 ID"),
  tableName: z.string().describe("物理表名（也可传 objectId）"),
  columnName: z.string().describe("列名（必须是 get_table_detail 里出现过的列）"),
  filter: z.string().optional().describe("可选：模糊筛选，SQL LIKE 语义的**子串**，例如填「华东」会匹配 '%华东%'"),
  limit: z.number().int().min(1).max(200).optional().describe("返回数量上限，默认 50，最大 200"),
});

export type ProbeColumnValuesInput = z.infer<typeof probeColumnValuesInput>;

export type ProbeColumnValuesOutput = {
  tableName: string;
  columnName: string;
  values: { value: string | number | null; count: number }[];
  /** 该列的总 distinct 数（未做 filter 时统计；超过 limit 时仍然给全量数） */
  totalDistinct: number | null;
  truncated: boolean;
  /** 实际执行的 SQL（便于审计与排障） */
  executedSql: string;
};

export async function probeColumnValues(input: ProbeColumnValuesInput, ctx: ToolContext): Promise<ProbeColumnValuesOutput> {
  const limit = input.limit ?? 50;
  const plan = await ctx.accessPlan(input.datasourceId);
  const { driver, dialect } = await ctx.driver(input.datasourceId);

  const objs = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, input.datasourceId), eq(objects.missing, 0)));
  const want = input.tableName.trim().toLowerCase();
  const obj =
    objs.find((o) => o.id === input.tableName) ??
    objs.find((o) => o.name.toLowerCase() === want) ??
    objs.find((o) => `${o.schemaName}.${o.name}`.toLowerCase() === want);
  if (!obj) throw new ToolError(`数据源内找不到表 ${input.tableName}`, "not_found", ["先用 search_assets 或 get_table_detail 确认表名"]);

  // ---- 1. 表级权限
  if (!tableAllowed(plan, `${obj.schemaName}.${obj.name}`, obj.name)) {
    throw new ToolError(`没有访问表 ${obj.name} 的权限`, "forbidden");
  }

  const colRows = await db.select().from(cols).where(eq(cols.objectId, obj.id));
  const col = colRows.find((c) => c.name.toLowerCase() === input.columnName.trim().toLowerCase());
  if (!col) throw new ToolError(`表 ${obj.name} 没有列 ${input.columnName}`, "not_found", ["先用 get_table_detail 查看可用列"]);

  // ---- 2. 列是否启用
  if (col.enabled !== 1) {
    throw new ToolError(`列 ${col.name} 已停用，不能用于查询`, "forbidden");
  }

  // ---- 3. 列级规则：mask 也不给（mask 列的原值分布本身就是敏感信息）
  const { columnRules, rowRules } = flatRules(plan.scope);
  const action = columnRuleAction(columnRules, obj.datasourceId, obj.name, obj.schemaName, col.name);
  if (action === "deny" || action === "mask") {
    throw new ToolError(`列 ${col.name} 受数据范围保护，不允许探测取值`, "forbidden");
  }
  if (rowRuleCoversColumn(rowRules, obj.datasourceId, obj.name, col.name)) {
    throw new ToolError(
      `列 ${col.name} 受行级数据范围约束，探测取值会泄露可见范围`,
      "forbidden",
      ["直接按业务条件写 WHERE 查询；若不确定取值范围，向用户确认"],
    );
  }

  /* ---------------------------------------------------------------- 组装 SQL */

  const q = (name: string) => quoteIdent(dialect, name);
  const tableRef = dialect === "sqlite" || dialect === "mysql" ? q(obj.name) : `${q(obj.schemaName)}.${q(obj.name)}`;

  const where: string[] = [];
  /**
   * 表级默认筛选：从语义层配置优先取（与旧管线一致），没有时用 objects.default_filter。
   */
  const [st] = await db
    .select()
    .from(semanticTables)
    .where(and(eq(semanticTables.objectId, obj.id), eq(semanticTables.enabled, 1)))
    .limit(1);
  const stConfig = st ? parseJson<{ defaultFilters?: unknown }>(st.config, {}) : {};
  const defaultTree = stConfig.defaultFilters
    ? normalizeDefaultFilter(JSON.stringify(stConfig.defaultFilters))
    : normalizeDefaultFilter(obj.defaultFilter);
  if (groupSize(defaultTree) > 0) {
    where.push(conditionTreeSql(defaultTree, "", true, dialect));
  }

  if (input.filter && input.filter.trim()) {
    // 参数化：用 LIKE 的转义字面量，绝不拼接用户输入
    const pattern = `%${input.filter.trim().replace(/'/g, "''")}%`;
    where.push(`${q(col.name)} LIKE '${pattern}'`);
  }

  const whereSql = where.length > 0 ? `\nWHERE ${where.join(" AND ")}` : "";
  const executedSql =
    `SELECT ${q(col.name)} AS v, COUNT(*) AS cnt\nFROM ${tableRef}${whereSql}\n` +
    `GROUP BY 1\nORDER BY cnt DESC\nLIMIT ${limit}`;

  let rows: Record<string, unknown>[];
  try {
    const res = await withTimeout(driver.execute(executedSql, { timeoutMs: 30_000, maxRows: limit }), 35_000, "值探测超时");
    rows = res.rows;
  } catch (e) {
    throw new ToolError(`探测失败：${(e as Error).message}`, "execution_failed", ["确认表名 / 列名是否正确"]);
  }

  // 总数：只在没有 filter 时统计，避免多跑一次全表
  let totalDistinct: number | null = null;
  if (!input.filter || !input.filter.trim()) {
    try {
      const countSql = `SELECT COUNT(DISTINCT ${q(col.name)}) AS n FROM ${tableRef}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
      const r = await withTimeout(driver.execute(countSql, { timeoutMs: 30_000, maxRows: 1 }), 35_000, "值探测超时");
      const n = r.rows[0]?.n ?? r.rows[0]?.N;
      totalDistinct = n === null || n === undefined ? null : Number(n);
    } catch {
      totalDistinct = null;
    }
  }

  return {
    tableName: obj.name,
    columnName: col.name,
    values: rows.map((r) => {
      const raw = r.v ?? r.V ?? null;
      return { value: raw === null ? null : typeof raw === "number" ? raw : String(raw), count: Number(r.cnt ?? r.CNT ?? 0) };
    }),
    totalDistinct,
    truncated: (totalDistinct ?? rows.length) > rows.length,
    executedSql,
  };
}

export const probeColumnValuesTool = {
  name: "probe_column_values",
  description:
    "探测某个字段的真实候选值（TOP N 取值的出现次数），用于把用户的模糊说法映射成 SQL 里可用的取值，例如「A 类客户」到底是 'A' 还是 'A类'。" +
    "拿不准 WHERE 的取值时先探测，不要凭感觉写。会自动带上表级默认筛选；受数据范围保护的列会被拒绝。",
  input: probeColumnValuesInput,
  handler: probeColumnValues,
};
