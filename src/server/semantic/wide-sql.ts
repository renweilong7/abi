/**
 * 拉宽 SQL 组装：把「宽表计划 + 关联关系」翻译成一条确定的 CTE。
 *
 * 产出形如：
 *   WITH w AS (
 *     SELECT o."id" AS "订单ID", c."name" AS "客户名"
 *     FROM "fact_orders" o
 *     LEFT JOIN "dim_customer" c ON o."customer_id" = c."id" AND c."status" = 1
 *   )
 *
 * 第二层模型只能引用 w，碰不到原始表 —— 这是数据授权的关键约束。
 */
import { quoteIdent, type Dialect } from "@/server/connectors";
import { deriveBase, planJoins, edgeAsJoin, type RelationEdge, type TableRef } from "./wide-plan";

/** 宽表在第二层 SQL 里的名字 */
export const WIDE_ALIAS = "w";

export type WideColumnSpec = {
  tableId: string;
  column: string;
  /** 模型/配置给的中文别名；为空则用 表_列 */
  alias: string;
};

export type BuildResult =
  | {
      ok: true;
      sql: string;
      /** 宽表的列清单，用于第二阶段 prompt 和结果回显 */
      columns: WideColumnSpec[];
      baseName: string;
      joinedTables: string[];
      notes: string[];
    }
  | { ok: false; reason: string };

/** 别名生成：取表名去掉常见前缀后的片段，避免保留字与重复 */
function aliasesFor(tables: TableRef[]): Map<string, string> {
  const used = new Set<string>(["w", "t", "select", "from", "where", "group", "order", "by", "join", "on", "and"]);
  const map = new Map<string, string>();
  for (const t of tables) {
    // dim_customer → cust；fact_orders → ord；db.table 只取表名
    const raw = t.name.includes(".") ? t.name.split(".").pop()! : t.name;
    const stripped = raw.replace(/^(dim|fact|ods|dwd|dws|ads|app|public)_/i, "");
    let base = stripped.replace(/[^A-Za-z0-9_]/g, "").replace(/_/g, "").slice(0, 6).toLowerCase() || "tb";
    if (!/^[a-z]/.test(base)) base = `t${base}`;
    let alias = base;
    let n = 1;
    while (used.has(alias)) alias = `${base}${++n}`;
    used.add(alias);
    map.set(t.id, alias);
  }
  return map;
}

/**
 * 组装拉宽 SQL。
 *
 * @param plan     模型产出的计划（已校验过的 raw 形式）
 * @param tables   候选表（id → 名称/schema）
 * @param edges    候选表之间的关联关系
 * @param dialect  方言（决定标识符引号与表名限定）
 * @param whereExtra 额外的行级权限过滤（已渲染好、且带别名）
 */
export function buildWideSql(
  plan: {
    baseTableId: string;
    joins: { tableId: string; columns: string[] }[];
    keepColumns: { tableId: string; column: string; alias: string }[];
  },
  tables: TableRef[],
  edges: RelationEdge[],
  dialect: Dialect,
  whereExtra?: string,
): BuildResult {
  const byId = new Map(tables.map((t) => [t.id, t]));
  const base = byId.get(plan.baseTableId);
  if (!base) return { ok: false, reason: "base 表不在候选表内" };

  const targetIds = plan.joins.map((j) => j.tableId);
  const { steps, unreachable } = planJoins(plan.baseTableId, targetIds, edges);
  if (unreachable.length > 0) {
    const names = unreachable.map((id) => byId.get(id)?.name ?? id);
    return {
      ok: false,
      reason: `表 ${names.join("、")} 与 ${base.name} 之间没有可用的关联关系，无法拉宽；请先在表详情里配置关联`,
    };
  }

  const involved = [base, ...targetIds.map((id) => byId.get(id)!).filter(Boolean)];
  const alias = aliasesFor(involved);
  const aliasOf = (id: string) => alias.get(id) ?? "t";
  const nameOf = (id: string) => byId.get(id)?.name ?? id;

  // SELECT 列表
  const selectList = plan.keepColumns.map((c) => {
    const a = aliasOf(c.tableId);
    const col = quoteIdent(dialect, c.column);
    const label = `"${c.alias.replace(/"/g, '""')}"`;
    return `${a}.${col} AS ${label}`;
  });
  if (selectList.length === 0) return { ok: false, reason: "宽表没有选择任何输出列" };

  const baseSql = quoteIdent(dialect, base.name);
  const lines: string[] = [`SELECT`, `  ${selectList.join(",\n  ")}`, `FROM ${baseSql} ${aliasOf(base.id)}`];

  const joined: string[] = [];
  for (const step of steps) {
    const to = byId.get(step.toId);
    if (!to) continue;
    const j = edgeAsJoin(step, nameOf, aliasOf);
    lines.push(`${j.joinType} ${quoteIdent(dialect, to.name)} ${aliasOf(step.toId)} ON ${j.sql}`);
    joined.push(to.name);
  }

  if (whereExtra) lines.push(`WHERE ${whereExtra}`);

  const notes: string[] = [];
  if (steps.length > 0) notes.push(`以 ${base.name} 为基底拉宽，关联 ${joined.join("、")}`);

  return {
    ok: true,
    sql: `WITH ${WIDE_ALIAS} AS (\n${lines.join("\n").replace(/^/gm, "  ")}\n)`,
    columns: plan.keepColumns,
    baseName: base.name,
    joinedTables: joined,
    notes,
  };
}

export { deriveBase };
