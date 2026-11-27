/**
 * 通用结构化谓词：一条「列 op 字面量」条件，以及由它组成的一组 AND 条件。
 *
 * 谁在用：
 *   - 关联附加条件（semantic_relations.conditions，写进 JOIN 的 ON）
 *   - 表级默认筛选（objects.default_filter，在下游使用时强制带上）
 *
 * 为什么不让治理人员直接写 WHERE 自由文本：
 *   SQL 闸门只校验模型产出的最终语句，人工填的片段会**绕过那一层检查** ——
 *   可以夹带子查询、`1=1 OR EXISTS(...)`，把数据授权绕过去。
 *   这里只接受结构化条件，生成出来的 SQL 必然是一组简单谓词，没有二级结构可注入。
 */
import type { Dialect } from "@/server/connectors";

export const CONDITION_OPS = [
  "=",
  "!=",
  ">",
  ">=",
  "<",
  "<=",
  "IN",
  "NOT IN",
  "IS NULL",
  "IS NOT NULL",
  "BETWEEN",
] as const;

export type ConditionOp = (typeof CONDITION_OPS)[number];

/** 一条结构化条件 */
export type Predicate = {
  /** 字段名（必须是所在表真实存在的列） */
  column: string;
  op: ConditionOp;
  /** 字面量值；IS NULL / IS NOT NULL 为空数组；IN / NOT IN 多个；BETWEEN 恰好两个 */
  values: string[];
  /**
   * 字段是否为数值/日期类型（保存时由字段元数据写入）。
   * true 时按原样渲染；缺省时按「看起来像数字就当数字」兼容旧数据。
   * 不存这个标记的话，`zip_code = '0123'` 会被当成数字 123、`year >= '2024'` 会失去引号。
   */
  numeric?: boolean;
};

/**
 * 行与行之间的连接方式：
 *   and — 与前面的项「且」
 *   or  — 与前面的项「或」
 *   not — 「非」紧随其后的那一项（一元前缀）
 *
 * 连接符用 `link` 字段挂在**后一个** item 上；`items[0]` 的 link 没有意义（总是被忽略）。
 * 之所以不叫 op：op 已经是比较运算符（=、IN …），同名会直接冲突。
 */
export type JoinOp = "and" | "or" | "not";

/** 一条条件 + 它相对前一项的连接方式 */
export type Cond = Predicate & { link?: JoinOp };

/** 一组条件：同一层里按各自的 link 从左到右结合，子分组（括号）整体作为一项 */
export type PredicateGroup = {
  items: Item[];
  /** 作为子分组时，它与**前一项**的连接方式（顶层分组没有意义） */
  link?: JoinOp;
};

/** 树里的一个节点：叶子条件或子分组 */
export type Item = Cond | PredicateGroup;

/** 条件树（与数组形态等价，数组表示全部 AND） */
export type ConditionTree = PredicateGroup | Predicate[];

export function isGroup(x: Item): x is PredicateGroup {
  return Boolean(x) && typeof x === "object" && Array.isArray((x as { items?: unknown }).items);
}

const NO_VALUE_OPS = new Set<string>(["IS NULL", "IS NOT NULL"]);
const MULTI_VALUE_OPS = new Set<string>(["IN", "NOT IN"]);

export function isNoValueOp(op: string): boolean {
  return NO_VALUE_OPS.has(op);
}

export function isMultiValueOp(op: string): boolean {
  return MULTI_VALUE_OPS.has(op);
}

/** 是否为受支持的操作符（大小写不敏感） */
export function normalizeOp(raw: unknown): ConditionOp | null {
  if (typeof raw !== "string") return null;
  const up = raw.trim().toUpperCase().replace(/\s+/g, " ");
  return (CONDITION_OPS as readonly string[]).includes(up) ? (up as ConditionOp) : null;
}

/**
 * 解析存储的条件树。
 *
 * 兼容四种历史/手工形态：
 *   1. `Predicate[]`                  —— 全部按 AND 连接（旧实现只有这一种）
 *   2. `{ items: [...] }`             —— 带连接符与括号的树
 *   3. 单个 `Predicate`               —— 视为只有一条
 *   4. 脏数据                          —— 逐项丢弃，返回空分组（绝不抛错）
 *
 * 读路径只关心「能读出多少可执行条件」，坏配置最坏是「这部分不生效」，
 * 不能因为一条写坏的 JSON 让整次问数崩掉。
 */
export function parseConditionTree(raw: unknown): PredicateGroup {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return { items: [] };
    try {
      v = JSON.parse(raw);
    } catch {
      return { items: [] };
    }
  }
  if (!v || typeof v !== "object") return { items: [] };
  if (Array.isArray(v)) return { items: normalizeList(v) };
  const obj = v as { items?: unknown };
  if (Array.isArray(obj.items)) return { items: normalizeList(obj.items) };
  return { items: normalizeList([v]) };
}

function normalizeList(list: unknown[]): Item[] {
  const out: Item[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray((item as { items?: unknown }).items)) {
      const g = parseConditionTree(item);
      if (g.items.length > 0) {
        const link = (item as { link?: unknown }).link;
        if (link === "or" || link === "not" || link === "and") g.link = link;
        out.push(g);
      }
      continue;
    }
    const p = normalizePredicate(item);
    if (p) out.push(p);
  }
  return out;
}

/**
 * 单条条件归一。
 *
 * 连接符与谓词放在同一个对象上：`{ column, op, values, link }`
 *   - op   ：比较运算符（=、IN、IS NULL…）
 *   - link ：与**前面的项**的连接方式（and / or / not），缺省 and
 * 两者同名会打架，所以连接符单独叫 link。
 */
function normalizePredicate(c: unknown): Item | null {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const p = c as { column?: unknown; op?: unknown; values?: unknown; link?: unknown; numeric?: unknown };
  const op = normalizeOp(p.op);
  if (typeof p.column !== "string" || !p.column.trim() || !op) return null;
  const values = Array.isArray(p.values)
    ? p.values.filter((x) => typeof x === "string" || typeof x === "number").map(String)
    : [];
  // 连接符照原样保留（含 "and"）：归一结果就是前端「已保存」的基准，不能丢字段
  const link = p.link === "or" || p.link === "not" || p.link === "and" ? p.link : undefined;
  // numeric：字段是数值/日期型时原样渲染；false 表示「一定是字符串，必须加引号」
  const numeric = typeof p.numeric === "boolean" ? p.numeric : undefined;
  // 显式写了连接符就原样保留（含 "and"）：归一结果要与前端序列化后的形状一致，
  // 否则「保存后重新渲染」会因为字段被丢掉而看起来像没生效
  return { column: p.column.trim(), op, values, ...(link ? { link } : {}), ...(numeric !== undefined ? { numeric } : {}) };
}

/**
 * 解析存储的条件 JSON（〔…〕或单条件），容忍脏数据；非法项**丢弃**而不是抛错。
 * 用于读路径：库里的配置坏了，最坏情况是「不带这条筛选」，不能让整次问数崩掉。
 * 写路径请用 `checkPredicates`：那里必须明确拒绝，而不是悄悄丢掉。
 */
export function parsePredicates(raw: unknown): Predicate[] {
  return parseConditionTree(raw).items.flatMap(leavesOf);
}

/** 取一棵条件树里的全部叶子谓词（不含连接关系） */
export function leavesOf(x: Item): Predicate[] {
  if (!isGroup(x)) {
    // 原样带出全部标记（link / numeric），保证「读出 → 写回」逐字节一致
    return [{ ...x }];
  }
  return x.items.flatMap(leavesOf);
}

/** 叶子条件总数 */
export function groupSize(g: PredicateGroup): number {
  return g.items.reduce((n, x) => n + (isGroup(x) ? groupSize(x) : 1), 0);
}

export const serializePredicates = (list: Predicate[]): string => JSON.stringify(list);

/**
 * 校验一组条件（写路径用）。传数组视为全部 AND。
 * @param available 该表真实存在、且已启用的列名
 * @returns 错误信息，null 表示通过
 */
export function checkPredicates(list: Predicate[] | PredicateGroup, available: Set<string>): string | null {
  const group: PredicateGroup = Array.isArray(list) ? { items: list } : toGroup(list);
  const n = groupSize(group);
  if (n > 20) return "条件过多（最多 20 条）";
  return checkGroup(group, available);
}

function checkGroup(group: PredicateGroup, available: Set<string>): string | null {
  for (const [i, item] of group.items.entries()) {
    if (isGroup(item)) {
      const inner = checkGroup(item, available);
      if (inner) return inner;
      continue;
    }
    const err = checkLeaf(item, available, `条件 ${i + 1}`);
    if (err) return err;
  }
  return null;
}

function checkLeaf(c: Predicate, available: Set<string>, label: string): string | null {
  const op = normalizeOp(c.op);
  if (!op) return `${label}：不支持的操作符 ${String(c.op)}`;
  if (!available.has(c.column)) return `${label}：没有字段 ${c.column}`;
  if (!Array.isArray(c.values)) return `${label}：values 必须是数组`;
  const vals = c.values.map((v) => String(v).trim());
  if (NO_VALUE_OPS.has(op)) {
    return vals.length > 0 ? `${label}：${op} 不需要值` : null;
  }
  if (MULTI_VALUE_OPS.has(op)) {
    if (vals.length === 0) return `${label}：${op} 至少需要一个值`;
    if (vals.some((v) => v === "")) return `${label}：值不能为空`;
    if (vals.length > 500) return `${label}：值过多（最多 500 个）`;
    return null;
  }
  if (op === "BETWEEN") {
    if (vals.length !== 2) return `${label}：BETWEEN 需要且只能填两个值`;
    if (vals.some((v) => v === "")) return `${label}：值不能为空`;
    return null;
  }
  if (vals.length !== 1 || vals[0] === "") return `${label}：需要且只能填一个值`;
  if (vals[0].length > 200) return `${label}：值过长`;
  return null;
}

/** 数组形态 → 分组形态（全部 AND 连接） */
function toGroup(x: Predicate[] | PredicateGroup): PredicateGroup {
  return Array.isArray(x) ? { items: x } : x;
}

/* ---------------------------------------------------------------- 渲染 */

/** 字面量转义：数字直接输出，true/false 视作布尔，其余单引号翻倍 */
/**
 * 字面量渲染。
 *
 * `numeric=false`（字段是文本/日期/编码类型）→ **一律加引号**：
 *   `year >= '2024'`、`zip_code = '0123'` 都是字符串比较，
 *   把 '2024' 渲染成裸数字会改变语义（年份字段常是 String、邮编前导 0 会丢）。
 * `numeric=true`（数值/日期类型）→ 原样输出，便于数据库走数值比较。
 * 未标记时保持历史行为（看起来像数字就当数字），兼容已有配置。
 */
export function literalSql(v: string, numeric?: boolean): string {
  const s = String(v).trim();
  if (numeric === false) return `'${s.replace(/'/g, "''")}'`;
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  if (/^(true|false)$/i.test(s)) return s.toLowerCase();
  return `'${s.replace(/'/g, "''")}'`;
}

/** 标识符加引号：MySQL 用反引号，其它方言用双引号 */
export function identSql(name: string, dialect: Dialect = "postgres"): string {
  if (dialect === "mysql") return "`" + name.replace(/`/g, "``") + "`";
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * 生成单条谓词：`o."status" = 'paid'`
 *
 * @param alias 该表在 SQL 里的别名（空串表示不加前缀）
 * @param quote 是否给列名加引号（关联条件写进 ON 时要加，避免保留字）
 * @param dialect 方言（决定引号风格）
 */
export function predicateSql(
  p: Predicate,
  alias = "",
  quote = true,
  dialect: Dialect = "postgres",
): string {
  const col = `${alias ? alias + "." : ""}${quote ? identSql(p.column, dialect) : p.column}`;
  const op = normalizeOp(p.op) ?? "=";
  const lit = (v: string) => literalSql(v, p.numeric);
  if (op === "IS NULL" || op === "IS NOT NULL") return `${col} ${op}`;
  if (op === "IN" || op === "NOT IN") return `${col} ${op} (${p.values.map(lit).join(", ")})`;
  if (op === "BETWEEN") return `${col} BETWEEN ${lit(p.values[0] ?? "")} AND ${lit(p.values[1] ?? "")}`;
  return `${col} ${op} ${lit(p.values[0] ?? "")}`;
}

/* ---------------------------------------------------------------- 条件树渲染 */

/** 二元连接符的优先级：只用于决定渲染时是否需要额外括号 */
const PREC: Record<Exclude<JoinOp, "not">, number> = { or: 1, and: 2 };

/** 取某一项的连接符（叶子与分组都可能有 link，缺省 AND） */
function linkOf(item: Item): JoinOp {
  return (item as { link?: JoinOp }).link ?? "and";
}

/**
 * 把条件树渲染成 SQL 布尔表达式。
 *
 * 结合规则（与编辑器的「行 → 表达式」一致）：
 *   同一层内从左到右结合，每项由它自己的 `link` 决定与前文的连接方式：
 *     - and / or ：`<前面整体> AND|OR 本项`
 *     - not      ：`<前面整体> AND NOT 本项`（「非」是一元前缀，只作用于紧随其后的那一项）
 *   子分组作为「本项」参与，用括号包住。
 *
 * **不加多余括号**：只有去掉括号会改变语义时才保留，例如
 *    `a OR (b AND c)` 保留；`(a AND b) OR c` 渲染成 `a AND b OR c`（优先级相同）。
 * 读取方（数据库）按标准优先级求值，结果与编辑器展示的结构一致。
 */
export function conditionTreeSql(
  group: PredicateGroup,
  alias = "",
  quote = true,
  dialect: Dialect = "postgres",
): string {
  let acc: string | null = null;
  let accPrec = PREC.and;
  for (const item of group.items) {
    const piece = isGroup(item)
      ? `(${conditionTreeSql(item, alias, quote, dialect)})`
      : predicateSql(item, alias, quote, dialect);
    if (acc === null) {
      acc = piece;
      accPrec = isGroup(item) ? innerPrec(item) : PREC.and;
      continue;
    }
    const link = linkOf(item);
    if (link === "not") {
      // NOT 的优先级高于 AND / OR，右侧不需要括号
      acc = `${acc} AND NOT ${piece}`;
      accPrec = PREC.and;
      continue;
    }
    const p = PREC[link];
    // 左侧整体是「更松」的组合（OR）而当前连接符是 AND 时，必须把它括起来
    const left: string = accPrec < p ? `(${acc})` : acc;
    acc = `${left} ${link === "or" ? "OR" : "AND"} ${piece}`;
    accPrec = p;
  }
  return acc ?? "";
}

/** 分组自身的最松结合层级（外层据此决定要不要加括号） */
function innerPrec(group: PredicateGroup): number {
  let prec = PREC.and;
  for (const item of group.items.slice(1)) {
    const link = linkOf(item);
    if (link === "or") prec = PREC.or;
  }
  return prec;
}

/** 一组谓词用 AND 连接；空数组返回空串 */
export function predicatesSql(
  list: Predicate[],
  alias = "",
  quote = true,
  dialect: Dialect = "postgres",
): string {
  return list.map((p) => predicateSql(p, alias, quote, dialect)).join(" AND ");
}

/* ---------------------------------------------------------------- 求值 */

/**
 * 在内存里求值（用于「这条默认筛选会过滤掉多少样例数据」这类**只读提示**）。
 *
 * 语义刻意保守：NULL 与任何比较都不成立（与 SQL 的 WHERE 一致），
 * 数值列按数值比较，其余按字符串比较。只服务于提示文案，不参与任何权限判断。
 */
export function evaluatePredicate(p: Predicate, row: Record<string, unknown>): boolean {
  const raw = row[p.column];
  const ops = normalizeOp(p.op);
  if (!ops) return true;
  if (ops === "IS NULL") return raw === null || raw === undefined;
  if (ops === "IS NOT NULL") return raw !== null && raw !== undefined;
  if (raw === null || raw === undefined) return false;

  const asNum = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
    return null;
  };
  const a = asNum(raw);
  const cmp = (other: string): number => {
    const b = asNum(other);
    if (a !== null && b !== null) return a === b ? 0 : a < b ? -1 : 1;
    const x = String(raw);
    const y = String(other).trim();
    return x === y ? 0 : x < y ? -1 : 1;
  };

  switch (ops) {
    case "=":
      return cmp(p.values[0] ?? "") === 0;
    case "!=":
      return cmp(p.values[0] ?? "") !== 0;
    case ">":
      return cmp(p.values[0] ?? "") > 0;
    case ">=":
      return cmp(p.values[0] ?? "") >= 0;
    case "<":
      return cmp(p.values[0] ?? "") < 0;
    case "<=":
      return cmp(p.values[0] ?? "") <= 0;
    case "IN":
      return p.values.some((v) => cmp(v) === 0);
    case "NOT IN":
      return !p.values.some((v) => cmp(v) === 0);
    case "BETWEEN":
      return cmp(p.values[0] ?? "") >= 0 && cmp(p.values[1] ?? "") <= 0;
    default:
      return true;
  }
}

export function evaluatePredicates(list: Predicate[], row: Record<string, unknown>): boolean {
  return list.every((p) => evaluatePredicate(p, row));
}
