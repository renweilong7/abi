/**
 * 两阶段问数的编排：把「宽表计划」的模型产出校验、拉宽、第二阶段拼装串起来。
 *
 * 这里保持纯逻辑（不碰数据库、不调模型），便于单测；
 * ask.ts 只负责取数据、调模型、执行。
 */
import type { RelationEdge, TableRef } from "./wide-plan";

export type ResolvedPlan = {
  baseTableId: string;
  joins: { tableId: string; columns: string[] }[];
  keepColumns: { tableId: string; column: string; alias: string }[];
  /** 结构化过滤条件，落到 SELECT 的 WHERE 上（第一层不做聚合，所以安全） */
  filters: { tableId: string; column: string; op: string; value?: string | string[] }[];
  complexity: "simple" | "complex";
};

export type ResolveResult = { ok: true; plan: ResolvedPlan; notes: string[] } | { ok: false; reason: string };

/**
 * 校验模型给的宽表计划，并把 "表名.列名" 解析成 tableId/column。
 *
 * 规则：
 *   - 所有涉及的表必须在候选表内（授权 + 召回过滤后的集合）
 *   - base 必须存在，若模型没给则从关联关系推导
 *   - keepColumns 的每一列必须真实存在于对应表
 *   - 至少要有一列输出
 */
export function resolvePlan(
  raw: {
    base?: string;
    joins?: { table?: string; columns?: string[] }[];
    keepColumns?: string[];
    filters?: { table?: string; column?: string; op?: string; value?: string | string[] }[];
    complexity?: string;
  },
  candidates: { table: TableRef; columns: Set<string> }[],
  edges: RelationEdge[],
  derivedBase: string | null,
): ResolveResult {
  const notes: string[] = [];
  const byName = new Map(candidates.map((c) => [c.table.name.toLowerCase(), c]));
  const byId = new Map(candidates.map((c) => [c.table.id, c]));

  const resolveTable = (name?: string): { id: string; columns: Set<string> } | null => {
    if (!name) return null;
    const key = name.toLowerCase().trim();
    // 允许带 schema 前缀：main.fact_orders
    const tail = key.split(".").pop() ?? key;
    const hit = byName.get(key) ?? byName.get(tail);
    return hit ? { id: hit.table.id, columns: hit.columns } : null;
  };

  // ---- base
  let baseId: string | null = null;
  if (raw.base) {
    const b = resolveTable(raw.base);
    if (!b) return { ok: false, reason: `宽表基底表 ${raw.base} 不在候选表内` };
    baseId = b.id;
  } else {
    baseId = derivedBase;
    if (baseId) notes.push("模型未指定基底表，已按关联关系推导为「多」端表");
  }
  if (!baseId) return { ok: false, reason: "无法确定宽表基底表" };

  // ---- joins
  const joins: { tableId: string; columns: string[] }[] = [];
  for (const j of raw.joins ?? []) {
    const t = resolveTable(j.table);
    if (!t) return { ok: false, reason: `关联表 ${j.table} 不在候选表内` };
    if (t.id === baseId) continue;
    if (joins.some((x) => x.tableId === t.id)) continue;
    joins.push({ tableId: t.id, columns: (j.columns ?? []).map(String) });
  }

  // ---- keepColumns
  const keepColumns: { tableId: string; column: string; alias: string }[] = [];
  const seenAlias = new Set<string>();
  const addColumn = (tableName: string, column: string) => {
    const t = resolveTable(tableName);
    if (!t) return `输出列 ${tableName}.${column} 的表不在候选表内`;
    if (!t.columns.has(column)) return `表 ${tableName} 没有字段 ${column}`;
    const alias = `${tableName.split(".").pop()}.${column}`.replace(/\./g, "_");
    if (seenAlias.has(alias)) return null;
    seenAlias.add(alias);
    keepColumns.push({ tableId: t.id, column, alias });
    return null;
  };

  for (const spec of raw.keepColumns ?? []) {
    const s = String(spec).trim();
    const dot = s.lastIndexOf(".");
    if (dot <= 0) {
      // 没写表名：按 base 表解析
      const base = byId.get(baseId)!;
      const err = addColumn(base.table.name, s);
      if (err) return { ok: false, reason: err };
      continue;
    }
    const err = addColumn(s.slice(0, dot), s.slice(dot + 1));
    if (err) return { ok: false, reason: err };
  }

  // joins 里声明了列但没进 keepColumns 的，补进来
  for (const j of joins) {
    const t = byId.get(j.tableId)!;
    for (const col of j.columns) {
      const err = addColumn(t.table.name, col);
      if (err) return { ok: false, reason: err };
    }
  }

  if (keepColumns.length === 0) return { ok: false, reason: "宽表没有选择任何输出列" };

  // ---- filters
  const filters: ResolvedPlan["filters"] = [];
  for (const f of raw.filters ?? []) {
    if (!f || !f.column) continue;
    const t = resolveTable(f.table) ?? { id: baseId, columns: byId.get(baseId)!.columns };
    if (!t.columns.has(f.column)) {
      return { ok: false, reason: `过滤条件引用了不存在的字段 ${f.table ?? ""}.${f.column}` };
    }
    filters.push({ tableId: t.id, column: f.column, op: String(f.op || "="), value: f.value });
  }

  return {
    ok: true,
    plan: { baseTableId: baseId, joins, keepColumns, filters, complexity: raw.complexity === "complex" ? "complex" : "simple" },
    notes,
  };
}
