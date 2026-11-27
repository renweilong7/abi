/**
 * 数据范围（Row / Column Level Security）与表级默认筛选的**执行前改写**
 *
 * 用户的问数与预览在真正执行前都会经过这里：
 *   1. 行级：把 scope 中的 RowRule 编译成 WHERE 条件注入到最终 SQL
 *   2. 列级：mask → 用占位符替换引用；deny → 引用直接报错
 *   3. 表级默认筛选（objects.default_filter）：只要引用了配置了默认筛选的表，
 *      就把条件补进**该表所在的最内层查询块**
 *
 * 所有改写都发生在 SQL 执行前，且对用户可见（右侧“权限信息”面板会展示生效范围）。
 *
 * ## 为什么按「表引用」注入，而不是拼在最外层 WHERE
 *
 * 旧实现只在最外层 WHERE 上拼条件、用 `findAlias` 全局搜别名前缀，有两个缺陷：
 *   - 只在子查询里出现的表（`WHERE x IN (SELECT id FROM fact_orders)`）根本不会被过滤；
 *   - 与外层同名的别名（子查询里也有 `o`）会被错误地引到外层。
 * 更要紧的是语义：行级过滤必须先缩小行集再参与计算。拼在最外层时，
 * `SELECT COUNT(*) FROM fact_orders WHERE amount > 100` 这类查询会先算错再过滤。
 *
 * 所以两条规则统一成：**哪张表命中，就把条件注入哪张表所在的查询块**。
 * 默认筛选顺带还要求「不在 HAVING / JOIN ON 里碰运气，必须在聚合之前生效」。
 */
import type { RowRule, ColumnRule } from "@/server/db/schema";
import type { Dialect } from "@/server/connectors";
import { qualifyColumn } from "@/server/connectors";
import { conditionTreeSql, isGroup, leavesOf, literalSql, predicateSql, type Predicate, type PredicateGroup } from "@/server/govern/predicate";

export type EffectiveScope = {
  roles: string[];
  scopes: { id: string; name: string; rowRules: RowRule[]; columnRules: ColumnRule[] }[];
};

export type AppliedFilters = {
  column: string;
  operator: RowRule["operator"];
  values: string[];
  /** 规则来源：数据范围名称，或「默认筛选」 */
  scopeName: string;
  /** 注入到哪个表引用（如 fact_orders / o） */
  table?: string;
  /** 注入的 SQL 片段 */
  sql?: string;
};

export type AppliedMasks = { column: string; action: "mask" | "deny"; scopeName: string };

const MASK_LITERAL: Record<Dialect, string> = {
  clickhouse: "'******'",
  mysql: "'******'",
  postgres: "'******'",
  sqlite: "'******'",
};

/** 从 SQL 文本中粗略识别涉及的表（FROM / JOIN 后的标识符） */
export function referencedTables(sql: string): string[] {
  const names = new Set<string>();
  const re = /\b(?:from|join)\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*))?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) {
    const raw = m[1].replace(/["`\[\]]/g, "").replace(/\s+/g, "");
    names.add(raw);
    const parts = raw.split(".");
    names.add(parts[parts.length - 1]);
  }
  return Array.from(names);
}

function ruleMatchesTable(ruleTable: string, tables: string[]): boolean {
  if (ruleTable === "*") return true;
  const t = ruleTable.toLowerCase();
  return tables.some((x) => {
    const xl = x.toLowerCase();
    return xl === t || xl.endsWith("." + t);
  });
}

export type RewriteResult = {
  sql: string;
  filters: AppliedFilters[];
  masks: AppliedMasks[];
  blocked: string[];
  /** 实际补进去的表级默认筛选（无默认筛选时为空） */
  enforced: AppliedFilters[];
};

/* ================================================================ 表级默认筛选 */

/** 引擎 / 计算层产出的虚拟表：不是物理表，不参与注入 */
const VIRTUAL_TABLES = new Set(["w"]);
/** 这些名字在 SQL 里出现时，不当作「物理表引用」注入 */
const SQL_KEYWORDS = new Set([
  "select", "from", "where", "join", "left", "right", "inner", "outer", "full", "cross", "on",
  "using", "and", "or", "not", "in", "exists", "union", "all", "group", "order", "by", "having",
  "limit", "offset", "with", "as", "case", "when", "then", "else", "end", "null", "values",
  "distinct", "lateral", "qualify", "settings", "format", "prewhere", "final", "array", "unnest",
]);

export type DefaultFilterSpec = {
  schema: string;
  name: string;
  /** 条件树（AND / OR / NOT + 括号）；数组形态等价于全部 AND */
  predicates: PredicateGroup | Predicate[];
};

/** 建索引：`schema.table` 与裸表名（小写）都可查 */
export function buildDefaultFilterIndex(list: DefaultFilterSpec[]): Map<string, DefaultFilterSpec> {
  const map = new Map<string, DefaultFilterSpec>();
  for (const f of list) {
    if (leavesOfGroup(f.predicates).length === 0) continue;
    map.set(f.name.toLowerCase(), f);
    if (f.schema) map.set(`${f.schema}.${f.name}`.toLowerCase(), f);
  }
  return map;
}

export function hasDefaultFilters(index: Map<string, DefaultFilterSpec> | undefined): boolean {
  return Boolean(index && index.size > 0);
}

/** 该表引用（可能带库/引号）是否命中某条默认筛选；`w` 这类虚拟表永远不命中 */
function lookupDefaultFilter(
  index: Map<string, DefaultFilterSpec>,
  raw: string,
): { spec: DefaultFilterSpec; key: string } | null {
  const clean = raw.replace(/["`\[\]]/g, "").trim().toLowerCase();
  if (!clean || VIRTUAL_TABLES.has(clean)) return null;
  const hit = index.get(clean) ?? index.get(clean.split(".").pop() ?? clean);
  return hit ? { spec: hit, key: clean } : null;
}

/** 加上默认筛选之后，这个表引用换成什么 —— `(SELECT * FROM "t" WHERE …) x` */
function scopedTableExpr(raw: string, explicitAlias: string, f: DefaultFilterSpec, dialect: Dialect): string {
  return `(SELECT * FROM ${raw} WHERE ${filterSql(f, dialect)})${explicitAlias ? ` ${explicitAlias}` : ""}`;
}

/** 默认筛选 → SQL 片段（不带别名，用于包进子查询） */
export function filterSql(f: DefaultFilterSpec, dialect: Dialect): string {
  const tree = toTree(f.predicates);
  const sql = conditionTreeSql(tree, "", true, dialect);
  // 含 OR / NOT 的复合条件整体加括号：子查询里可能还有别的条件与之相邻，
  // 不括起来时 `a OR b AND c` 的优先级会让「默认筛选」的语义在拼接处被改变。
  return hasMixed(tree) ? `(${sql})` : sql;
}

/** 条件树里是否有 OR / NOT（有就需要整体加括号） */
function hasMixed(tree: PredicateGroup): boolean {
  return tree.items.some((item) => {
    // 分组自身的连接符（与前一项是 OR）同样需要整体加括号
    const mixedHere = item.link === "or" || item.link === "not";
    return isGroup(item) ? mixedHere || hasMixed(item) : mixedHere;
  });
}

/** 数组形态归一成树 */
function toTree(p: PredicateGroup | Predicate[]): PredicateGroup {
  return Array.isArray(p) ? { items: p } : p;
}

/** 取全部叶子（判定「是否已带条件」用） */
function leavesOfGroup(p: PredicateGroup | Predicate[]): Predicate[] {
  return toTree(p).items.flatMap(leavesOf);
}

/** 改写后为这张表引用起的别名：原来有别名就沿用，否则用表名（与外层引用保持一致） */
function aliasForRef(ref: TableRef, spec: DefaultFilterSpec): string {
  if (ref.hasAlias) return ref.alias;
  return ref.raw.replace(/["`\[\]]/g, "").split(".").pop() ?? spec.name;
}

type TableRef = {
  /** 原始文本（含引号与库名） */
  raw: string;
  /** start：引用在 SQL 中的起点 */
  start: number;
  /** end：引用 + 别名结束的位置 */
  end: number;
  /** SQL 里实际使用的范围名：有别名用别名，否则是表名（不带库名） */
  alias: string;
  /** 是否显式写了别名（`FROM t x`）；没写时引用就是这张表本身 */
  hasAlias: boolean;
  /** FROM / JOIN / ， 等引导词的位置：从这里做替换 */
  leadStart: number;
};

/**
 * 扫描 FROM / JOIN / 逗号列表后面的表引用。
 *
 * 只做「足够好」的解析：跳过字符串、注释、带引号的标识符，识别
 *   表名 / 库.表名 / 子查询 / 表函数 / CTE 名 / AS 别名
 * 复杂的 LATERAL、TABLE(…) 之类不在覆盖范围内（宁可漏，不能把 SQL 改坏）。
 */
export function scanFromTables(sql: string): TableRef[] {
  // 标识符取**原文**（带引号的库名/表名要原样保留，才匹配得到目录里的名字）；
  // 关键字/注释的位置取自 stripCode 的同长文本，两者下标一一对应。
  const code = stripCode(sql);
  const out: TableRef[] = [];
  const lead = /\b(from|join)\b\s*|,/gi;
  let m: RegExpExecArray | null;
  while ((m = lead.exec(code))) {
    const leadStart = m.index;
    let i = m.index + m[0].length;
    const skipWs = () => {
      while (i < sql.length && /\s/.test(sql[i])) i++;
    };
    skipWs();
    // LATERAL / ONLY 之类的修饰词
    const mod = /^(lateral|only)\b\s*/i.exec(sql.slice(i));
    if (mod) {
      i += mod[0].length;
      skipWs();
    }
    const start = i;
    if (sql[i] === "(") continue; // 子查询：其内部会作为独立的 FROM 被扫到

    // 标识符：`a` / "a" / [a] / 裸名
    const ident = /^(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_][\w$]*)/;
    const first = ident.exec(sql.slice(i));
    if (!first) continue;
    let raw = first[0];
    i += raw.length;
    // 库名/表名：点号后面可能还有一层（最多识别两层）
    for (let depth = 0; depth < 2; depth++) {
      const save = i;
      skipWs();
      if (sql[i] !== ".") {
        i = save;
        break;
      }
      i++;
      skipWs();
      const nxt = ident.exec(sql.slice(i));
      if (!nxt) break;
      raw += "." + nxt[0];
      i += nxt[0].length;
    }
    const bare = raw.replace(/["`\[\]]/g, "").toLowerCase();
    if (SQL_KEYWORDS.has(bare) || !bare) continue;

    // 别名
    let alias = "";
    let hasAlias = false;
    const after = /^(\s*(?:as\s+)?)([A-Za-z_][\w$]*|"(?:[^"]|"")*")/i.exec(sql.slice(i));
    if (after) {
      const candidate = after[2].replace(/"/g, "");
      const isAs = /^\s*as\s*$/i.test(after[1]);
      const reserved = SQL_KEYWORDS.has(candidate.toLowerCase()) && !isAs;
      if (!reserved) {
        alias = candidate;
        hasAlias = true;
        i += after[0].length;
      }
    }
    const scopeName = alias || bare.split(".").pop()!;
    // FROM x, y 里的逗号：只在 FROM 列表内有效（粗判：前面最近的关键字是 FROM 且没有 WHERE/ON）
    if (m[0].trim() === "," && !inFromList(code, leadStart)) continue;
    out.push({ raw, start, end: i, alias: scopeName, hasAlias, leadStart });
  }
  return out;
}

/** 位置 pos 是否落在某个顶层的 FROM 列表里（用于逗号连接的多表） */
function inFromList(code: string, pos: number): boolean {
  // 从 pos 往回找最近的 from / 其它子句关键字
  const before = code.slice(0, pos);
  const lastFrom = Math.max(before.search(/\bfrom\b\s[^,]*$/i) >= 0 ? before.toLowerCase().lastIndexOf("from") : -1, -1);
  if (lastFrom < 0) return false;
  const between = stripCode(before.slice(lastFrom + 4));
  return !/\b(?:where|group\s+by|having|order\s+by|limit|union|select|on|using|set|values)\b/i.test(between);
}

/** 收集本层声明的 CTE 名（`WITH x AS (…)`、`… , y AS (…)`） */
export function cteNames(sql: string): Set<string> {
  const code = stripCode(sql);
  const names = new Set<string>();
  const re = /(\bwith\s+(?:recursive\s+)?|,\s*)([A-Za-z_][\w$]*|"(?:[^"]|"")*")\s+as\s*(?:not\s+)?(?:materialized\s*)?\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) names.add(m[2].replace(/"/g, "").toLowerCase());
  return names;
}

/** 把字符串字面量、注释、带引号标识符替换成等长空白（保留括号与位置） */
export function stripCode(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") {
          j++;
          break;
        } else j++;
      }
      out += "'" + " ".repeat(Math.max(0, j - i - 2)) + "'";
      i = j;
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === close && sql[j + 1] === close && ch !== "[") j += 2;
        else if (sql[j] === close) {
          j++;
          break;
        } else j++;
      }
      out += ch + " ".repeat(Math.max(0, j - i - 2)) + close;
      i = j;
      continue;
    }
    if (ch === "-" && next === "-") {
      const e = sql.indexOf("\n", i);
      const end = e === -1 ? sql.length : e;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const e = sql.indexOf("*/", i + 2);
      const end = e === -1 ? sql.length : e + 2;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 该列在 SQL 中是否**已经带有条件**（用于幂等：模型照提示写对了 / 上一轮已包过一层）。
 *
 * 判定不区分引用形态：`status` / `o.status` / `"fact_orders"."status"` 都算。
 * 为什么不要求「必须带本表别名」：我们自己的改写产物是
 *   `(SELECT * FROM t WHERE "status" = 'paid') t` —— 子查询里列是**裸写**的，
 * 若要求带限定符，就会把它再包一次，子查询无限套娃。
 *
 * 代价是「别的表的同名列恰好也带了条件」时可能误判为已有条件。为避免这种情况，
 * 只有**单表查询块**才按裸列名认；多表 JOIN 时必须带限定符才认。
 */
export function mentionsColumn(sql: string, tableName: string, alias: string, column: string, hasAlias = true, singleTable = true): boolean {
  /**
   * 抹掉字符串字面量之后再判断：`WHERE note = 'status = paid'` 不能被当成「已经有这个条件了」。
   * stripStrings 会把字面量替换成空格，所以「值」部分不会干扰列名匹配。
   */
  const code = stripStrings(sql);
  const col = escapeRe(column);

  /** 列名本身：可带引号（"status" / `status`），也可不带 */
  const colToken = `(?:(?:"${col}"|\\x60${col}\\x60)|${col})`;

  // 1) 带限定：`o.status` / `"fact_orders"."status"`（`a.b` 之后裸写 `b.status` 也算）
  const quals = new Set<string>();
  const names = hasAlias ? [alias, tableName] : [tableName];
  for (const n of [...names, ...names.map((x) => x.split(".").pop() ?? "")]) {
    const bare = n.replace(/[^\w$]/g, "");
    if (bare) quals.add(bare);
  }
  if (quals.size > 0) {
    const qualPattern = [...quals].map(escapeRe).join("|");
    const qualified = new RegExp(`(?<![\\w$])(?:${qualPattern})\\s*\\.\\s*${colToken}(?![\\w$])`, "i");
    if (qualified.test(code)) return true;
  }

  /**
   * 2) 不带限定：`WHERE "status" = 'paid'`。
   *    只有**单表查询块**才把裸列名归给这张表（多表 JOIN 时归属不确定，宁可多包一层也不漏筛选）。
   *
   *    判定要求「列名后面紧跟比较符」，而不是单纯出现列名：
   *    否则 `SELECT status FROM (SELECT * FROM t WHERE status = 'paid') t` 这种
   *    「列名在投影里、条件在子查询里」的情况会被误判成「外层已经带了条件」。
   */
  if (!singleTable) return false;
  // 只看 FROM 之后的列引用：FROM 之前的 `SELECT status` 是投影，不是条件
  const fromAt = code.toLowerCase().lastIndexOf("from");
  const body = fromAt >= 0 ? code.slice(fromAt) : code;
  const colRe = new RegExp(`(?<![\\w$."\\x60])["\\x60]?${col}["\\x60]?(?![\\w$"\\x60])`, "gi");
  const cmpRe = /^\s*(?:[=!<>]|>=|<=|<>|\bIN\b|\bNOT\s+IN\b|\bIS\b|\bBETWEEN\b|\bLIKE\b)/i;
  let m: RegExpExecArray | null;
  while ((m = colRe.exec(body))) {
    // 后面紧跟 `(` 之类说明是子查询/函数名，不是条件
    if (cmpRe.test(body.slice(m.index + m[0].length))) return true;
  }
  return false;
}

/**
 * 对 SQL 强制应用表级默认筛选：所有 FROM / JOIN 到「配置了默认筛选」的表引用，
 * 改写成 `(SELECT * FROM t WHERE …) 原别名`。
 *
 * - 幂等：该表已经带了条件（模型照提示写对了 / 上一轮已包过）就跳过
 * - 只认物理表：CTE 名与宽表 `w` 不算
 * - 由内向外：每轮改写最内层的查询块，条件因此落在**最靠近该表**的那一层
 *   （聚合 / 子查询之前生效，而不是等算完再过滤）
 * - 收敛保护：某一轮没有任何改写就立刻停止，绝不无限套娃
 */
export function enforceDefaultFilters(
  sql: string,
  index: Map<string, DefaultFilterSpec> | undefined,
  dialect: Dialect,
): { sql: string; enforced: { table: string; sql: string }[] } {
  if (!index || index.size === 0) return { sql, enforced: [] };

  const enforced: { table: string; sql: string }[] = [];
  let out = sql;
  for (let guard = 0; guard < 50; guard++) {
    const scope = innermostScope(out, index);
    if (!scope) break;
    const before = enforced.length;
    const next = rewriteScope(out, scope, index, dialect, enforced);
    // 本轮没有任何改写（判定为「已带条件」）或产物与原文相同：收敛
    if (next === out || enforced.length === before) break;
    out = next;
  }
  return { sql: out, enforced };
}

/**
 * 找最内层「引用了需要默认筛选的表、且还没带上条件」的查询块。
 *
 * 一个查询块 = 一对括号之间（或整条 SQL 的顶层）。只认含 SELECT 的括号，
 * 所以 `IN (...)`、函数参数这些不会被误当成查询块。
 */
function innermostScope(
  sql: string,
  index: Map<string, DefaultFilterSpec>,
): { from: number; to: number } | null {
  const code = stripCode(sql);
  const pairs: { from: number; to: number }[] = [];
  const stack: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "(") stack.push(i);
    else if (code[i] === ")") {
      const from = stack.pop();
      if (from !== undefined) pairs.push({ from: from + 1, to: i });
    }
  }
  // 括号越窄越内层：小的先处理
  pairs.sort((a, b) => a.to - a.from - (b.to - b.from));
  for (const p of pairs) {
    const text = sql.slice(p.from, p.to);
    if (!/\bselect\b/i.test(stripCode(text))) continue;
    if (missingFilters(text, index).length > 0) return p;
  }
  return missingFilters(sql, index).length > 0 ? { from: 0, to: sql.length } : null;
}

/** 这个查询块里「引用了、但还没带上默认筛选」的表引用 */
function missingFilters(
  scopeText: string,
  index: Map<string, DefaultFilterSpec>,
): { ref: TableRef; spec: DefaultFilterSpec }[] {
  /**
   * 只看本块的**直接**表引用：扫描到子查询（`(…)`）里的表一律不算 ——
   * 子查询是独立的查询块，会由 `innermostScope` 自己挑出来处理。
   * 不这么拆的话，外层会因为「子查询里的表还没带条件」被反复改写，最终套娃。
   */
  const ctes = cteNames(scopeText);
  const refs = scanFromTables(scopeText).filter((r) => !ctes.has(bareName(r.raw)) && !insideSubquery(scopeText, r.start));
  /**
   * 裸列名能否归属到这张表：只有**本块里只有这一张物理表**时才可以。
   * 注意用「物理表去重后的数量」判断，不能用引用数：同一张表的两个别名（自关联）也算一张表，
   * 否则 `o1`/`o2` 会互相把对方的裸列条件当成「已经有条件了」。
   */
  const singleTable = new Set(refs.map((r) => bareName(r.raw))).size <= 1;
  const out: { ref: TableRef; spec: DefaultFilterSpec }[] = [];
  for (const ref of refs) {
    const hit = lookupDefaultFilter(index, ref.raw);
    if (!hit) continue;
    const leaves = leavesOfGroup(hit.spec.predicates);
    if (leaves.every((p) => mentionsColumn(scopeText, hit.spec.name, ref.alias, p.column, ref.hasAlias, singleTable))) continue;
    out.push({ ref, spec: hit.spec });
  }
  return out;
}

/**
 * 改写某个查询块里的表引用（同一个块内从后往前替换，保证下标不互相影响）。
 *
 * **在整条 SQL 上原地替换**，不先切片再拼回去：切片拼接一旦边界算错，
 * SQL 会被悄悄改坏，而「是否已带条件」的判定又永远不会命中 —— 表现为无限套娃。
 */
function rewriteScope(
  full: string,
  scope: { from: number; to: number },
  index: Map<string, DefaultFilterSpec>,
  dialect: Dialect,
  enforced: { table: string; sql: string }[],
): string {
  const text = full.slice(scope.from, scope.to);
  const targets = missingFilters(text, index).sort((x, y) => y.ref.start - x.ref.start);
  let out = full;
  for (const { ref, spec } of targets) {
    const start = scope.from + ref.start;
    const end = Math.min(scope.from + ref.end, full.length);
    // 一律给子查询起别名（原引用没别名时用表名），外层引用照旧可用
    const alias = aliasForRef(ref, spec);
    out = out.slice(0, start) + scopedTableExpr(ref.raw, alias, spec, dialect) + out.slice(end);
    enforced.push({
      table: `${spec.name}${ref.hasAlias ? `（${alias}）` : ""}`,
      // 带别名渲染：判断「是否已带条件」用的是限定列名，展示也应带上别名才看得懂
      sql: conditionTreeSql(toTree(spec.predicates), alias, true, dialect),
    });
  }
  return out;
}

/**
 * 位置 pos 是否落在某个**括号子查询**里（而不是顶层的 FROM / JOIN）。
 *
 * 判断依据：从 pos 往回扫，遇到左括号就把深度 +1、右括号 -1；
 * 深度为正说明前方还有没闭合的括号，即处在子查询内部。
 * 字符串与注释已由 stripCode 抹平，不受其中括号干扰。
 */
function insideSubquery(sql: string, pos: number): boolean {
  const code = stripCode(sql);
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) return true;
      depth--;
    }
  }
  return false;
}

/** 表引用 → 裸名（小写、去引号、去库名） */
function bareName(raw: string): string {
  const clean = raw.replace(/["`\[\]]/g, "").toLowerCase();
  return clean.split(".").pop() ?? clean;
}

/**
 * 一句话说明这条 SQL 里哪些表带着默认筛选 —— 给 prompt / 轨迹用。
 */
export function summarizeDefaultFilters(list: { name: string; sql: string }[]): string {
  return list.map((f) => `${f.name}: ${f.sql}`).join("；");
}

/* ================================================================ 行级 / 列级 */

export type RewriteOptions = {
  /** 表级默认筛选：按 schema.table / 裸表名索引 */
  defaultFilters?: Map<string, DefaultFilterSpec>;
};

/**
 * 对最终 SQL 应用行级过滤 + 表级默认筛选（只处理最外层 WHERE / LIMIT，不做子查询级改写）
 */
export function applyRowRules(
  dialect: Dialect,
  sql: string,
  scope: EffectiveScope,
  datasourceId: string,
  options: RewriteOptions = {},
): RewriteResult {
  const filters: AppliedFilters[] = [];
  const masks: AppliedMasks[] = [];
  const blocked: string[] = [];
  const tables = referencedTables(sql);

  // ---- 列级：deny 优先
  for (const s of scope.scopes) {
    for (const r of s.columnRules) {
      if (r.datasourceId !== datasourceId) continue;
      if (!ruleMatchesTable(r.table, tables)) continue;
      const colRe = new RegExp(`(?<![\\w."\`])((?:[\\w"]+\\.)?)"?\`?${escapeRe(r.column)}"?\`?(?![\\w"])`, "gi");
      if (!colRe.test(sql)) continue;
      if (r.action === "deny") {
        blocked.push(`${r.column}（${s.name}）`);
      } else {
        masks.push({ column: r.column, action: "mask", scopeName: s.name });
      }
    }
  }

  // ---- 行级：同一个列的多个规则先取并集，再与其他列取交集
  const byColumn = new Map<string, { rule: RowRule; scopeName: string }[]>();
  for (const s of scope.scopes) {
    for (const r of s.rowRules) {
      if (r.datasourceId !== datasourceId) continue;
      if (!ruleMatchesTable(r.table, tables)) continue;
      const colRe = new RegExp(`(?<![\\w."\`])((?:[\\w"]+\\.)?)"?\`?${escapeRe(r.column)}"?\`?(?![\\w"])`, "i");
      if (!colRe.test(sql)) continue;
      const key = r.column.toLowerCase();
      if (!byColumn.has(key)) byColumn.set(key, []);
      byColumn.get(key)!.push({ rule: r, scopeName: s.name });
    }
  }

  /** 与旧实现保持一致：行级过滤的字面量**一律加引号**（即使值是数字），便于和已有 SQL 逐字对照 */
  const quoted = (v: string) => `'${String(v).replace(/'/g, "''")}'`;

  const whereParts: string[] = [];
  for (const [, group] of byColumn) {
    const orParts: string[] = [];
    for (const { rule, scopeName } of group) {
      const alias = findAlias(sql, rule.column);
      const col = qualifyColumn(rule.column, alias);
      let expr: string;
      if (rule.operator === "eq") {
        expr = `${col} = ${quoted(rule.values[0] ?? "")}`;
        filters.push({ column: col, operator: "eq", values: [rule.values[0] ?? ""], scopeName, sql: expr });
      } else if (rule.operator === "like") {
        expr = `${col} LIKE ${quoted(rule.values[0] ?? "")}`;
        filters.push({ column: col, operator: "like", values: [rule.values[0] ?? ""], scopeName, sql: expr });
      } else {
        // 值为空表示「不限制」（例如管理员角色共享同一规则集时不加过滤）
        if (rule.values.length === 0) continue;
        const list = rule.values.map(quoted).join(", ");
        expr = rule.operator === "in" ? `${col} IN (${list})` : `${col} NOT IN (${list})`;
        filters.push({ column: col, operator: rule.operator, values: rule.values, scopeName, sql: expr });
      }
      orParts.push(expr);
    }
    if (orParts.length === 1) whereParts.push(orParts[0]);
    else if (orParts.length > 1) whereParts.push(`(${orParts.join(" OR ")})`);
  }

  let out = sql;
  if (whereParts.length > 0) {
    out = injectWhere(out, whereParts.join(" AND "));
  }
  if (masks.length > 0) {
    for (const m of masks) {
      const colRe = new RegExp(`(?<![\\w."\`])"?(?:[\\w"]+\\.)?"?${escapeRe(m.column)}"?(?![\\w"])`, "gi");
      let count = 0;
      out = out.replace(colRe, (match, offset: number) => {
        // 只遮蔽 SELECT 列清单中的第一次引用；WHERE / GROUP BY 中的过滤列保持原样
        const before = out.slice(0, offset);
        if (/\b(?:where|group\s+by|having|order\s+by)\b/i.test(stripStrings(before))) return match;
        if (count++ > 0) return match;
        return `${MASK_LITERAL[dialect]} AS "${m.column}"`;
      });
    }
  }

  // ---- 表级默认筛选：按表引用注入到最内层查询块
  const enforced: AppliedFilters[] = [];
  const df = options.defaultFilters;
  if (df && df.size > 0) {
    const r = enforceDefaultFilters(out, df, dialect);
    out = r.sql;
    for (const e of r.enforced) {
      enforced.push({ column: e.table, operator: "in", values: [], scopeName: "默认筛选", table: e.table, sql: e.sql });
    }
  }

  return { sql: out, filters, masks, blocked, enforced };
}

/** 在最后一个顶层 ORDER BY / LIMIT 之前插入 WHERE */
/**
 * 把权限条件合入最外层查询：
 *   - 已有 WHERE：只把 WHERE 的条件部分（到 GROUP BY / ORDER BY / LIMIT 之前）整体括起来再 AND
 *   - 无 WHERE：插在 GROUP BY / ORDER BY / LIMIT 之前
 */
export function injectWhere(sql: string, condition: string): string {
  const whereIdx = findTopLevel(sql, /\bwhere\b\s/i);
  if (whereIdx >= 0) {
    const tailIdx = findTopLevel(sql.slice(whereIdx), /\b(?:group\s+by|having|order\s+by|limit|union)\b/i);
    const head = sql.slice(0, whereIdx);
    const body = sql.slice(whereIdx + 5, tailIdx >= 0 ? whereIdx + tailIdx : sql.length);
    const tail = tailIdx >= 0 ? "\n" + sql.slice(whereIdx + tailIdx) : "";
    return `${head}WHERE (${body.trim()}) AND ${condition}${tail}`;
  }
  const idx = findTopLevel(sql, /\b(?:group\s+by|having|order\s+by|limit|union)\b/i);
  if (idx >= 0) {
    return `${sql.slice(0, idx).trimEnd()}\nWHERE ${condition}\n${sql.slice(idx)}`;
  }
  return `${sql.trimEnd()}\nWHERE ${condition}`;
}


/** 找到字符串字面量之外、括号深度 0 处首次出现 pattern 的位置 */
export function findTopLevel(sql: string, pattern: RegExp): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      if (ch === quote) {
        if (sql[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) {
      const rest = sql.slice(i);
      const m = pattern.exec(rest);
      if (m && m.index === 0) return i;
    }
  }
  return -1;
}

/** 找出某字段在 SQL 中使用的别名（`o.customer_id` → o）；未加前缀时返回 undefined */
export function findAlias(sql: string, column: string): string | undefined {
  const re = new RegExp(String.raw`([A-Za-z_][\w$]*)\.` + '"?' + escapeRe(column) + '"?' + String.raw`(?!\w)`);
  const m = sql.match(re);
  return m ? m[1] : undefined;
}

/**
 * 抹掉字符串字面量（保留长度）以便做关键字扫描。
 * 注意：双引号在 SQL 里是标识符，不能当字符串处理，否则整段 SQL 会被吃掉。
 */
export function stripStrings(sql: string): string {
  // 注意：不能保留首尾的单引号！`'` 与 `"` 在 JS 正则里是**普通字符**，
  // 但当它们成对出现在 pattern 里（如 `[\w."\x60]` 之外被别处拼进来）时极易造成
  // 「看起来合法、实际匹配不到」的怪问题（曾经踩过：`(?<![\w."])` 里的 `"` 把后续条件吞了）。
  // 这里只抹掉内容、保留长度，两端也替换成空格。
  return sql.replace(/'(?:[^']|'')*'/g, (m) => " ".repeat(m.length));
}

export function readRules(raw: { rowRules: string; columnRules: string }) {
  return {
    rowRules: parseJsonRules<RowRule>(raw.rowRules),
    columnRules: parseJsonRules<ColumnRule>(raw.columnRules),
  };
}

function parseJsonRules<T>(raw: string): T[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}
