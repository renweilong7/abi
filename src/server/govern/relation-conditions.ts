/**
 * 关联附加条件：写进 JOIN 的 ON 子句，例如
 *   LEFT JOIN dim_customer c ON o.customer_id = c.id AND c.status = 1
 *
 * 为什么不用自由文本 SQL：
 *   SQL 闸门只校验模型产出的最终语句，人工填的片段绕过了那层检查，可能夹带子查询
 *   或 `1=1 OR EXISTS(...)` 之类的东西，把数据授权绕过去。这里只接受
 *   「列 op 字面量」的结构化条件，生成出来的 SQL 必然是一个简单谓词。
 *
 * 表达式支持：= != > >= < <= IN NOT IN IS NULL IS NOT NULL
 */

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
] as const;

export type ConditionOp = (typeof CONDITION_OPS)[number];

/** 条件作用在哪一端：LEFT = 多端，RIGHT = 一端 */
export type ConditionSide = "LEFT" | "RIGHT";

export type RelationCondition = {
  side: ConditionSide;
  column: string;
  op: ConditionOp;
  /** 字面量值；IS NULL / IS NOT NULL 时为空数组；IN / NOT IN 为多个 */
  values: string[];
};

const NUMERIC_OPS = new Set<string>([">", ">=", "<", "<="]);
const NO_VALUE_OPS = new Set<string>(["IS NULL", "IS NOT NULL"]);
const MULTI_VALUE_OPS = new Set<string>(["IN", "NOT IN"]);

export function isNoValueOp(op: string): boolean {
  return NO_VALUE_OPS.has(op);
}

export function isMultiValueOp(op: string): boolean {
  return MULTI_VALUE_OPS.has(op);
}

/** 解析存储的条件 JSON，容忍脏数据 */
export function parseConditions(raw: string | null | undefined): RelationCondition[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter(
      (c): c is RelationCondition =>
        c &&
        (c.side === "LEFT" || c.side === "RIGHT") &&
        typeof c.column === "string" &&
        c.column.length > 0 &&
        (CONDITION_OPS as readonly string[]).includes(c.op) &&
        Array.isArray(c.values),
    );
  } catch {
    return [];
  }
}

export const serializeConditions = (c: RelationCondition[]): string => JSON.stringify(c);

/**
 * 校验一组条件。
 * @param available LEFT / RIGHT 两端各自可用的列名
 * @returns 错误信息，null 表示通过
 */
export function validateConditions(
  conditions: RelationCondition[],
  available: { LEFT: Set<string>; RIGHT: Set<string> },
): string | null {
  for (const [i, c] of conditions.entries()) {
    const label = `条件 ${i + 1}`;
    if (!available[c.side].has(c.column)) {
      return `${label}：${c.side === "LEFT" ? "左表" : "右表"}没有字段 ${c.column}`;
    }
    if (!(CONDITION_OPS as readonly string[]).includes(c.op)) {
      return `${label}：不支持的操作符 ${c.op}`;
    }
    if (NO_VALUE_OPS.has(c.op)) {
      if (c.values.length > 0) return `${label}：${c.op} 不需要值`;
      continue;
    }
    const vals = c.values.map((v) => String(v));
    if (MULTI_VALUE_OPS.has(c.op)) {
      if (vals.length === 0) return `${label}：${c.op} 至少需要一个值`;
      if (vals.some((v) => v === "")) return `${label}：值不能为空`;
    } else {
      if (vals.length !== 1 || vals[0] === "") return `${label}：需要且只能填一个值`;
      if (vals[0].length > 200) return `${label}：值过长`;
    }
  }
  return null;
}

/** 字面量转义：单引号翻倍；数字直接输出 */
function literal(v: string): string {
  const s = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  // true / false 视作布尔字面量
  if (/^(true|false)$/i.test(s)) return s.toLowerCase();
  return `'${s.replace(/'/g, "''")}'`;
}

/** 标识符加引号，避免列名是保留字或含特殊字符 */
function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * 生成单个条件：`alias."col" = 1`
 * @param alias 该端在 SQL 里的别名（可选，用于生成给模型看的示例）
 * @param aliasColumn 是否给列加双引号
 */
export function conditionSql(c: RelationCondition, alias = "", aliasColumn = true): string {
  const col = `${alias ? alias + "." : ""}${aliasColumn ? ident(c.column) : c.column}`;
  if (c.op === "IS NULL" || c.op === "IS NOT NULL") return `${col} ${c.op}`;
  if (c.op === "IN" || c.op === "NOT IN") {
    return `${col} ${c.op} (${c.values.map(literal).join(", ")})`;
  }
  return `${col} ${c.op} ${literal(c.values[0] ?? "")}`;
}

/**
 * 生成完整的 ON 条件（关联列配对 + 附加条件）。
 * @param aliases 「多端」和「一端」的别名；传空串则不加前缀
 */
export function onCondition(
  leftTable: string,
  leftCols: string[],
  rightTable: string,
  rightCols: string[],
  conditions: RelationCondition[] = [],
  aliasColumn = true,
): string {
  const head = leftCols.map(
    (c, i) => `${leftTable ? leftTable + "." : ""}${aliasColumn ? ident(c) : c} = ${rightTable ? rightTable + "." : ""}${aliasColumn ? ident(rightCols[i]) : rightCols[i]}`,
  );
  const extra = conditions.map((c) => conditionSql(c, c.side === "LEFT" ? leftTable : rightTable, aliasColumn));
  return [...head, ...extra].join(" AND ");
}

/** 词法校验：列名只允许常规标识符字符（存储前再兜一道，避免怪字符进 SQL） */
export function isValidColumnName(name: string): boolean {
  return /^[\p{L}\p{N}_$]{1,128}$/u.test(name);
}

/** 校验条件里涉及的列都确实存在 */
export function columnsInConditions(conditions: RelationCondition[]): { left: string[]; right: string[] } {
  return {
    left: conditions.filter((c) => c.side === "LEFT").map((c) => c.column),
    right: conditions.filter((c) => c.side === "RIGHT").map((c) => c.column),
  };
}
