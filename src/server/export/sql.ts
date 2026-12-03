/**
 * 导出 · SQL 层（纯函数，不连任何数据库）
 *
 * 导出执行的是**台账里记下的 `export_sql`**（execute_sql 在 ④⑤⑥ 之后、补探针 LIMIT 之前存下的那一版）。
 * 它已经过全部安全决策（表权限 / 行级过滤 / 列级脱敏 / 表级默认筛选），所以导出侧唯一要动的地方是：
 *
 *   ① 找到**外层**的 LIMIT 并换掉（探针 1000 → 导出上限）
 *   ② 没有 LIMIT 就补一个
 *   ③ 有 OFFSET 就不动（模型明确要了偏移，替他改会让导出的行与看到的不一致）
 *
 * 为什么不用字符串替换：`execute_sql` 会产生子查询里带 LIMIT 的 SQL
 * （`WHERE x IN (SELECT … LIMIT 100)`），粗粒度正则会把里面那个换成导出上限，
 * 于是导出的是另一份数据。这里只认**括号深度 0** 的 LIMIT。
 *
 * 万一找不到，就**整体包一层**：`SELECT * FROM ( 原SQL ) AS _abi_export LIMIT n` ——
 * 语义等价，且无论原 SQL 里有什么都是一个确定的界。导出层永远不重写别的子句，
 * 所以它**不是第二条权限链**，只是“让同一条已校验 SQL 多吐一点数据”。
 */

/** 导出上限：单次导出的最大行数（实际达到就在文件末尾写 `__ABI_EXPORT_LIMIT_REACHED__`） */
export const EXPORT_MAX_ROWS = 200_000;

/** 文件末尾的截断标记（CSV 里单独一行、只有一列，Excel 打开也不会错位） */
export const EXPORT_LIMIT_REACHED_MARKER = "__ABI_EXPORT_LIMIT_REACHED__";

export type SqlDialect = "postgres" | "mysql" | "sqlite" | "clickhouse";

/**
 * 把 SQL 里的字符串 / 注释 / 引号标识符抹成等长空白，**下标与原文一一对应**。
 *
 * 为什么连双引号标识符也抹：`SELECT "LIMIT" FROM t` 里的 "LIMIT" 不是关键字，
 * 但一个带引号的别名可能是任意文字。全部抹掉后再扫，永远只会命中真正的关键字。
 */
export function maskLiteralText(sql: string, dialect: SqlDialect): string {
  const out: string[] = [];
  const n = sql.length;
  const backslashEscapes = dialect === "mysql";
  let i = 0;

  // 保留换行、其余抹成空格：长度与行号都不变，报错定位仍然可用
  const keep = (ch: string) => out.push(ch === "\n" ? "\n" : " ");

  while (i < n) {
    const ch = sql[i]!;

    // 单引号字符串（'' 与 \' 两种转义）
    if (ch === "'") {
      keep(ch);
      i++;
      while (i < n) {
        const c = sql[i]!;
        if (backslashEscapes && c === "\\" && i + 1 < n) {
          keep(c);
          keep(sql[i + 1]!);
          i += 2;
          continue;
        }
        if (c === "'") {
          if (sql[i + 1] === "'") {
            keep(c);
            keep(sql[i + 1]!);
            i += 2;
            continue;
          }
          keep(c);
          i++;
          break;
        }
        keep(c);
        i++;
      }
      continue;
    }

    // 引号标识符：PG / SQLite / ClickHouse 用 "..."，MySQL 用 `...`（双引号在 MySQL 里是字符串）
    const isIdentQuote = ch === '"' || (dialect === "mysql" && ch === "`");
    if (isIdentQuote) {
      keep(ch);
      i++;
      while (i < n) {
        const c = sql[i]!;
        if (c === ch) {
          if (sql[i + 1] === ch) {
            keep(c);
            keep(sql[i + 1]!);
            i += 2;
            continue;
          }
          keep(c);
          i++;
          break;
        }
        keep(c);
        i++;
      }
      continue;
    }

    // 行注释
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") {
        keep(sql[i]!);
        i++;
      }
      continue;
    }
    // 块注释
    if (ch === "/" && sql[i + 1] === "*") {
      keep(ch);
      keep(sql[i + 1]!);
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) {
        keep(sql[i]!);
        i++;
      }
      if (i < n) {
        keep("*");
        keep("/");
        i += 2;
      }
      continue;
    }

    out.push(ch);
    i++;
  }
  return out.join("");
}

type LimitHit = { start: number; end: number; value: number };

/**
 * 找**深度 0** 的顶层 LIMIT，返回它的起止（只覆盖 `LIMIT` 关键字到数字，不含 OFFSET）。
 *
 * 只看括号深度 0：`WHERE x IN (SELECT … LIMIT 100)` 里的 LIMIT 深度 ≥1，不会被命中。
 * 后面必须跟 `数字 + `，以及 `,` / `OFFSET` / 结尾 / `)` / `;`，
 * 这样 `LIMIT` 出现在标识符里（`unlimited`）或别名里（`AS limit`）都不会误判。
 */
export function findTopLevelLimit(sql: string, dialect: SqlDialect): LimitHit | null {
  const masked = maskLiteralText(sql, dialect);
  let depth = 0;
  let hit: LimitHit | null = null;

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]!;
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (ch !== "L" && ch !== "l") continue;

    // 词边界：前面不能是标识符字符
    const prev = i > 0 ? masked[i - 1]! : "";
    if (/[A-Za-z0-9_$]/.test(prev)) continue;
    if (masked.slice(i, i + 5).toUpperCase() !== "LIMIT") continue;
    const after = masked[i + 5];
    if (after === undefined || !/\s/.test(after)) continue;

    const m = /^\s+(\d+)\s*(?:,|;|\)|$|OFFSET\b)/i.exec(masked.slice(i + 5));
    if (!m) continue;
    const numStart = i + 5 + m[0].indexOf(m[1]!);
    hit = { start: i, end: numStart + m[1]!.length, value: Number(m[1]) };
    // 继续扫：多个顶层 LIMIT 不合法，取最后一个（更靠近结尾的那个才是外层真正生效的写法）
  }
  return hit;
}

/** 顶层是否带 OFFSET（`LIMIT n OFFSET m` 或 MySQL 的 `LIMIT m, n`）：有就不动它的 SQL */
export function hasTopLevelOffset(sql: string, dialect: SqlDialect): boolean {
  const hit = findTopLevelLimit(sql, dialect);
  if (!hit) return false;
  const masked = maskLiteralText(sql, dialect);
  const tail = masked.slice(hit.start);
  if (/^\s*limit\s+\d+\s*,/i.test(tail)) return true;
  return /\bOFFSET\b/i.test(tail) || /\bFETCH\s+(FIRST|NEXT)\s+\d+/i.test(tail);
}

/**
 * 生成导出用的 SQL。
 *
 * @param probeRows 探测 LIMIT —— `execute_sql` 自己追加的那个探针值（`maxRows`，默认 1000）。
 *                  顶层 LIMIT 正好等于它，说明就是探针，换成导出上限。
 * @param limit     导出上限（默认 `EXPORT_MAX_ROWS`）。与「文件的界」取同一个数，
 *                  两者不一致时截断标记会在错误的位置出现。
 *
 * 换了 / 没换的三条规则：
 *   1. 顶层 LIMIT == probeRows（探针）→ 换成 limit
 *   2. 顶层 LIMIT < probeRows（模型/用户自己写的更小上限）→ **不动**，那是明确意图
 *   3. 顶层带 OFFSET → 不动（改了起点就不再是「同一份结果」）
 */
export function buildExportSql(
  sql: string,
  dialect: SqlDialect,
  limit: number = EXPORT_MAX_ROWS,
  probeRows = 1_000,
): string {
  const trimmed = sql.trim().replace(/;\s*$/, "");
  if (!trimmed) return trimmed;

  const hit = findTopLevelLimit(trimmed, dialect);
  // 模型自己带了 OFFSET：不动它（改了起点就不再是“同一份结果”）
  if (hasTopLevelOffset(trimmed, dialect)) return trimmed;

  if (hit) {
    if (hit.value === probeRows) {
      return `${trimmed.slice(0, hit.start)}LIMIT ${limit}${trimmed.slice(hit.end)}`;
    }
    // 不是探针：模型明确写的上限（哪怕比探针大、比导出上限小），原样保留
    return trimmed;
  }

  // 找不到顶层 LIMIT：整体包一层（语义等价，且是确定的界）
  return `SELECT * FROM (\n${trimmed}\n) AS _abi_export\nLIMIT ${limit}`;
}

const AGGREGATE_FN =
  /\b(count|sum|avg|min|max|any|anyIf|avgIf|avgOrNull|countIf|sumIf|uniq|uniqExact|quantile|quantiles|median|stddev|stddevPop|stddevSamp|varPop|varSamp|groupArray|groupUniqArray|topK|argMax|argMin)\s*\(/i;

/**
 * 判断一条 SQL 是否「聚合查询」（有 `GROUP BY`，或有聚合函数）。
 *
 * **只用于给出提醒**（「这是汇总结论，不是逐行明细」），不参与任何拦截 ——
 * 用户可能就是想导出一份汇总表，只是需要知道自己拿到的是什么。
 */
export function looksAggregated(sql: string, dialect: SqlDialect): boolean {
  const masked = maskLiteralText(sql, dialect);
  if (/\bgroup\s+by\b/i.test(masked)) return true;
  return AGGREGATE_FN.test(masked);
}
