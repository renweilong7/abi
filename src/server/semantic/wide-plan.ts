/**
 * 宽表计划（Wide Table Plan）
 *
 * 两阶段问数的第一层：
 *   ① 模型只决定「要哪些表的哪些字段」，不写 JOIN
 *   ② 由本模块用配置好的关联关系确定性组装出拉宽 SQL（CTE）
 *   ③ 第二层模型在这张宽表上做任意复杂计算
 *
 * 为什么拆两层：JOIN 是最容易错且错了最难发现的部分（复合键、连接方向、附加条件），
 * 而聚合/窗口函数是最需要模型自由发挥的部分。前者确定性生成，后者放任模型。
 */
import { parseCols } from "@/server/govern/relation-cols";
import { parseConditions, type RelationCondition } from "@/server/govern/relation-conditions";

/** 模型产出的宽表计划（未经校验） */
export type RawPlan = {
  base?: string;
  /** 要关联进来的表 */
  joins?: { table: string; columns?: string[] }[];
  /** 必须输出的列，格式 "表.列" 或 "列" */
  keepColumns?: string[];
  /** 结构化过滤条件 */
  filters?: { table?: string; column: string; op: string; value?: string | string[] }[];
  /** 模型自评：本次是否需要第二层复杂计算 */
  complexity?: "simple" | "complex";
};

export type PlanError = { field: string; message: string };

/** 关联关系的最小投影（避免把 drizzle 的行类型带进纯函数） */
export type RelationEdge = {
  leftTableId: string;
  leftColumn: string;
  rightTableId: string;
  rightColumn: string;
  conditions: string;
  joinType: string;
};

export type TableRef = { id: string; name: string; schema: string };

/** 从候选表 + 关联边里推导 base 表：所有边里都位于「多端」的那张表 */
export function deriveBase(
  candidateIds: string[],
  edges: RelationEdge[],
): { baseId: string | null; reason: string } {
  if (candidateIds.length === 0) return { baseId: null, reason: "没有候选表" };
  if (candidateIds.length === 1) return { baseId: candidateIds[0], reason: "只有一张表" };

  const inCandidates = edges.filter(
    (e) => candidateIds.includes(e.leftTableId) && candidateIds.includes(e.rightTableId),
  );
  if (inCandidates.length === 0) {
    return { baseId: null, reason: "候选表之间没有配置关联关系，无法拉宽" };
  }

  // 每张表作为「一端」被指向的次数：次数为 0 的表就是多端根
  const asRight = new Set(inCandidates.map((e) => e.rightTableId));
  const roots = candidateIds.filter((id) => !asRight.has(id));

  if (roots.length === 1) {
    return { baseId: roots[0], reason: "唯一的「多」端表" };
  }
  if (roots.length > 1) {
    // 多个根 → 星型里挑被引用最多的那个（更可能是事实表）
    const score = (id: string) => inCandidates.filter((e) => e.rightTableId === id).length;
    const sorted = [...roots].sort((a, b) => score(b) - score(a));
    return {
      baseId: sorted[0],
      reason: `存在多个「多」端表（${roots.length} 个），选取被关联最多的一张`,
    };
  }
  // 环：所有表都被指向，退化为候选表里出现在 left 最多的一张
  const leftCount = (id: string) => inCandidates.filter((e) => e.leftTableId === id).length;
  const sorted = [...candidateIds].sort((a, b) => leftCount(b) - leftCount(a));
  return { baseId: sorted[0] ?? null, reason: "关联关系成环，退化选取左端次数最多的表" };
}

/**
 * 从 base 出发，用 BFS 找出把目标表接进来的 JOIN 路径。
 * 返回按加入顺序排列的 JOIN 步骤；无法连通的表放进 unreachable。
 */
export function planJoins(
  baseId: string,
  targetIds: string[],
  edges: RelationEdge[],
): { steps: { edge: RelationEdge; fromId: string; toId: string }[]; unreachable: string[] } {
  const steps: { edge: RelationEdge; fromId: string; toId: string }[] = [];
  const reached = new Set<string>([baseId]);
  const remaining = new Set(targetIds.filter((id) => id !== baseId));

  // 反复扫描，直到没有新表能接入（支持链式 order_lines → orders → customers）
  let progressed = true;
  while (remaining.size > 0 && progressed) {
    progressed = false;
    for (const id of Array.from(remaining)) {
      const edge = edges.find(
        (e) =>
          // 方向必须是从已连通的一侧指向目标，且已连通侧是多端
          ((e.leftTableId === id && reached.has(e.rightTableId)) ||
            (e.rightTableId === id && reached.has(e.leftTableId))),
      );
      if (!edge) continue;
      const fromId = edge.leftTableId === id ? edge.rightTableId : edge.leftTableId;
      steps.push({ edge, fromId, toId: id });
      reached.add(id);
      remaining.delete(id);
      progressed = true;
    }
  }
  return { steps, unreachable: Array.from(remaining) };
}

/** 关联边的方向修正：确保 SQL 里总是「已连通的表 = 多端」在左 */
export function edgeAsJoin(
  step: { edge: RelationEdge; fromId: string; toId: string },
  nameOf: (id: string) => string,
  aliasOf: (id: string) => string,
): { sql: string; joinType: string } {
  const { edge, toId } = step;
  // 目标表在左边（多端）还是右边（一端）
  const targetIsLeft = edge.leftTableId === toId;
  const targetCols = parseCols(targetIsLeft ? edge.leftColumn : edge.rightColumn);
  const otherCols = parseCols(targetIsLeft ? edge.rightColumn : edge.leftColumn);
  const targetAlias = aliasOf(toId);
  const otherAlias = aliasOf(targetIsLeft ? edge.rightTableId : edge.leftTableId);
  const conds: RelationCondition[] = parseConditions(edge.conditions);
  void nameOf;

  const on = targetCols.map((c, i) => `${targetAlias}."${c}" = ${otherAlias}."${otherCols[i]}"`);
  // 附加条件里的 side 是「左表/右表」语义，要按实际朝向映射到别名
  for (const c of conds) {
    const alias = c.side === "LEFT" ? (targetIsLeft ? targetAlias : otherAlias) : targetIsLeft ? otherAlias : targetAlias;
    on.push(conditionToString(c, alias));
  }

  return {
    sql: on.join(" AND "),
    joinType: edge.joinType === "inner" ? "INNER JOIN" : "LEFT JOIN",
  };
}

function conditionToString(c: RelationCondition, alias: string): string {
  const col = `${alias}."${c.column}"`;
  if (c.op === "IS NULL" || c.op === "IS NOT NULL") return `${col} ${c.op}`;
  const lit = (v: string) =>
    /^-?\d+(\.\d+)?$/.test(v.trim()) || /^(true|false)$/i.test(v.trim())
      ? v.trim()
      : `'${String(v).replace(/'/g, "''")}'`;
  if (c.op === "IN" || c.op === "NOT IN") return `${col} ${c.op} (${c.values.map(lit).join(", ")})`;
  return `${col} ${c.op} ${lit(c.values[0] ?? "")}`;
}
