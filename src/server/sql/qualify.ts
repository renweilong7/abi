/**
 * 表名库限定（Schema Qualification）
 *
 * 背景：
 *   ClickHouse 数据源的连接配置里 database 是空的，而表实际分布在 pd_shanxi 等库里。
 *   模型生成的裸表名 `FROM public_da_ne_load_forecast` 会被解析到 default 库，
 *   于是报 `Table default.public_da_ne_load_forecast doesn't exist`。
 *
 * 为什么必须在这一层做：
 *   宽表引擎（wide-plan）本来就会生成限定名，但**单阶段**路径的 SQL 是模型直接写的，
 *   沿线没有任何改写。所以统一在「SQL 进闸门之前」补全，两条路径都覆盖。
 *
 * 安全性：
 *   - 只补「在目录里能找到、且唯一」的表名，找不到或重名的一律不动（宁可不改，也不猜）
 *   - 只改 FROM / JOIN 后面的表引用，不改字符串、注释、列名
 *   - 已带库名的引用原样保留
 */

import type { Dialect } from "@/server/connectors";
import { parseSql } from "./ast";

/** 一条「表 → 所属库」的索引 */
export type SchemaIndex = {
  /** 裸表名(小写) → 所属库；重名表（同一表名在多个库）不收录 */
  byTable: Map<string, string>;
  /** 所有已知库名(小写)，用于识别「引用里已经带了库名」 */
  schemas: Set<string>;
};

/**
 * 从目录数据构建索引。
 * @param entries 每张表的 {表名, 所属库}
 */
export function buildSchemaIndex(entries: { name: string; schema: string }[]): SchemaIndex {
  const byName = new Map<string, Set<string>>();
  for (const e of entries) {
    if (!e.name || !e.schema) continue;
    // SQLite 的库名 main 是随连接隐式的，不需要也不能加前缀
    if (e.schema.toLowerCase() === "main") continue;
    const k = e.name.toLowerCase();
    if (!byName.has(k)) byName.set(k, new Set());
    byName.get(k)!.add(e.schema);
  }
  const byTable = new Map<string, string>();
  for (const [name, schemas] of byName) {
    // 同名表出现在多个库：无法判断该用哪个，不收录（保持原样，交给执行报错）
    if (schemas.size === 1) byTable.set(name, [...schemas][0]);
  }
  return { byTable, schemas: new Set(entries.map((e) => e.schema.toLowerCase())) };
}

/** 按方言给标识符加引号 */
function quote(dialect: string, ident: string): string {
  if (dialect === "mysql") return "`" + ident.replace(/`/g, "``") + "`";
  return '"' + ident.replace(/"/g, '""') + '"';
}

/** 从 SQL 里切出「代码」片段的范围，跳过字符串 / 引号标识符 / 注释 */
function codeRanges(sql: string): [number, number][] {
  const out: [number, number][] = [];
  let i = 0;
  let start = 0;
  const push = (end: number) => {
    if (end > start) out.push([start, end]);
  };
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      push(i);
      const q = ch;
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === q && sql[j + 1] === q) j += 2;
        else if (sql[j] === q) {
          j++;
          break;
        } else j++;
      }
      i = j;
      start = i;
      continue;
    }
    if (ch === "-" && next === "-") {
      push(i);
      const e = sql.indexOf("\n", i);
      i = e === -1 ? sql.length : e;
      start = i;
      continue;
    }
    if (ch === "/" && next === "*") {
      push(i);
      const e = sql.indexOf("*/", i + 2);
      i = e === -1 ? sql.length : e + 2;
      start = i;
      continue;
    }
    i++;
  }
  push(sql.length);
  return out;
}

export type QualifyResult = {
  sql: string;
  /** 实际补全的表：{ 表名, 库 } */
  added: { table: string; schema: string }[];
  /** 在目录里找不到所属库、原样保留的表 */
  unknown: string[];
};

/**
 * 把 SQL 中 FROM / JOIN 后的裸表名补全为「库.表」。
 *
 * @param dialect 方言（MySQL / SQLite 不加库名）
 */
/**
 * 用 AST 求「哪些裸表名需要补 schema」。
 *
 * AST 知道哪些是真正的表引用（能区分 CTE、子查询别名），比正则可靠；
 * 但它不提供源文本位置，所以仍由下面的正则在文本上做替换，只是**用 AST 的结果做白名单**过滤。
 * 解析失败（ClickHouse / 罕见语法）时返回 null，调用方保持原行为。
 */
function astBareTables(sql: string, dialect: string): Set<string> | null {
  const parsed = parseSql(sql, dialect as Dialect);
  if (!parsed) return null;
  const out = new Set<string>();
  for (const t of parsed.tables) {
    // 已经带库名的不需要补；CTE 名不是物理表
    if (t.db) continue;
    const key = t.table.toLowerCase();
    if (parsed.ctes.has(key)) continue;
    out.add(key);
  }
  return out;
}

export function qualifyTableRefs(sql: string, dialect: string, index: SchemaIndex): QualifyResult {
  const added: { table: string; schema: string }[] = [];
  const unknown: string[] = [];
  // MySQL / SQLite：连接已绑定库，加库名前缀反而是错的
  if (dialect === "mysql" || dialect === "sqlite") return { sql, added, unknown };

  const ranges = codeRanges(sql);
  /** AST 给出的「真正的表引用」；为 null 表示解析失败，退回纯正则行为 */
  const astTables = astBareTables(sql, dialect);
  let out = "";
  let cursor = 0;

  for (const [from, to] of ranges) {
    out += sql.slice(cursor, from);
    const code = sql.slice(from, to);
    // 只匹配 FROM / JOIN 后面紧跟的标识符（可能已带库名）
    const re = /\b(from|join)\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*))?)/gi;
    let replaced = "";
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code))) {
      const raw = m[2];
      const parts = raw.split(/\s*\.\s*/);
      // 已带库名：不动
      if (parts.length > 1) continue;
      const bare = raw.replace(/^["`[]|["`\]]$/g, "");
      // 小写化后查索引
      const schema = index.byTable.get(bare.toLowerCase());
      // AST 可用时，只补它认定为物理表的引用（排除 CTE / 子查询别名）
      if (astTables && !astTables.has(bare.toLowerCase())) continue;
      if (!schema) {
        // 不是已知表（可能是 CTE 名、子查询别名）：记录但不改
        if (!/^(w|t|a|b|c|f|e|s)$/i.test(bare)) unknown.push(bare);
        continue;
      }
      const qualified = `${quote(dialect, schema)}.${quote(dialect, bare)}`;
      // 一次只可能命中一处：把这一处替换掉
      const startInCode = m.index + m[0].length - raw.length;
      replaced += code.slice(last, startInCode) + qualified;
      last = startInCode + raw.length;
      if (!added.some((a) => a.table === bare && a.schema === schema)) added.push({ table: bare, schema });
    }
    replaced += code.slice(last);
    out += replaced;
    cursor = to;
  }
  out += sql.slice(cursor);
  return { sql: out, added, unknown };
}
