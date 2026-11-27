/**
 * 拉宽引擎 · SQL 生成
 *
 * 输入 IR + 寻路结果，输出一条**明细宽表** CTE：
 *   WITH w AS (
 *     SELECT o."order_id" AS "order_id", u."user_name" AS "user_name"
 *     FROM "order" o
 *     LEFT JOIN (SELECT * FROM "user" WHERE "region" = '华东') u ON o."user_id" = u."user_id"
 *   )
 *
 * 关键点：
 *   1. **where 下推到源表**：过滤必须在 JOIN 之前生效。写成宽表级 WHERE 会把
 *      LEFT JOIN 悄悄降级成 INNER JOIN —— 这是旧 buildWideSql 的缺陷
 *   2. **桥接表只进 JOIN、不进 SELECT**
 *   3. 只做拉宽：不出现 GROUP BY / 聚合函数 / 窗口函数
 *
 * 设计文档：docs/wide-plan-ir-design.md §5
 */
import { quoteIdent, qualify, type Dialect } from "@/server/connectors";
import type { Ref, WidePlan, RefCondition } from "./ir";
import { conditionTreeSql, type Predicate, type PredicateGroup } from "@/server/govern/predicate";
import type { PathStep } from "./graph";

/** 宽表在计算层 SQL 里的名字 */
export const WIDE_ALIAS = "w";

export type WideColumn = {
  /** 宽表输出的列名（冲突时带 ref 前缀） */
  alias: string;
  ref: string;
  table: string;
  column: string;
};

export type BuildInput = {
  plan: WidePlan;
  steps: PathStep[];
  /** 由引擎补进来的桥接表（物理表名） */
  bridges: string[];
  /** 物理表名(小写) → 所属库；缺省则用裸表名 */
  schemas?: Map<string, string>;
  /**
   * 由维度退化（lookup）自动接进来的表（物理表名小写）。
   * 来自这些表的列统一用「表名_列名」命名，便于辨识（设计文档 §6.3）。
   */
  lookupTables?: Set<string>;
  /**
   * 表级默认筛选（物理表名 → 条件片段，已编译成对应方言的 SQL）。
   *
   * 宽表 `w` 就是最终结果（主体查询固定为 `SELECT * FROM w`），
   * 所以默认筛选只能在这里下推到**源表**：给该表的 FROM/JOIN 换成
   * `(SELECT * FROM t WHERE …) 别名`，保证 `SELECT * FROM w` 天然只含合规行。
   * 不依赖执行前改写的那一层兜底 —— 那一层只会改到 `FROM w`，
   * 改不到 `WITH w AS (…)` 内部。
   */
  defaultFilters?: Map<string, PredicateGroup | Predicate[]>;
};

export type BuildOutput = {
  sql: string;
  columns: WideColumn[];
};

/** SQL 别名分配：ref 优先，桥接表用表名 */
class AliasAllocator {
  private used = new Set<string>(["w", "t", "select", "from", "where", "group", "order", "by", "join", "on", "and"]);

  take(hint: string): string {
    let base = hint.replace(/[^A-Za-z0-9_]/g, "").replace(/^_+/, "").slice(0, 8).toLowerCase() || "tb";
    if (!/^[a-z]/.test(base)) base = `t${base}`;
    let alias = base;
    let n = 1;
    while (this.used.has(alias)) alias = `${base}${++n}`;
    this.used.add(alias);
    return alias;
  }
}

/**
 * 物理表名 → SQL 里的可执行名字。
 *
 * 为什么必须带库名：ClickHouse 的裸表名依赖「连接配置里的默认库」，
 * 一旦连接的默认库变了（或客户端解析成 default.<table>），裸名就找不到表。
 * 用目录里记录的 schema 显式限定，与连接配置解耦。
 *
 * MySQL / SQLite：连接已经绑定了库，再加库名前缀反而是错的，保持裸名。
 */
export function qualifiedName(dialect: Dialect, schema: string, table: string): string {
  if (!schema) return quoteIdent(dialect, table);
  if (dialect === "mysql" || dialect === "sqlite") return quoteIdent(dialect, table);
  return qualify(dialect, schema, table);
}

/* ---------------------------------------------------------------- 条件渲染 */

function literal(v: string): string {
  const s = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  if (/^(true|false)$/i.test(s)) return s.toLowerCase();
  return `'${s.replace(/'/g, "''")}'`;
}

function renderCondition(c: RefCondition, alias: string, dialect: Dialect): string {
  const col = alias ? `${alias}.${quoteIdent(dialect, c.column)}` : quoteIdent(dialect, c.column);
  if (c.op === "IS NULL" || c.op === "IS NOT NULL") return `${col} ${c.op}`;
  if (c.op === "IN" || c.op === "NOT IN") return `${col} ${c.op} (${c.values.map(literal).join(", ")})`;
  return `${col} ${c.op} ${literal(c.values[0] ?? "")}`;
}

/**
 * 带过滤的源表：用子查询把 WHERE 绑在该表上，确保 JOIN 之前生效。
 * 无过滤时直接用物理表。
 */
function tableSource(ref: Ref, alias: string, dialect: Dialect, schema = ""): string {
  // ClickHouse / PG 必须带库名；MySQL / SQLite 由连接绑定库，不能再加前缀
  const t = qualifiedName(dialect, schema, ref.table);
  const where = ref.where ?? [];
  if (where.length === 0) return `${t} ${alias}`;
  // 子查询内部不能引用外层别名，条件里的列必须是非限定的
  const cond = where.map((c) => renderCondition(c, "", dialect)).join(" AND ");
  return `(SELECT * FROM ${t} WHERE ${cond}) ${alias}`;
}

/**
 * 表级默认筛选下推：该表配置了默认筛选时，把物理表换成带 WHERE 的子查询。
 *
 * 与 `tableSource` 的区别：`tableSource` 用的是 IR 里模型给的行过滤（可能为空），
 * 这里用的是**治理配置**，两者可以叠加（治理条件在里层，IR 条件在外层）。
 */
function withDefaultFilter(
  table: string,
  alias: string,
  dialect: Dialect,
  schema: string,
  filters?: Map<string, PredicateGroup | Predicate[]>,
): string | null {
  const key = table.toLowerCase();
  const tree = filters && (filters.get(key) ?? filters.get(`${schema}.${key}`.toLowerCase()));
  if (!tree) return null;
  // 条件树整体加括号，保证它和外层的其它 AND 条件不会被优先级改变含义
  const cond = `(${conditionTreeSql(Array.isArray(tree) ? { items: tree } : tree, "", true, dialect)})`;
  return `(SELECT * FROM ${qualifiedName(dialect, schema, table)} WHERE ${cond}) ${alias}`;
}

/* ---------------------------------------------------------------- 列命名 */

/**
 * 宽表列名：同名列冲突时加 ref 前缀。
 * 例：买家/卖家都是 user，都取 id → buyer_id / seller_id
 */
export function nameColumns(
  cols: { ref: string; table: string; column: string; lookup?: boolean }[],
): WideColumn[] {
  const counts = new Map<string, number>();
  for (const c of cols) counts.set(c.column, (counts.get(c.column) ?? 0) + 1);

  // 冲突前缀用 ref 名；桥接表的 ref 是 "bridge:<表名>"，取其表名部分
  const prefixOf = (c: { ref: string; table: string }) =>
    c.ref.startsWith("bridge:") ? c.table.toLowerCase() : c.ref;

  const used = new Set<string>();
  return cols.map((c) => {
    /**
     * 维度退化带出的列**统一**用「表名_列名」，不看是否冲突：
     * 这些列是自动加进来的，用户需要一眼看出它来自哪张 lookup 表
     * （设计文档 §6.3）。普通列仍沿用「冲突才加前缀」的旧规则。
     */
    const base = c.lookup
      ? `${c.table.toLowerCase()}_${c.column}`.replace(/[^\w\u4e00-\u9fa5]/g, "_")
      : counts.get(c.column)! > 1
        ? `${prefixOf(c)}_${c.column}`
        : c.column;
    let final = base;
    let n = 1;
    while (used.has(final)) final = `${base}_${++n}`;
    used.add(final);
    return { alias: final, ref: c.ref, table: c.table, column: c.column };
  });
}

/* ---------------------------------------------------------------- 组装 */

export function buildWideSql(input: BuildInput, dialect: Dialect): BuildOutput {
  const { plan, steps, bridges, schemas } = input;
  const schemaOf = (table: string): string => schemas?.get(table.toLowerCase()) ?? "";
  const alloc = new AliasAllocator();

  const baseRef = plan.refs.find((r) => r.ref === plan.base);
  if (!baseRef) throw new Error(`base「${plan.base}」不存在`);

  // ---- 别名：ref → 别名；以及 物理表(小写) → ref（用于按表找别名）
  const aliasOfRef = new Map<string, string>();
  const refOfTable = new Map<string, Ref>();
  aliasOfRef.set(baseRef.ref, alloc.take(baseRef.ref));
  refOfTable.set(baseRef.table.toLowerCase(), baseRef);
  for (const r of plan.refs) {
    if (r.ref === baseRef.ref) continue;
    aliasOfRef.set(r.ref, alloc.take(r.ref));
    const k = r.table.toLowerCase();
    if (!refOfTable.has(k)) refOfTable.set(k, r);
  }

  // 桥接表：没有对应 ref，单独分配别名
  const bridgeAlias = new Map<string, string>();
  for (const b of bridges) {
    const k = b.toLowerCase();
    if (!aliasOfRef.has(refOfTable.get(k)?.ref ?? "") && !bridgeAlias.has(k)) {
      bridgeAlias.set(k, alloc.take(b));
    }
  }

  const aliasOfTable = (table: string): string => {
    const k = table.toLowerCase();
    const brandNew = bridgeAlias.get(k);
    if (brandNew) return brandNew;
    const ref = refOfTable.get(k);
    if (ref) return aliasOfRef.get(ref.ref)!;
    // 不应发生：找不到就临时分配，保证 SQL 仍可生成
    const a = alloc.take(table);
    bridgeAlias.set(k, a);
    return a;
  };

  // ---- SELECT：ref 声明的列
  const lookupTables = input.lookupTables ?? new Set<string>();
  /**
   * 只有真正进入 FROM/JOIN 的表才能出现在投影里。
   *
   * 入参 plan.refs 可能含与 base 不连通的 ref（由上层拆成独立结果集），
   * 或含没被任何 step 接入的表。一旦给它们生成 `别名.列`，SQL 就自相矛盾：
   * FROM 里没有该别名，执行时报 Missing columns。这里做最后一道防御。
   */
  const joinedTables = new Set<string>([baseRef.table.toLowerCase()]);
  for (const step of steps) joinedTables.add(step.toTable.toLowerCase());

  const wanted: { ref: string; table: string; column: string; lookup?: boolean }[] = [];
  for (const r of plan.refs) {
    if (!joinedTables.has(r.table.toLowerCase())) continue;
    const isLookup = lookupTables.has(r.table.toLowerCase());
    for (const c of r.columns) wanted.push({ ref: r.ref, table: r.table, column: c, lookup: isLookup });
  }

  /**
   * 桥接表的连接列：当任一 ref 打开 includeBridgeColumns 时，
   * 把路径上桥接表参与连接的列也带进输出（否则计算层拿不到关联键）。
   * 例：items → orders → product，带出 orders.order_id / orders.product_id。
   *
   * 这里用 `ref` 字段存桥接表的**物理表名**，渲染时用 bridgeAlias 查回 SQL 别名。
   */
  if (plan.refs.some((r) => r.includeBridgeColumns)) {
    const seen = new Set<string>();
    const addIfBridge = (table: string, cols: string[]) => {
      const key = table.toLowerCase();
      if (refOfTable.has(key)) return; // 不是桥接
      for (const c of cols) {
        const id = `${key}|${c}`;
        if (seen.has(id)) continue;
        seen.add(id);
        wanted.push({ ref: `bridge:${table}`, table, column: c });
      }
    };
    for (const step of steps) {
      const leftIsFrom = step.edge.leftTable.toLowerCase() === step.fromTable.toLowerCase();
      addIfBridge(step.fromTable, leftIsFrom ? step.edge.leftColumns : step.edge.rightColumns);
      addIfBridge(step.toTable, leftIsFrom ? step.edge.rightColumns : step.edge.leftColumns);
    }
  }

  const named = nameColumns(wanted);
  if (named.length === 0) throw new Error("宽表没有选择任何输出列");

  const selParts = named.map((nc) => {
    // 桥接表的 ref 形如 bridge:<表名>，用其别名渲染
    const a = nc.ref.startsWith("bridge:")
      ? (bridgeAlias.get(nc.table.toLowerCase()) ?? alloc.take(nc.table))
      : aliasOfRef.get(nc.ref)!;
    return `${a}.${quoteIdent(dialect, nc.column)} AS ${quoteIdent(dialect, nc.alias)}`;
  });

  // ---- FROM / JOIN
  const filters = input.defaultFilters;
  const lines: string[] = [`SELECT`, `  ${selParts.join(",\n  ")}`];
  {
    const alias = aliasOfRef.get(baseRef.ref)!;
    const source =
      withDefaultFilter(baseRef.table, alias, dialect, schemaOf(baseRef.table), filters) ??
      tableSource(baseRef, alias, dialect, schemaOf(baseRef.table));
    lines.push(`FROM ${source}`);
  }

  for (const step of steps) {
    const toKey = step.toTable.toLowerCase();
    /**
     * 自关联 step（同表多引用）：两端物理表同名，必须用 step 上的 ref 名
     * 定位到各自的别名，否则会用同一个别名 JOIN 自己。
     */
    const isSelfJoin = Boolean(step.toRef);
    const ref = isSelfJoin
      ? plan.refs.find((r) => r.ref === step.toRef)
      : refOfTable.get(toKey);
    const alias = isSelfJoin ? aliasOfRef.get(step.toRef!)! : aliasOfTable(step.toTable);
    // 桥接表没有 ref：用空列集，只做 JOIN 不输出
    const source =
      withDefaultFilter(ref ? ref.table : step.toTable, alias, dialect, schemaOf(ref ? ref.table : step.toTable), filters) ??
      (ref
        ? tableSource(ref, alias, dialect, schemaOf(ref.table))
        : `${qualifiedName(dialect, schemaOf(step.toTable), step.toTable)} ${alias}`);
    const on = renderOn(step, aliasOfTable, dialect, aliasOfRef);
    const joinType = step.edge.joinType === "inner" ? "INNER JOIN" : "LEFT JOIN";
    lines.push(`${joinType} ${source} ON ${on}`);
  }

  return {
    sql: `WITH ${WIDE_ALIAS} AS (\n${lines.map((l) => `  ${l}`).join("\n")}\n)`,
    columns: named,
  };
}

/** 渲染 ON：边的列按「左=多端、右=一端」存储，需映射到实际方向 */
function renderOn(
  step: PathStep,
  aliasOfTable: (t: string) => string,
  dialect: Dialect,
  aliasOfRef: Map<string, string>,
): string {
  const { edge } = step;
  const leftIsFrom = edge.leftTable.toLowerCase() === step.fromTable.toLowerCase();
  const fromCols = leftIsFrom ? edge.leftColumns : edge.rightColumns;
  const toCols = leftIsFrom ? edge.rightColumns : edge.leftColumns;

  /**
   * 自关联（同表多引用）：物理表同名，按 ref 名取两端别名；
   * 普通 step 仍按物理表取别名。
   */
  const a = step.fromRef ? (aliasOfRef.get(step.fromRef) ?? aliasOfTable(step.fromTable)) : aliasOfTable(step.fromTable);
  const b = step.toRef ? (aliasOfRef.get(step.toRef) ?? aliasOfTable(step.toTable)) : aliasOfTable(step.toTable);

  const pairs = fromCols.map(
    (c, i) => `${a}.${quoteIdent(dialect, c)} = ${b}.${quoteIdent(dialect, toCols[i])}`,
  );

  // 附加条件：side 相对存储的 left/right，按实际朝向映射到别名
  for (const cond of edge.conditions) {
    const which = cond.side === "LEFT" ? edge.leftTable : edge.rightTable;
    // 自关联时 left/right 同名，side 无法区分两端，统一落在被接入的一端（b）
    const alias = step.toRef ? b : aliasOfTable(which);
    const col = `${alias}.${quoteIdent(dialect, cond.column)}`;
    if (cond.op === "IS NULL" || cond.op === "IS NOT NULL") pairs.push(`${col} ${cond.op}`);
    else if (cond.op === "IN" || cond.op === "NOT IN") {
      pairs.push(`${col} ${cond.op} (${cond.values.map(literal).join(", ")})`);
    } else pairs.push(`${col} ${cond.op} ${literal(cond.values[0] ?? "")}`);
  }
  return pairs.join(" AND ");
}
