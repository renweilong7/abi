/**
 * SQL AST 层（`node-sql-parser`）
 *
 * ## 为什么要有这一层
 *
 * `execute_sql` 管线里的表名扫描、CTE 识别、关键字检测、LIMIT 判断原先都靠正则与字符串替换。
 * 正则的典型失效：字符串/注释里出现 `FROM`、表名与关键字粘连、逗号连接、方言特有语法。
 * 这些地方改用 AST 后可以确定性地回答「有哪些表引用」「有没有 LIMIT」「是不是 DML」。
 *
 * ## 为什么是「可解析则用 AST，否则回退」
 *
 * 四种方言里 ClickHouse 没有 JS 解析器，PG 的合法变体也比解析器语法广（实测「JOIN + 逗号连接」
 * 这种写法会解析失败）。所以这里**只提供能力，不强制**：上层拿到 null 就继续走原有正则路径。
 * 宁可慢一点、旧一点，也不能因为解析器认不出一个合法查询就把用户挡住。
 *
 * ## 方言映射
 *
 * ClickHouse 不提供 AST（返回 null，调用方回退）；
 * PG / MySQL / SQLite 分别映射到解析器的 Postgresql / MySQL / Sqlite。
 */
import pkg from "node-sql-parser";
import type { Dialect } from "@/server/connectors";

const { Parser } = pkg as unknown as {
  Parser: new () => {
    astify: (sql: string, opt?: unknown) => unknown;
    sqlify: (ast: unknown, opt?: unknown) => string;
  };
};

/** 单例：Parser 构造开销不小，且内部无可变状态 */
let parser: InstanceType<typeof Parser> | null = null;
function getParser() {
  if (!parser) parser = new Parser();
  return parser;
}

const DB_NAME: Record<Exclude<Dialect, "clickhouse">, string> = {
  postgres: "Postgresql",
  mysql: "MySQL",
  sqlite: "Sqlite",
};

/** 一次 SQL 里出现过的表引用 */
export type AstTableRef = {
  /** 物理表名（不带库/schema） */
  table: string;
  /** 库 / schema（SQL 里写了的） */
  db: string | null;
  /** SQL 里用的范围名：有别名用别名，否则用表名 */
  alias: string;
  /** 是否来自 JOIN（用来区分「逗号连接」和真正的 JOIN） */
  viaJoin: boolean;
};

export type ParsedSql = {
  /** 语句类型（select / update / delete / insert …） */
  type: string;
  /** 全部表引用（含子查询里的） */
  tables: AstTableRef[];
  /** CTE 名称（小写） */
  ctes: Set<string>;
  /** 顶层是否带 LIMIT */
  hasLimit: boolean;
};

/**
 * 解析 SQL。**解析失败一律返回 null**（调用方回退到正则路径），不抛异常。
 *
 * @param dialect ClickHouse 恒返回 null
 */
export function parseSql(sql: string, dialect: Dialect): ParsedSql | null {
  if (dialect === "clickhouse") return null;
  let ast: unknown;
  try {
    ast = getParser().astify(sql, { database: DB_NAME[dialect] });
  } catch {
    return null;
  }
  try {
    const parsed = summarize(ast as Record<string, unknown>, dialect);
    /**
     * 完整性自检：**解析器可能悄悄丢表**。
     *
     * 实测 `FROM a JOIN b ON a.x = b.x, c` 里表 `c` 会被吞进 ON 表达式，`from` 里根本没有它。
     * 如果拿这份 AST 去做权限校验，就会漏掉未授权表 —— 那是越权漏洞，比用正则更危险。
     * 所以这里用独立的词法兜底比对：FROM/JOIN 后面出现的表引用数量不能少于 AST 报出来的。
     * 对不上就整体判为「解析失败」，让调用方回退到正则路径。
     */
    if (!tablesLookComplete(sql, parsed)) return null;
    return parsed;
  } catch {
    // 结构不是预期的形状（解析器版本差异 / 少见语法）→ 当作解析失败
    return null;
  }
}

/**
 * 用词法兜底核对 AST 是否漏表。
 *
 * 检查方向只有一个：**AST 报出的物理表 ⊇ 词法看到的表引用**。
 * 词法会多认（CTE 名、逗号列表），所以 CTE 名一律排除；但只要词法看到一张 AST 没有的表，
 * 就说明解析器丢表了，这份 AST 不能用来做权限判断。
 *
 * 词法要点（都是踩过的坑）：
 *   - 表引用可以是 `"schema"."table"` 这种引号路径，不能只取第一段；
 *   - FROM 列表里的逗号连接 `FROM a JOIN b ON …, c` 也要算。
 */
function tablesLookComplete(sql: string, parsed: ParsedSql): boolean {
  const astTables = new Set(parsed.tables.map((t) => t.table.toLowerCase()));
  const code = sql
    .replace(/'(?:[^']|'')*'/g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");

  /**
   * 用 String.raw 写正则：普通模板里 `\.` 会先被字符串转义吃掉一个反斜杠，
   * 最后变成「任意字符」，于是 `"public"."fact_orders"` 只会匹配到 `"public"`（踩过）。
   */
  const IDENT = String.raw`"(?:[^"]|"")*"|` + "`[^`]*`" + String.raw`|\[[^\]]*\]|[A-Za-z_][\w$]*`;
  const PATH = String.raw`${IDENT}(?:\s*\.\s*${IDENT})*`;
  const re = new RegExp(String.raw`(?:from|join)\s+(${PATH})|,\s*(${PATH})`, "gi");

  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    const raw = m[1] ?? m[2];
    if (!raw) continue;
    const parts = raw.split(/\s*\.\s*/).map((x) => x.replace(/["`\[\]]/g, "").toLowerCase());
    // 只取最后一段做表名比对（与 resolveTable 的口径一致）
    const bare = parts[parts.length - 1];
    if (!bare) continue;
    if (parsed.ctes.has(bare)) continue;
    if (astTables.has(bare)) continue;
    // 逗号后面可能是 SELECT 列表里的表达式（`SELECT a, b FROM t`），
    // 只在前方最近的关键字属于 FROM 列表时才当作表引用。
    if (m[2] && !looksLikeTableInFromList(code, m.index)) continue;
    return false;
  }
  return true;
}

/**
 * 逗号位置是否落在 FROM 列表里。
 *
 * 不能把 `ON` / `JOIN` 当结束标记：`FROM a JOIN b ON a.x = b.x, c` 里的逗号虽然在 ON 之后，
 * 语义上 `c` 仍然是 FROM 列表里的一张表（正是解析器会漏掉的那种写法）。
 * 真正结束 FROM 列表的是 WHERE / GROUP BY / HAVING / ORDER BY / LIMIT / UNION。
 */
function looksLikeTableInFromList(code: string, pos: number): boolean {
  const before = code.slice(0, pos).toLowerCase();
  const lastFrom = before.lastIndexOf("from");
  if (lastFrom < 0) return false;
  const between = before.slice(lastFrom + 4);
  return !/\b(where|group\s+by|having|order\s+by|limit|union|intersect|except)\b/.test(between);
}

/* ---------------------------------------------------------------- AST 遍历 */

/** 深度遍历：找出所有 from / with 节点（不区分语句层级） */
function walk(node: unknown, visit: (n: Record<string, unknown>) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  const obj = node as Record<string, unknown>;
  visit(obj);
  for (const key of Object.keys(obj)) walk(obj[key], visit);
}

function summarize(ast: Record<string, unknown>, _dialect: Dialect): ParsedSql {
  const tables: AstTableRef[] = [];
  const ctes = new Set<string>();

  walk(ast, (n) => {
    // CTE：with: [{ name: { value: 't' }, stmt: {...} }]
    if (Array.isArray(n.with)) {
      for (const w of n.with as Record<string, unknown>[]) {
        const name = w?.name as { value?: string } | undefined;
        if (name?.value) ctes.add(String(name.value).toLowerCase());
      }
    }
    // 表引用：from: [{ db, table, as, join }]
    if (Array.isArray(n.from)) {
      for (const f of n.from as Record<string, unknown>[]) {
        // 子查询：{ expr: {...}, as: 'x' } —— 内部会被递归扫到，这里跳过本层
        if (typeof f?.table !== "string") continue;
        const table = f.table;
        const alias = typeof f.as === "string" && f.as ? f.as : table;
        tables.push({
          table,
          db: typeof f.db === "string" && f.db ? f.db : null,
          alias,
          viaJoin: typeof f.join === "string" && f.join.length > 0,
        });
      }
    }
  });

  return {
    type: String(ast.type ?? "unknown").toLowerCase(),
    tables,
    ctes,
    hasLimit: hasTopLevelLimit(ast),
  };
}

/**
 * 顶层是否带 LIMIT。
 *
 * 只看顶层：子查询里的 LIMIT 不能防止「外层全表扫描」，闸门据此补 LIMIT 才有意义。
 */
function hasTopLevelLimit(ast: Record<string, unknown>): boolean {
  const limit = ast.limit as { value?: unknown[] } | null | undefined;
  return Array.isArray(limit?.value) && limit.value.length > 0;
}

/** 该方言是否支持 AST（用于上层决定要不要走这条路） */
export function supportsAst(dialect: Dialect): boolean {
  return dialect !== "clickhouse";
}

/* ---------------------------------------------------------------- 查询块树 */

/**
 * 一个查询块：SQL 里「一个 SELECT 主体」。
 *
 * UNION / UNION ALL 的每一支是**独立的查询块**（而不是一对括号）—— 这正是原先
 * 「查询块 = 括号对」模型失效的地方：UNION 的两支不共享括号，按括号找只能找到顶层那一个，
 * 于是第二支的行级过滤被整支跳过。
 */
export type QueryBlock = {
  /** 在树中的稳定路径（用于回写到源文本）：root / root.next / root.from[0] */
  path: string;
  /** 本块的表引用（本层，不含子查询内部） */
  tables: AstTableRef[];
  /** 本块是本层第几个 UNION 分支（0 = 首个） */
  branchIndex: number;
  /** 子块：FROM 里的子查询、以及 UNION 的后续分支 */
  children: QueryBlock[];
};

/** 从 AST 抽出全部查询块（只读，不改写） */
export function queryBlocks(sql: string, dialect: Dialect): QueryBlock[] | null {
  if (dialect === "clickhouse") return null;
  let ast: Record<string, unknown>;
  try {
    ast = getParser().astify(sql, { database: DB_NAME[dialect] }) as Record<string, unknown>;
  } catch {
    return null;
  }
  // 完整性自检：与 parseSql 同一套标准
  const parsed = (() => {
    try {
      return summarize(ast, dialect);
    } catch {
      return null;
    }
  })();
  if (!parsed || !tablesLookComplete(sql, parsed)) return null;

  const out: QueryBlock[] = [];
  collectBlocks(ast, "root", out);
  return out;
}

/**
 * 递归收集查询块。
 *
 * 两条链都要走：
 *   1. `from[].expr`：FROM 里的子查询（每个都是一个独立查询块）
 *   2. `_next`：UNION 的后续分支
 * `with[].stmt` 是 CTE 的定义体，同样是查询块，但要按 CTE 名区分，单独处理。
 */
function collectBlocks(node: any, path: string, out: QueryBlock[]) {
  if (!node || typeof node !== "object") return;
  const block: QueryBlock = { path, tables: [], branchIndex: 0, children: [] };

  for (const f of (node.from ?? []) as any[]) {
    if (typeof f?.table === "string") {
      block.tables.push({
        table: f.table,
        db: typeof f.db === "string" && f.db ? f.db : null,
        alias: typeof f.as === "string" && f.as ? f.as : f.table,
        viaJoin: typeof f.join === "string" && f.join.length > 0,
      });
    } else if (f?.expr) {
      // FROM 里的子查询：递归成子块
      const childPath = `${path}.from[${block.children.length}]`;
      collectBlocks(f.expr, childPath, out);
      block.children.push({ path: childPath } as QueryBlock);
    }
  }
  out.push(block);

  // UNION 后续分支
  if (node._next) {
    const p = `${path}.next`;
    collectBlocks(node._next, p, out);
  }
}

/* ---------------------------------------------------------------- AST 改写原语 */

/**
 * 用 AST 把「每个表引用」替换成带过滤条件的子查询，再序列化回 SQL。
 *
 * ## 为什么改写要基于 AST
 *
 * 在字符串上算下标再替换，必须自己回答「这个表引用属于哪个查询块」「原别名是什么」，
 * 这正是 UNION 支被漏掉、别名被顶替的根源。AST 里 `from[].as` 是确定的。
 *
 * ## 必须知道的节点形态（踩过）
 *
 * 子查询在 AST 里是 `{ prefix, expr: { tableList, columnList, ast, parentheses }, as, join?, on? }`
 * —— **真实内容在 `expr.ast` 里，不在 `expr` 上**。直接改 `expr.where` 无效（会被静默丢弃），
 * 必须改 `expr.ast.where`。`sqlify` 的 `lt()` 会先展开 `ast` 再渲染，所以改对了就能生效。
 *
 * @returns null 表示这个方言/这条 SQL 走不了 AST（调用方回退到字符串改写）
 */
export function rewriteTableRefs(
  sql: string,
  dialect: Dialect,
  env: {
    /**
     * 给定一条表引用，返回它的替身 SQL；null 表示这条引用不改写。
     * `alias` 是替身必须沿用的别名（有别名用原别名，否则用表名）。
     */
    wrap: (ref: AstTableRef, alias: string) => string | null;
  },
): string | null {
  if (dialect === "clickhouse") return null;
  let ast: Record<string, unknown>;
  try {
    ast = getParser().astify(sql, { database: DB_NAME[dialect] }) as Record<string, unknown>;
  } catch {
    return null;
  }
  const parsed = (() => {
    try {
      return summarize(ast, dialect);
    } catch {
      return null;
    }
  })();
  if (!parsed || !tablesLookComplete(sql, parsed)) return null;

  let changed = false;
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (Array.isArray(node.from)) {
      node.from = node.from.map((f: any) => {
        if (typeof f?.table !== "string") {
          // FROM 里的子查询：继续深入
          if (f?.expr?.ast) visit(f.expr.ast);
          return f;
        }
        const ref: AstTableRef = {
          table: f.table,
          db: typeof f.db === "string" && f.db ? f.db : null,
          alias: typeof f.as === "string" && f.as ? f.as : f.table,
          viaJoin: typeof f.join === "string" && f.join.length > 0,
        };
        const alias = ref.alias;
        const injected = env.wrap(ref, alias);
        if (!injected) return f;
        changed = true;
        // 用「解析器自己产出的子查询节点」当模板：手工拼结构极易漏字段（into / limit / parentheses）
        const tpl: any = getParser().astify(`SELECT * FROM (${injected}) ${quoteIdentFor(dialect, alias)}`, {
          database: DB_NAME[dialect],
        });
        const wrapped = tpl.from[0];
        // 保留原 JOIN 信息（LEFT JOIN / ON 条件都挂在这个节点上）
        if (f.join) wrapped.join = f.join;
        if (f.on) wrapped.on = f.on;
        return wrapped;
      });
    }
    if (node._next) visit(node._next);
  };
  visit(ast);
  if (!changed) return sql;

  try {
    const out = getParser().sqlify(ast, { database: DB_NAME[dialect] }) as string;
    // 自检：产物必须还能解析，否则宁可不改
    getParser().astify(out, { database: DB_NAME[dialect] });
    return out;
  } catch {
    return null;
  }
}

/** 按方言给标识符加引号（别名用） */
function quoteIdentFor(dialect: Dialect, name: string): string {
  if (dialect === "mysql") return "`" + name.replace(/`/g, "``") + "`";
  return '"' + name.replace(/"/g, '""') + '"';
}

/* ---------------------------------------------------------------- 行级改写（AST 版） */

/** 条件比较类的 operator */
const CMP_OPS = new Set(["=", "!=", "<>", ">", "<", ">=", "<=", "IN", "NOT IN", "IS", "IS NOT", "LIKE", "NOT LIKE", "BETWEEN", "REGEXP", "GLOB"]);

export type AstColRef = { table: string | null; column: string };

/** 列名（column_ref 的 column 可能是字符串或嵌套表达式） */
export function refColumnName(n: any): string | null {
  if (!n || n.type !== "column_ref") return null;
  const c = n.column;
  const v = typeof c === "object" ? (c?.expr?.value ?? "") : c;
  const s = String(v ?? "").toLowerCase();
  return s || null;
}

/** 通用遍历（跳过 ast 字段，避免把子查询内容当本层节点重复处理） */
export function walkAst(node: any, fn: (n: any) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((x) => walkAst(x, fn));
    return;
  }
  fn(node);
  for (const k of Object.keys(node)) if (k !== "ast") walkAst(node[k], fn);
}

/**
 * 某个查询块里出现的全部列引用（本层，不深入子查询）。
 * @param block AST 的查询块节点（一个 select 主体）
 */
export function columnsInBlock(block: any): AstColRef[] {
  const out: AstColRef[] = [];
  const visit = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      n.forEach(visit);
      return;
    }
    // FROM 里的子查询是独立块，本层不看
    if (Array.isArray(n.from)) {
      for (const f of n.from) {
        if (typeof f?.table !== "string" && f?.expr?.ast) continue;
        if (typeof f?.table !== "string") continue;
      }
      n.from.forEach((f: any) => {
        if (typeof f.table === "string" && f.on) visit(f.on);
      });
      for (const k of Object.keys(n)) {
        if (k === "from") continue;
        if (k === "_next") continue;
        visit(n[k]);
      }
      return;
    }
    if (n.type === "column_ref") {
      const col = refColumnName(n);
      if (col) out.push({ table: n.table ? String(n.table).toLowerCase() : null, column: col });
      return;
    }
    for (const k of Object.keys(n)) if (k !== "ast") visit(n[k]);
  };
  visit(block);
  return out;
}

/**
 * 块里是否已带「某列 ± 某组值」的条件（幂等判定）。
 *
 * 取代 `rowRuleHolds` 的正则扫描 —— 后者要抹字面量再回原文取值，
 * 还得防着 `lastIndex` 残留；这里是直接看表达式树。
 */
export function blockHasCondition(block: any, column: string, values: string[]): boolean {
  let hit = false;
  const col = column.toLowerCase();
  walkAst(block, (n) => {
    if (hit || n.type !== "binary_expr" || !CMP_OPS.has(String(n.operator).toUpperCase())) return;
    if (refColumnName(n.left) !== col) return;
    if (values.length === 0) {
      hit = true;
      return;
    }
    // 值比对走序列化文本：覆盖 IN 列表、BETWEEN、字面量等形态
    const right = JSON.stringify(n.right ?? {});
    if (values.some((v) => right.includes(JSON.stringify(v).slice(1, -1)))) hit = true;
  });
  return hit;
}

/**
 * 该表引用是否**真的引用**了某列。
 * 只有引用到的表才能加行级条件 —— 否则会给无关表凭空加过滤(改变结果集)。
 */
export function blockMentionsColumn(block: any, column: string, qualifiers: string[], singleTable: boolean): boolean {
  const col = column.toLowerCase();
  const quals = new Set(qualifiers.map((q) => q.toLowerCase()));
  return columnsInBlock(block).some((c) => {
    if (c.column !== col) return false;
    if (c.table === null) return singleTable;
    return quals.has(c.table);
  });
}

/**
 * 把条件里的「本表限定符」剥掉（下推进子查询后，那里只有这一张表，裸列名不会串味）。
 * 出现他表限定符时拒绝下推（返回 null）—— 否则会引用到子查询里不存在的别名。
 */
export function rebindConditionToBlock(where: any, qualifiers: string[], rejectOtherQuals: boolean): any | null {
  const quals = new Set(qualifiers.map((q) => q.toLowerCase()));
  const clone = JSON.parse(JSON.stringify(where));
  let other: string | null = null;
  walkAst(clone, (n) => {
    if (other || n.type !== "column_ref" || !n.table) return;
    const q = String(n.table).toLowerCase();
    if (!quals.has(q)) other = q;
  });
  if (other && rejectOtherQuals) return null;
  walkAst(clone, (n) => {
    if (n.type === "column_ref" && n.table && quals.has(String(n.table).toLowerCase())) n.table = null;
  });
  return clone;
}

/** 一条行级规则在 AST 上的改写请求 */
export type RowRulePatch = {
  /** 列名（大小写不敏感） */
  column: string;
  /** 该列的全部规则值；空数组表示「只要出现比较就算已带条件」 */
  values: string[];
  /** 要注入的条件 SQL（已编译，如 `"region" IN ('east')`） */
  sql: string;
};

export type RowRewriteHit = {
  /** 被改写的物理表 */
  table: string;
  /** 命中的规则列 */
  column: string;
  /** 沿用的别名 */
  alias: string;
  /** 原块的 WHERE 是否被一并下推 */
  pushedWhere: boolean;
};

/**
 * 行级改写：把命中规则的表引用换成「带条件子查询」，并把原块 WHERE 一并下推。
 *
 * 与文本版的关键差异：
 *   1. 查询块由 AST 给出（含 UNION 每一支），不会漏支；
 *   2. 别名取 `from[].as`，不会被表名顶替；
 *   3. 幂等靠表达式树判断，不依赖字面量扫描。
 *
 * @returns null 表示当前方言/SQL 无法用 AST 处理（调用方回退文本实现）
 */
export function applyRowRulesAst(
  sql: string,
  dialect: Dialect,
  rules: RowRulePatch[],
): { sql: string; hits: RowRewriteHit[] } | null {
  if (dialect === "clickhouse" || rules.length === 0) return null;
  let ast: any;
  try {
    ast = getParser().astify(sql, { database: DB_NAME[dialect] });
  } catch {
    return null;
  }
  const parsed = (() => {
    try {
      return summarize(ast, dialect);
    } catch {
      return null;
    }
  })();
  if (!parsed || !tablesLookComplete(sql, parsed)) return null;

  const hits: RowRewriteHit[] = [];

  /** 遍历所有查询块（UNION 支、FROM 子查询） */
  const visitBlock = (block: any) => {
    if (!block || typeof block !== "object") return;
    if (block._next) visitBlock(block._next);

    /**
     * 只处理**物理表**：CTE 名不是表，给 `FROM t` 包子查询会把 CTE 的引用改坏
     * （`WITH t AS (...) SELECT * FROM (SELECT * FROM t ...) t`，t 不再是 CTE 而是真表名 → 报错或错数据）。
     */
    const tables = (block.from ?? []).filter(
      (f: any) => typeof f?.table === "string" && !parsed.ctes.has(String(f.table).toLowerCase()),
    );
    /**
     * 子查询在 AST 里有两种挂法，两种都要走：
     *   1. FROM 里：`from[].expr.ast`
     *   2. **表达式里**：`WHERE id IN (SELECT …)` / `EXISTS (SELECT …)`
     * 漏掉第 2 种，子查询里的表就完全不会被注入行级过滤 —— 那是越权，不是格式问题。
     */
    for (const f of block.from ?? []) {
      if (typeof f?.table !== "string" && f?.expr?.ast) visitBlock(f.expr.ast);
    }
    for (const key of ["where", "having"]) {
      if (!block[key]) continue;
      walkAst(block[key], (n) => {
        if (n && typeof n === "object" && !Array.isArray(n) && n.ast && n.type !== "column_ref") visitBlock(n.ast);
      });
    }
    if (tables.length === 0) return;

    const singleTable = new Set(tables.map((f: any) => String(f.table).toLowerCase())).size <= 1;

    for (const rule of rules) {
      // 幂等：本块已带该条件就不再注入
      if (blockHasCondition(block, rule.column, rule.values)) continue;

      const targets = tables.filter((f: any) => {
        const alias = (f.as || f.table) as string;
        const quals = [alias, String(f.table).split(".").pop() ?? String(f.table)];
        return blockMentionsColumn(block, rule.column, quals, singleTable);
      });
      if (targets.length === 0) continue;

      const where = block.where;
      for (const f of targets) {
        const alias = (f.as || f.table) as string;
        const quals = [alias, String(f.table).split(".").pop() ?? String(f.table)];

        const parts: string[] = [];
        let pushedWhere = false;
        if (where && singleTable) {
          // 单表块：原 WHERE 整体下推（多表时才可能引用他表列，需要 rebind）
          const rebound = rebindConditionToBlock(where, quals, false);
          if (rebound) {
            parts.push(`(${exprToSql(rebound, dialect)})`);
            pushedWhere = true;
          }
        } else if (where) {
          const rebound = rebindConditionToBlock(where, quals, true);
          if (rebound) {
            parts.push(`(${exprToSql(rebound, dialect)})`);
            pushedWhere = true;
          }
        }
        parts.push(rule.sql);

        const target = String(f.table);
        const tableRef = f.db ? `${quoteIdentFor(dialect, f.db)}.${quoteIdentFor(dialect, target)}` : quoteIdentFor(dialect, target);
        const tpl: any = getParser().astify(`SELECT * FROM (SELECT * FROM ${tableRef} WHERE ${parts.join(" AND ")}) ${quoteIdentFor(dialect, alias)}`, {
          database: DB_NAME[dialect],
        });
        const wrapped = tpl.from[0];
        if (f.join) wrapped.join = f.join;
        if (f.on) wrapped.on = f.on;
        Object.assign(f, wrapped);
        hits.push({ table: target, column: rule.column, alias, pushedWhere });
      }

      // 原 WHERE 已下推 → 摘掉，避免条件生效两遍
      if (where && singleTable && targets.length > 0) block.where = null;
    }
  };

  /**
   * CTE 的定义体也是查询块，里面的物理表同样要注入。
   * 节点形态随方言不同：PG 的 `stmt` 本身就是 select，MySQL 的 `stmt` 外面还套一层 `{tableList, ast}`。
   */
  for (const w of ast.with ?? []) {
    const body = w?.stmt?.ast ?? w?.stmt;
    if (body) visitBlock(body);
  }
  visitBlock(ast);
  if (hits.length === 0) return { sql, hits };

  try {
    const out = getParser().sqlify(ast, { database: DB_NAME[dialect] }) as string;
    getParser().astify(out, { database: DB_NAME[dialect] });
    return { sql: out, hits };
  } catch {
    return null;
  }
}

/** 表达式 → SQL 片段（借一次 SELECT 包装，再剥掉外壳） */
function exprToSql(expr: any, dialect: Exclude<Dialect, "clickhouse">): string {
  const wrapper = {
    with: null,
    type: "select",
    columns: [{ expr: { type: "column_ref", table: null, column: "*" }, as: null }],
    from: [{ db: null, table: "__abi_t", as: null }],
    where: expr,
    groupby: null,
    having: null,
    orderby: null,
    limit: { seperator: "", value: [] },
    window: null,
  };
  const sql = getParser().sqlify(wrapper, { database: DB_NAME[dialect] }) as string;
  const m = /WHERE ([\s\S]+)$/i.exec(sql);
  return (m ? m[1] : sql).trim();
}
