/**
 * SQL 安全闸门：智能问数的最后一道防线。
 *
 * 经过 LLM 生成、又被数据范围改写过的 SQL 在真正执行前必须通过：
 *   1. 只允许单条 SELECT / WITH 语句，拒绝分号、注释、DDL/DML 关键字
 *   2. 引用到的表必须在“用户可见表清单”内（防止越权访问其他表）
 *   3. 不允许访问系统库
 *   4. 不允许引用「已停用」字段，且按 **表名.列名** 精确匹配（设计文档 §4.2 S3）
 *   5. 自动补 LIMIT，防止全表扫描拖垮源库
 */
import type { Dialect } from "@/server/connectors";
import { referencedTables, scanFromTables, stripStrings } from "@/server/policy/scope";
import { parseSql, supportsAst } from "./ast";

/**
 * 被禁用的字段。
 *
 * 修复（设计文档 §4.2 S3）：旧实现只拿**裸列名**做全局匹配 ——
 * `orders.status` 被禁用会连带误杀 `dim_status.status`；
 * 更糟的是反向问题：一张完全无关的表上恰好有同名列，只要它没被召回就拦不住。
 *
 * 现在改成二元组 `表名.列名`：只有「被禁用的那张表上的那一列」被引用时才拦截。
 * 为兼容既有调用方，仍接受裸列名，但此时按「该列名在**任何**表上被禁用」处理
 * （更强的约束，宁可多拦）。
 */
export type GuardScope = {
  allowedTables: { schema: string; name: string }[];
  /**
   * 额外放行的 schema 前缀（默认不放行任何前缀）。
   *
   * 唯一的用途是结果工作区：`execute_sql` 在闸门**之前**（步骤 ②.5）已经
   * 把 `abi://<runId>` 解析并校验过注册表，到闸门这里只剩 `run_cache."<runId>"`。
   * 那些表不在业务白名单里，不放行就会被误判成越权。
   *
   * **这不是「跳过校验」**：放行的是前缀，而进入这里的每个结果表引用都已通过
   * `resolveRunMeta`（存在 + 归属 + 状态 + 过期）。
   */
  allowSchemaPrefixes?: string[];
  /** 被治理人员取消勾选的字段：`表名.列名`（也接受 `schema.表名.列名`），或裸列名 */
  blockedColumns?: string[];
};

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|rename|replace|merge|call|execute|exec|attach|detach|vacuum|copy|into\s+outfile|load\s+data|set\s+|unlock|lock\s+tables)\b/i;
const SYSTEM_SCHEMAS = /\b(system|information_schema|pg_catalog|mysql|performance_schema|sys|sqlite_master)\s*\./i;

export type GuardResult = { ok: true; sql: string; warnings: string[] } | { ok: false; reason: string };

/** 一个被禁用的字段：table 为空表示「任何表上的该列都禁用」 */
type BlockedSpec = { table: string; column: string };

function parseBlocked(list: string[]): BlockedSpec[] {
  const out: BlockedSpec[] = [];
  for (const raw of list) {
    const item = (raw ?? "").trim();
    if (!item) continue;
    const dot = item.lastIndexOf(".");
    if (dot > 0) {
      // 取最后一层表名：schema.table.column → table
      const path = item.slice(0, dot);
      const table = path.split(".").pop() ?? path;
      out.push({ table: table.replace(/["`\[\]]/g, "").toLowerCase(), column: item.slice(dot + 1).replace(/["`\[\]]/g, "") });
    } else {
      out.push({ table: "", column: item.replace(/["`\[\]]/g, "") });
    }
  }
  return out;
}

/**
 * FROM / JOIN 扫描得到的「表 → 别名」映射。
 * 引用列时两种限定符都可能出现：`o.status`（别名）与 `fact_orders.status`（表名），都要认。
 */
function tableAliases(sql: string): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const ref of scanFromTables(sql)) {
    const bare = ref.raw.replace(/["`\[\]]/g, "").toLowerCase().split(".").pop() ?? "";
    if (!bare) continue;
    const set = map.get(bare) ?? new Set<string>();
    set.add(ref.alias.toLowerCase());
    map.set(bare, set);
  }
  return map;
}

/**
 * 该列是否被引用且命中禁用规则。
 *
 * 判定口径：
 *   - `o.col`：`o` 是某张被禁用的表的别名 / 表名 → 命中
 *   - `col`（裸写）：只有查询里**只引用了一张表**、且该表被禁用时才命中 ——
 *     多表 JOIN 时裸列名归属不确定，交给「出错让 Agent 改」而不是误杀无关表
 */
function findBlockedColumn(sql: string, bare: string, specs: BlockedSpec[]): string | null {
  if (specs.length === 0) return null;
  const aliases = tableAliases(sql);
  const tableCount = aliases.size;

  for (const spec of specs) {
    const colRe = `(?<![\\w$"\\x60])["\\x60]?${escapeRe(spec.column)}["\\x60]?(?![\\w$"\\x60])`;

    if (spec.table) {
      const quals = aliases.get(spec.table);
      if (!quals || quals.size === 0) continue;
      // 带限定：o.col / fact_orders.col
      const qualPattern = [...quals].map(escapeRe).join("|");
      if (new RegExp(`(?<![\\w$])(?:${qualPattern})\\s*\\.\\s*${colRe}`, "i").test(bare)) {
        return `${spec.table}.${spec.column}`;
      }
      // 裸写且全查询只有这一张表
      if (tableCount <= 1 && new RegExp(colRe, "i").test(bare)) {
        return `${spec.table}.${spec.column}`;
      }
    } else if (new RegExp(colRe, "i").test(bare)) {
      return spec.column;
    }
  }
  return null;
}

export function guardSql(rawSql: string, dialect: Dialect, scope: GuardScope, maxRows = 1000): GuardResult {
  let sql = rawSql.trim();
  if (!sql) return { ok: false, reason: "SQL 为空" };

  // 去掉 markdown 代码块
  sql = sql.replace(/^```(?:sql)?/i, "").replace(/```$/, "").trim();
  if (sql.endsWith(";")) sql = sql.slice(0, -1).trim();

  const bare = stripStrings(sql).replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  if (bare.includes(";")) return { ok: false, reason: "只允许单条 SQL 语句" };

  /**
   * 语句类型：能解析成 AST 时以 AST 为准（`WITH … UPDATE` 这类靠 `^select|with` 判不出来的写法
   * 会被正则放行）；解析失败（ClickHouse / 罕见语法）回退到原有正则判断。
   */
  const ast = supportsAst(dialect) ? parseSql(sql, dialect) : null;
  if (ast) {
    if (ast.type !== "select") return { ok: false, reason: `只允许 SELECT 查询（实际是 ${ast.type.toUpperCase()}）` };
  } else if (!/^(select|with)\b/i.test(bare)) {
    return { ok: false, reason: "只允许 SELECT 查询" };
  }

  const hits = bare.match(FORBIDDEN);
  if (hits) return { ok: false, reason: `SQL 含禁止的关键字：${hits[0].toUpperCase()}` };
  if (SYSTEM_SCHEMAS.test(bare)) return { ok: false, reason: "禁止访问系统库" };

  // 表级权限校验（防止模型写到授权范围外的表）
  const allowed = new Set<string>();
  for (const t of scope.allowedTables) {
    allowed.add(t.name.toLowerCase());
    allowed.add(`${t.schema}.${t.name}`.toLowerCase());
  }
  /**
   * 没有任何可见表时**一律拒绝**（曾经这里是 `allowed.size > 0` 才校验，
   * 于是「没有授权 = 不校验」：未获授权的账号反而能查任意表）。
   * 对「没有表可访问的用户」来说，任何涉及物理表的查询都是越权。
   * 纯常量查询（`SELECT 1`）不引用物理表，仍然放行。
   */
  /**
   * CTE 名优先从 AST 拿（能正确区分「CTE 叫 t」与「真有一张表叫 t」）；
   * 拿不到时退回「`xxx AS (`」这条正则。
   */
  const cteNames = ast ? ast.ctes : null;
  const prefixes = (scope.allowSchemaPrefixes ?? []).map((p) => `${p.toLowerCase()}.`);
  /**
   * `referencedTables()` 对 `run_cache."run_x"` 会**同时**返回 `run_cache.run_x` 与裸名 `run_x`
   * （它对带 schema 的引用一向两种都返回，便于调用方按任意口径匹配）。
   * 前缀放行只能认出带前缀的那条，裸名那条会被判成未授权（实测踩过）。
   * 所以这里把「带前缀引用的裸名部分」也视为已放行 —— 裸名本身不构成越权：
   * 真正决定能不能读的是 ②.5 已做完的注册表校验。
   */
  const bareAllowed = new Set<string>();
  for (const t of referencedTables(sql)) {
    const key = t.toLowerCase();
    for (const p of prefixes) {
      if (key.startsWith(p)) bareAllowed.add(key.slice(p.length));
    }
  }
  const unknown = referencedTables(sql).filter((t) => {
    const key = t.toLowerCase();
    if (allowed.has(key)) return false;
    // 结果表：前缀放行（注册表校验在 ②.5 已做完）
    if (prefixes.some((p) => key.startsWith(p))) return false;
    if (bareAllowed.has(key)) return false;
    if (cteNames) return !cteNames.has(key.split(".").pop() ?? key);
    // CTE 名称（WITH xxx AS）视作合法
    return !new RegExp(`\\b${escapeRe(key)}\\s+as\\s*\\(`, "i").test(bare);
  });
  if (unknown.length > 0) {
    if (allowed.size === 0) {
      return { ok: false, reason: `当前账号没有任何可访问的表，拒绝查询：${unknown.join(", ")}` };
    }
    return { ok: false, reason: `查询引用了未授权的表：${unknown.join(", ")}` };
  }

  // 未启用字段：按「表.列」二元组精确拦截（§4.2 S3）
  if (scope.blockedColumns && scope.blockedColumns.length > 0) {
    const specs = parseBlocked(scope.blockedColumns);
    const hit = findBlockedColumn(sql, bare, specs);
    if (hit) return { ok: false, reason: `字段 ${hit} 未启用，不允许参与查询` };
  }

  const warnings: string[] = [];
  /**
   * 自动补 LIMIT。
   * AST 可用时看**顶层** limit 节点：正则会被子查询里的 `LIMIT` 骗过去，
   * 于是外层全表扫描却不追加 LIMIT —— 这正是原来最危险的一类漏判。
   *
   * ## 为什么补的是 maxRows + 1 而不是 maxRows（多取一行的探针）
   *
   * `execute_sql` 的约定是：驱动取 `maxRows + 1` 行，多出来的那一行说明「原库还有更多」，
   * 据此把 `isComplete` 置 false。如果这里补的 LIMIT 恰好等于 maxRows，
   * 驱动**永远拿不到第 maxRows + 1 行**，于是 `isComplete` 恒为 true ——
   * 实测：99 万行的表被自动补 `LIMIT 1000` 后报告「已取全」，`TRUNCATED_SOURCE` 语义护栏、
   * 结果卡片的「已截断」、导出的「实际行数更多」提示全部失效。
   *
   * 所以平台自己补的探针必须是 `maxRows + 1`：多取的那一行由 `execute_sql` 丢掉并置 `isComplete=false`。
   * 模型/用户**显式写的** LIMIT 不受影响（那是明确意图，不是探测）。
   */
  const hasLimit = ast ? ast.hasLimit : /\blimit\s+\d+/i.test(bare);
  if (!hasLimit) {
    const dialectLimit = dialect === "clickhouse" ? `LIMIT ${maxRows + 1}` : `LIMIT ${maxRows + 1}`;
    sql = `${sql}\n${dialectLimit}`;
    warnings.push(`已自动追加 ${dialectLimit}（探测用：多取 1 行判断原库是否还有更多）防止结果过大`);
  }
  return { ok: true, sql, warnings };
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
