/**
 * SQL 安全闸门：智能问数的最后一道防线。
 *
 * 经过 LLM 生成、又被数据范围改写过的 SQL 在真正执行前必须通过：
 *   1. 只允许单条 SELECT / WITH 语句，拒绝分号、注释、DDL/DML 关键字
 *   2. 引用到的表必须在“用户可见表清单”内（防止越权访问其他表）
 *   3. 不允许访问系统库
 *   4. 自动补 LIMIT，防止全表扫描拖垮源库
 */
import type { Dialect } from "@/server/connectors";
import { referencedTables, stripStrings } from "@/server/policy/scope";

export type GuardScope = {
  allowedTables: { schema: string; name: string }[];
  /** 被治理人员取消勾选的字段：即使模型自行引用也要拦截 */
  blockedColumns?: string[];
};

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|rename|replace|merge|call|execute|exec|attach|detach|vacuum|copy|into\s+outfile|load\s+data|set\s+|unlock|lock\s+tables)\b/i;
const SYSTEM_SCHEMAS = /\b(system|information_schema|pg_catalog|mysql|performance_schema|sys|sqlite_master)\s*\./i;

export type GuardResult = { ok: true; sql: string; warnings: string[] } | { ok: false; reason: string };

export function guardSql(rawSql: string, dialect: Dialect, scope: GuardScope, maxRows = 1000): GuardResult {
  let sql = rawSql.trim();
  if (!sql) return { ok: false, reason: "SQL 为空" };

  // 去掉 markdown 代码块
  sql = sql.replace(/^```(?:sql)?/i, "").replace(/```$/, "").trim();
  if (sql.endsWith(";")) sql = sql.slice(0, -1).trim();

  const bare = stripStrings(sql).replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  if (bare.includes(";")) return { ok: false, reason: "只允许单条 SQL 语句" };
  if (!/^(select|with)\b/i.test(bare)) return { ok: false, reason: "只允许 SELECT 查询" };
  const hits = bare.match(FORBIDDEN);
  if (hits) return { ok: false, reason: `SQL 含禁止的关键字：${hits[0].toUpperCase()}` };
  if (SYSTEM_SCHEMAS.test(bare)) return { ok: false, reason: "禁止访问系统库" };

  // 表级权限校验（防止模型写到授权范围外的表）
  const allowed = new Set<string>();
  for (const t of scope.allowedTables) {
    allowed.add(t.name.toLowerCase());
    allowed.add(`${t.schema}.${t.name}`.toLowerCase());
  }
  const unknown = referencedTables(sql).filter((t) => {
    const key = t.toLowerCase();
    if (allowed.has(key)) return false;
    // CTE 名称（WITH xxx AS）视作合法
    return !new RegExp(`\\b${escapeRe(key)}\\s+as\\s*\\(`, "i").test(bare);
  });
  if (unknown.length > 0 && allowed.size > 0) {
    return { ok: false, reason: `查询引用了未授权的表：${unknown.join(", ")}` };
  }

  // 未启用字段：SQL 中一旦出现即拦截，避免模型绕过上下文自行引用
  if (scope.blockedColumns && scope.blockedColumns.length > 0) {
    const hit = scope.blockedColumns.find((col) =>
      new RegExp(String.raw`(?<![\w.\x60"])` + col.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`(?![\w\x60"])`, "i").test(bare),
    );
    if (hit) return { ok: false, reason: `字段 ${hit} 未启用，不允许参与查询` };
  }

  const warnings: string[] = [];
  // 自动补 LIMIT
  const hasLimit = /\blimit\s+\d+/i.test(bare);
  if (!hasLimit) {
    const dialectLimit = dialect === "clickhouse" ? `LIMIT ${maxRows}` : `LIMIT ${maxRows}`;
    sql = `${sql}\n${dialectLimit}`;
    warnings.push(`已自动追加 ${dialectLimit} 防止结果过大`);
  }
  return { ok: true, sql, warnings };
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
