import { db } from "@/server/db";
import { objects, qualityResults } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { getDriver } from "@/server/connectors/pool";
import { qualify } from "@/server/connectors";
import { newId, nowSeconds } from "@/lib/utils";
import type { qualityRules } from "@/server/db/schema";

export type QualityRuleRow = typeof qualityRules.$inferSelect;

export type RuleRunResult = {
  status: "pass" | "fail" | "error";
  metricValue: number | null;
  message: string;
  sql: string;
  durationMs: number;
};

/**
 * 规则执行器：把规则编译成 SQL 并执行，与源库方言保持一致。
 *   completeness → 空值率     uniqueness → 重复行数
 *   validity     → 越界行数   timeliness → 最新数据距今小时数
 *   accuracy     → 自定义条件的不满足行数
 */
export async function runRule(rule: QualityRuleRow): Promise<RuleRunResult> {
  const start = Date.now();
  const src = await getDriver(rule.datasourceId);
  const dialect = src.dialect;
  const [obj] = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, rule.datasourceId), eq(objects.name, rule.tableName)))
    .limit(1);
  const schema = rule.schemaName || obj?.schemaName || "";
  const table = qualify(dialect, schema, rule.tableName);
  const col = rule.columnName ? `"${rule.columnName.replace(/"/g, '""')}"` : "";
  const colN = dialect === "mysql" ? `\`${rule.columnName}\`` : col;

  let sql = "";
  let metric: number | null = null;
  let pass = false;
  let message = "";

  const threshold = rule.threshold;

  switch (rule.type) {
    case "not_null": {
      sql = `SELECT COUNT(*) AS total, SUM(CASE WHEN ${colN} IS NULL OR ${colN} = '' THEN 1 ELSE 0 END) AS bad FROM ${table}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      const total = Number(r.rows[0]?.total ?? 0);
      const bad = Number(r.rows[0]?.bad ?? 0);
      metric = total ? Number(((bad / total) * 100).toFixed(2)) : 0;
      pass = metric <= threshold;
      message = `空值率 ${metric}%（阈值 ≤ ${threshold}%，空值 ${bad} / 共 ${total} 行）`;
      break;
    }
    case "unique": {
      sql = `SELECT COUNT(*) AS total, COUNT(DISTINCT ${colN}) AS distinct_cnt FROM ${table}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      const total = Number(r.rows[0]?.total ?? 0);
      const distinct = Number(r.rows[0]?.distinct_cnt ?? 0);
      metric = total ? Number((((total - distinct) / total) * 100).toFixed(2)) : 0;
      pass = metric <= threshold;
      message = `重复率 ${metric}%（阈值 ≤ ${threshold}%，重复 ${total - distinct} 行）`;
      break;
    }
    case "range": {
      const [min, max] = (rule.expression || "0,0").split(",").map((s) => Number(s.trim()));
      sql = `SELECT SUM(CASE WHEN ${colN} IS NOT NULL AND (${colN} < ${min} OR ${colN} > ${max}) THEN 1 ELSE 0 END) AS bad, COUNT(*) AS total FROM ${table}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      const bad = Number(r.rows[0]?.bad ?? 0);
      const total = Number(r.rows[0]?.total ?? 0);
      metric = bad;
      pass = total === 0 || (bad / total) * 100 <= threshold;
      message = `越界 ${bad} 行（占比 ${total ? ((bad / total) * 100).toFixed(2) : 0}%，允许 ≤ ${threshold}%），期望范围 [${min}, ${max}]`;
      break;
    }
    case "enum": {
      const allowed = (rule.expression || "").split(",").map((s) => s.trim()).filter(Boolean);
      const list = allowed.map((v) => `'${v.replace(/'/g, "''")}'`).join(",");
      sql = `SELECT SUM(CASE WHEN ${colN} IS NOT NULL AND ${colN} NOT IN (${list}) THEN 1 ELSE 0 END) AS bad, COUNT(*) AS total FROM ${table}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      const bad = Number(r.rows[0]?.bad ?? 0);
      const total = Number(r.rows[0]?.total ?? 0);
      metric = bad;
      pass = total === 0 || (bad / total) * 100 <= threshold;
      message = `不在枚举值内 ${bad} 行（允许 ≤ ${threshold}%），合法值：${allowed.join(" / ")}`;
      break;
    }
    case "regex": {
      const pattern = rule.expression || ".*";
      const expr =
        dialect === "clickhouse"
          ? `match(${colN}, '${pattern.replace(/'/g, "''")}')`
          : dialect === "postgres"
            ? `${colN}::text ~ '${pattern.replace(/'/g, "''")}'`
            : `${colN} REGEXP '${pattern.replace(/'/g, "''")}'`;
      sql = `SELECT SUM(CASE WHEN ${colN} IS NOT NULL AND NOT (${expr}) THEN 1 ELSE 0 END) AS bad, COUNT(*) AS total FROM ${table}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      const bad = Number(r.rows[0]?.bad ?? 0);
      const total = Number(r.rows[0]?.total ?? 0);
      metric = bad;
      pass = total === 0 || (bad / total) * 100 <= threshold;
      message = `格式不符 ${bad} 行（允许 ≤ ${threshold}%），正则：${pattern}`;
      break;
    }
    case "freshness": {
      const maxExpr = dialect === "postgres" ? `MAX(${colN})::text` : `MAX(${colN})`;
      sql = `SELECT ${maxExpr} AS max_val FROM ${table}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      const maxVal = r.rows[0]?.max_val;
      const t = maxVal ? Date.parse(String(maxVal)) : NaN;
      const hours = Number.isFinite(t) ? (Date.now() - t) / 3600_000 : NaN;
      metric = Number.isFinite(hours) ? Number(hours.toFixed(1)) : null;
      pass = Number.isFinite(hours) && hours <= threshold;
      message = Number.isFinite(hours)
        ? `最新数据 ${String(maxVal).slice(0, 19)}，距今 ${metric} 小时（阈值 ≤ ${threshold} 小时）`
        : "无法解析时间字段";
      break;
    }
    case "row_count": {
      sql = `SELECT COUNT(*) AS total FROM ${table}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      metric = Number(r.rows[0]?.total ?? 0);
      pass = metric >= threshold;
      message = `行数 ${metric}（阈值 ≥ ${threshold}）`;
      break;
    }
    case "custom": {
      sql = `SELECT COUNT(*) AS bad FROM ${table} WHERE ${rule.expression}`;
      const r = await src.driver.execute(sql, { timeoutMs: 60_000 });
      metric = Number(r.rows[0]?.bad ?? 0);
      pass = metric <= threshold;
      message = `不满足条件 ${metric} 行（阈值 ≤ ${threshold}），条件：${rule.expression}`;
      break;
    }
    default:
      throw new Error(`未知规则类型：${rule.type}`);
  }

  const durationMs = Date.now() - start;
  const result: RuleRunResult = {
    status: pass ? "pass" : "fail",
    metricValue: metric,
    message,
    sql,
    durationMs,
  };

  await db.insert(qualityResults).values({
    id: newId("qrr"),
    ruleId: rule.id,
    status: result.status,
    metricValue: metric,
    message,
    sqlText: sql,
    durationMs,
    runAt: nowSeconds(),
  });
  return result;
}
