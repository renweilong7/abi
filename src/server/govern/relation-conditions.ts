/**
 * 关联附加条件：写进 JOIN 的 ON 子句，例如
 *   LEFT JOIN dim_customer c ON o.customer_id = c.id AND c.status = 1
 *
 * 为什么不用自由文本 SQL：
 *   SQL 闸门只校验模型产出的最终语句，人工填的片段绕过了那层检查，可能夹带子查询
 *   或 `1=1 OR EXISTS(...)` 之类的东西，把数据授权绕过去。这里只接受
 *   「列 op 字面量」的结构化条件，生成出来的 SQL 必然是一个简单谓词。
 *
 * 表达式支持：= != > >= < <= IN NOT IN IS NULL IS NOT NULL（见 predicate.ts）
 */
import {
  CONDITION_OPS,
  checkPredicates,
  identSql,
  isMultiValueOp,
  isNoValueOp,
  literalSql,
  normalizeOp,
  predicateSql,
  type ConditionOp,
  type Predicate,
} from "./predicate";

export { CONDITION_OPS, isMultiValueOp, isNoValueOp, literalSql, predicateSql };
export type { ConditionOp };

/** 条件作用在哪一端：LEFT = 多端，RIGHT = 一端 */
export type ConditionSide = "LEFT" | "RIGHT";

export type RelationCondition = {
  side: ConditionSide;
  column: string;
  op: ConditionOp;
  /** 字面量值；IS NULL / IS NOT NULL 时为空数组；IN / NOT IN 为多个 */
  values: string[];
};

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
    // 值形态与表级默认筛选共用同一套规则（ON 上不放 BETWEEN：跨库布尔求值口径不一）
    if (c.op === "BETWEEN") return `${label}：关联附加条件不支持 BETWEEN`;
    const err = checkPredicates([{ column: c.column, op: c.op, values: c.values }], available[c.side]);
    if (err) return `${label}：${err.replace(/^条件 1：/, "")}`;
  }
  return null;
}

/** 标识符加引号，避免列名是保留字或含特殊字符 */
function ident(name: string): string {
  return identSql(name);
}

/**
 * 生成单个条件：`alias."col" = 1`
 * @param alias 该端在 SQL 里的别名（可选，用于生成给模型看的示例）
 * @param aliasColumn 是否给列加双引号
 */
export function conditionSql(c: RelationCondition, alias = "", aliasColumn = true): string {
  const p: Predicate = { column: c.column, op: normalizeOp(c.op) ?? "=", values: c.values };
  return predicateSql(p, alias, aliasColumn);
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
  /**
   * 只配对**两端都有的**下标。
   *
   * 以前直接 `rightCols[i]`：两个数组长度不一致时（编辑初期先选了本表 2 列、
   * 对端还没选完）会拿到 `undefined` 传给 `identSql`，在渲染层直接抛
   * `Cannot read properties of undefined (reading 'replace')`，整个面板白屏。
   *
   * 这里给出确定行为：不成对的列不生成任何 SQL 片段。真正的「列数不一致」
   * 由调用方用 `isPairingComplete()` 判断并展示提示——SQL 生成器不该替 UI 做校验。
   */
  const pairCount = Math.min(leftCols.length, rightCols.length);
  const head: string[] = [];
  for (let i = 0; i < pairCount; i++) {
    const l = leftCols[i];
    const r = rightCols[i];
    if (!l || !r) continue;
    head.push(
      `${leftTable ? leftTable + "." : ""}${aliasColumn ? ident(l) : l} = ${rightTable ? rightTable + "." : ""}${aliasColumn ? ident(r) : r}`,
    );
  }
  const extra = conditions.map((c) => conditionSql(c, c.side === "LEFT" ? leftTable : rightTable, aliasColumn));
  return [...head, ...extra].join(" AND ");
}

/**
 * 两端是否已经配成完整的一对一配对。
 *
 * UI 用它决定「显示 JOIN 条件」还是「提示列数不一致」，
 * 而不是靠比较两个数组长度后再去生成可能缺段的 SQL。
 */
export function isPairingComplete(leftCols: string[], rightCols: string[]): boolean {
  return leftCols.length > 0 && leftCols.length === rightCols.length;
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
