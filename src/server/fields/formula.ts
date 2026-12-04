/**
 * 派生字段（指标）的公式：类型、校验、类型推导、SQL 编译
 *
 * 设计（docs/field-entity-design.md §2.3）：
 *   公式是**结构化的表达式树**，不是自由文本。只允许：
 *     - 引用输入（带别名的字段）
 *     - 四则运算 + - * /
 *     - 聚合函数 sum / count / count_distinct / avg / max / min
 *     - 括号（由树结构天然表达）
 *   **不允许**自由 SQL 片段、子查询、JOIN——否则依赖图与类型推导都无从建立。
 *
 * 自然语言描述（derived_fields.description）与公式分开：描述给人看，**不参与执行**。
 */
import type { Dialect } from "@/server/connectors";

/** 确定性类型：派生字段的输出类型由公式自底向上推导 */
export type FieldType = "string" | "integer" | "decimal" | "percentage" | "boolean" | "timestamp";

export type AggFn = "sum" | "count" | "count_distinct" | "avg" | "max" | "min";

export type FormulaNode =
  /** 引用一个输入（inputs 里的 alias） */
  | { op: "ref"; alias: string }
  /** 对表达式做聚合 */
  | { op: "agg"; fn: AggFn; arg?: FormulaNode }
  /** 二元运算 */
  | { op: "add" | "sub" | "mul" | "div"; left: FormulaNode; right: FormulaNode }
  /** 数字字面量 */
  | { op: "num"; value: number };

export type DerivedInput = {
  /** 公式里引用的名字，如 price / qty */
  alias: string;
  /** 指向 fields.id（原生字段或另一个派生字段） */
  fieldId: string;
};

/** 公式里允许出现的最大嵌套深度，防止病态输入 */
const MAX_DEPTH = 12;

/* ------------------------------------------------------------------ 校验 */

export type FormulaIssue = { path: string; message: string };

/**
 * 校验公式结构。返回空数组表示合法。
 * 只做结构校验与引用校验，类型推导见 inferType。
 */
export function validateFormula(formula: unknown, inputs: DerivedInput[]): FormulaIssue[] {
  const issues: FormulaIssue[] = [];
  const aliases = new Set(inputs.map((i) => i.alias));

  // 1) 输入本身合法
  for (const [i, input] of inputs.entries()) {
    if (!input.alias || !input.alias.trim()) issues.push({ path: `inputs[${i}].alias`, message: "输入别名不能为空" });
    if (!input.fieldId) issues.push({ path: `inputs[${i}].fieldId`, message: "输入必须选择一个字段" });
  }
  const dup = inputs.map((i) => i.alias).filter((a, i, arr) => a && arr.indexOf(a) !== i);
  for (const a of new Set(dup)) issues.push({ path: "inputs", message: `输入别名重复：${a}` });

  // 2) 公式结构合法
  const walk = (node: unknown, path: string, depth: number) => {
    if (depth > MAX_DEPTH) {
      issues.push({ path, message: "公式嵌套过深" });
      return;
    }
    if (!node || typeof node !== "object") {
      issues.push({ path, message: "公式节点必须是对象" });
      return;
    }
    const n = node as Record<string, unknown>;
    switch (n.op) {
      case "ref":
        if (typeof n.alias !== "string" || !n.alias) {
          issues.push({ path, message: "引用的输入别名不能为空" });
        } else if (!aliases.has(n.alias)) {
          issues.push({ path, message: `引用了不存在的输入：${n.alias}` });
        }
        return;
      case "num":
        if (typeof n.value !== "number" || !Number.isFinite(n.value)) {
          issues.push({ path, message: "字面量必须是有限数字" });
        }
        return;
      case "agg": {
        const fns: AggFn[] = ["sum", "count", "count_distinct", "avg", "max", "min"];
        if (typeof n.fn !== "string" || !fns.includes(n.fn as AggFn)) {
          issues.push({ path, message: `不支持的聚合函数：${String(n.fn)}` });
        }
        // count(*) 允许省略 arg
        if (n.fn === "count" && n.arg === undefined) return;
        if (n.arg === undefined) {
          issues.push({ path, message: `${String(n.fn)} 必须带参数` });
          return;
        }
        walk(n.arg, `${path}.arg`, depth + 1);
        return;
      }
      case "add":
      case "sub":
      case "mul":
      case "div":
        walk(n.left, `${path}.left`, depth + 1);
        walk(n.right, `${path}.right`, depth + 1);
        return;
      default:
        issues.push({ path, message: `不支持的运算：${String(n.op)}` });
    }
  };
  walk(formula, "formula", 0);

  return issues;
}

/** 公式是否含有聚合（含聚合的公式是"指标"，纯四则运算的是"计算列"） */
export function hasAgg(node: FormulaNode | null | undefined): boolean {
  if (!node) return false;
  switch (node.op) {
    case "ref":
    case "num":
      return false;
    case "agg":
      return true;
    case "add":
    case "sub":
    case "mul":
    case "div":
      return hasAgg(node.left) || hasAgg(node.right);
  }
}

/* ------------------------------------------------------------------ 类型推导 */

/**
 * 由输入类型自底向上推导输出类型。
 *
 * 规则（与 §2.4 一致）：
 *   sum/avg/max/min(数值)  → decimal（原样保留小数的含义）
 *   count*                 → integer
 *   整数 ± 整数            → integer，其余 → decimal
 *   任意 / 任意            → decimal；右操作数是**百分比常量**时 → percentage
 */
export function inferType(formula: FormulaNode, typeOf: (alias: string) => FieldType): FieldType {
  switch (formula.op) {
    case "ref":
      return typeOf(formula.alias);
    case "num":
      return Number.isInteger(formula.value) ? "integer" : "decimal";
    case "agg":
      if (formula.fn === "count" || formula.fn === "count_distinct") return "integer";
      return "decimal";
    case "div": {
      const left = inferType(formula.left, typeOf);
      const right = inferType(formula.right, typeOf);
      // x / 100、x / 1000 这类固定比例，视为百分比
      const divisor = literalNumber(formula.right);
      if (divisor && (divisor === 100 || divisor === 1000 || divisor === 10000)) return "percentage";
      return left === right && left === "integer" ? "decimal" : "decimal";
    }
    case "mul":
    case "add":
    case "sub": {
      const left = inferType(formula.left, typeOf);
      const right = inferType(formula.right, typeOf);
      if (left === "percentage" || right === "percentage") return "percentage";
      if (left === "integer" && right === "integer") return "integer";
      if (left === "boolean" || right === "boolean") return "integer";
      return "decimal";
    }
  }
}

function literalNumber(node: FormulaNode): number | null {
  return node.op === "num" ? node.value : null;
}

/** 类型 → 默认展示格式（用户可在 derived_fields.formatOverride 覆盖） */
export function formatOfType(type: FieldType): "number" | "currency" | "percent" | "integer" {
  switch (type) {
    case "integer":
      return "integer";
    case "percentage":
      return "percent";
    case "decimal":
      return "number";
    default:
      return "number";
  }
}

/* ------------------------------------------------------------------ 编译成 SQL */

/**
 * 把公式编译成一段 SQL 表达式。
 *
 * `renderRef(alias)` 由调用方提供：它在自己的作用域里决定这个输入怎么落成 SQL
 * （同表 → `t.col`；跨表 → 走 JOIN 后的别名）。
 *
 * `dialect` 只影响除零保护：SQLite 与 MySQL 的默认行为不同，统一用 NULLIF 归零。
 */
export function compileFormula(
  formula: FormulaNode,
  renderRef: (alias: string) => string,
  dialect: Dialect,
  aggAlias = "",
): string {
  const compile = (node: FormulaNode): string => {
    switch (node.op) {
      case "ref":
        return renderRef(node.alias);
      case "num":
        return String(node.value);
      case "agg": {
        const fn = node.fn;
        if (fn === "count" && !node.arg) return "COUNT(*)";
        const inner = node.arg ? compile(node.arg) : "";
        switch (fn) {
          case "count":
            return `COUNT(${inner})`;
          case "count_distinct":
            return `COUNT(DISTINCT ${inner})`;
          case "sum":
            return `SUM(${distinctIfAggregated(inner, aggAlias)})`;
          case "avg":
            return `AVG(${inner})`;
          case "max":
            return `MAX(${inner})`;
          case "min":
            return `MIN(${inner})`;
        }
        return inner;
      }
      case "add":
        return `(${compile(node.left)} + ${compile(node.right)})`;
      case "sub":
        return `(${compile(node.left)} - ${compile(node.right)})`;
      case "mul":
        return `(${compile(node.left)} * ${compile(node.right)})`;
      case "div":
        // 除零保护：分母为 0 时得 NULL，避免整条查询报错或得 Inf
        return `(${compile(node.left)} / NULLIF(${compile(node.right)}, 0))`;
    }
  };
  void dialect; // 目前各方言统一用 NULLIF，保留参数以备后续方言差异
  return compile(formula);
}

/** 聚合函数的参数不需要二次去重，这里保留占位以便未来支持"先聚合后去重" */
function distinctIfAggregated(inner: string, _alias: string): string {
  return inner;
}

/* ------------------------------------------------------------------ 依赖图 */

/** 收集公式里引用到的输入别名（用于建立父子指标依赖） */
export function referencedAliases(formula: FormulaNode): string[] {
  const out = new Set<string>();
  const walk = (node: FormulaNode) => {
    switch (node.op) {
      case "ref":
        out.add(node.alias);
        return;
      case "num":
        return;
      case "agg":
        if (node.arg) walk(node.arg);
        return;
      default:
        walk(node.left);
        walk(node.right);
    }
  };
  walk(formula);
  return [...out];
}

/**
 * 循环依赖检测：给定「字段 id → 它引用的字段 id 列表」，判断把 edge 加进去会不会成环。
 * 返回成环的路径（不含则返回 null）。
 */
export function findCycle(
  deps: Map<string, string[]>,
  from: string,
  to: string,
): string[] | null {
  // 若从 `to` 出发能走到 `from`，则 from → to 这条边会成环
  const path: string[] = [];
  const seen = new Set<string>();
  const dfs = (node: string): boolean => {
    if (node === from) {
      path.push(node);
      return true;
    }
    if (seen.has(node)) return false;
    seen.add(node);
    for (const next of deps.get(node) ?? []) {
      if (dfs(next)) {
        path.unshift(node);
        return true;
      }
    }
    return false;
  };
  if (dfs(to)) return [from, ...path];
  return null;
}
