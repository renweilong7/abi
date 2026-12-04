/**
 * 维度退化（lookup）展开
 *
 * ## 要解决的问题
 *
 * **字段存在，但取值对不上。**
 *
 *   node_price 表：info_date、name（存编码 0001）、price
 *   dim_node 表：code（0001）、node_name（奉天）
 *   用户问「昨天奉天的电价」→ 三个列都命中，看起来信息齐全，
 *   但 name 存的是编码，「奉天」是名称，直接过滤会查出 0 行或错数。
 *
 * 召回能把 dim_node 送到模型面前（靠样例值命中），但**召回不知道它是拿来翻译编码的**；
 * 模型也未必会把 dim_node 写进 IR。于是这类关系需要治理层显式声明、引擎确定性展开。
 *
 * ## 设计
 *
 * 退化信息**挂在关联关系上**，不新建独立实体：
 *
 *   semantic_relations: order.user_id → user.id, role="lookup", display=["user_name"]
 *
 * IR 里用到 `order.user_id` → 引擎**自动**：
 *   1. 把 user 表接进来（LEFT JOIN，方向必须是「多→一」）
 *   2. 把 displayColumns 带进宽表，列名统一为 `表名_列名`
 *
 * ## 三条强制约束
 *
 *   1. lookup 边必须是 many_to_one —— 否则会放大行数、影响聚合
 *   2. displayColumns 必须真实存在且已启用
 *   3. 只展开 1 层，不递归（避免退化链炸出大宽表）
 *
 * 背景：lookup（维度退化）的设计意图已失效，原设计稿不在仓库内；以本注释的三条约束为准。
 */

/** 一条可展开的退化边（由 GraphEdge 过滤出来） */
export type LookupEdge = {
  /** 「多」端表（物理表名） */
  fromTable: string;
  /** 连接列（多端表上的列） */
  fromColumns: string[];
  /** 「一」端表（被接进来的展示表） */
  toTable: string;
  /** 连接列（一端表上的列） */
  toColumns: string[];
  /** 要带出的展示列 */
  displayColumns: string[];
  conditions: { column: string; op: string; values: string[]; side: "LEFT" | "RIGHT" }[];
};

/** 展开结果里新增的一列 */
export type ExpandedColumn = {
  /** 宽表列名：`表名_列名` */
  alias: string;
  table: string;
  column: string;
  /** 由哪条退化边带出来（排查用） */
  via: string;
};

/** 触发展开的原因（用于轨迹展示） */
export type LookupTrigger = {
  /** 哪张表的哪一列触发了 */
  fromTable: string;
  fromColumn: string;
  /** 接进来的表与带出的列 */
  toTable: string;
  columns: ExpandedColumn[];
};

/**
 * 找出 IR 用到的列里、需要触发退化展开的那些。
 *
 * @param refs      IR 的 ref 列表（表名 + 列名）
 * @param lookups   全部可用的退化边
 * @param world     表 → 启用列，用于校验 displayColumns 真实存在
 * @returns 需要新增的退化边（去重，且已按「只展开 1 层」裁剪）
 */
export function planLookups(args: {
  refs: { table: string; columns: string[] }[];
  lookups: LookupEdge[];
  /** 表名(小写) → 启用列集合 */
  world: Map<string, Set<string>>;
}): { triggers: LookupTrigger[]; error?: string } {
  const { refs, lookups, world } = args;
  const triggers: LookupTrigger[] = [];
  /** 已经接进来的表（小写）：同一张表只展开一次，避免重复 JOIN */
  const joined = new Set(refs.map((r) => r.table.toLowerCase()));

  for (const ref of refs) {
    const usedCols = new Set(ref.columns);
    /**
     * 只从 **IR 里已有的表** 出发找退化边 —— 这就是「只展开 1 层」：
     * 被接进来的表不会再遍历一遍（那会形成退化链）。
     */
    for (const edge of lookups) {
      if (edge.fromTable.toLowerCase() !== ref.table.toLowerCase()) continue;
      // IR 用到了连接列才展开
      const hit = edge.fromColumns.find((c) => usedCols.has(c));
      if (!hit) continue;
      // 目标表已在 IR 里（或已被别的边带进来）→ 不重复 JOIN
      const toKey = edge.toTable.toLowerCase();
      if (joined.has(toKey)) continue;

      // 展示列必须真实存在且启用
      const cols = world.get(toKey);
      if (!cols) return { triggers: [], error: `退化目标表 ${edge.toTable} 不在当前数据源内` };
      const missing = edge.displayColumns.filter((c) => !cols.has(c));
      if (missing.length) {
        return { triggers: [], error: `退化目标表 ${edge.toTable} 没有列：${missing.join("、")}` };
      }
      if (edge.displayColumns.length === 0) continue;

      const columns: ExpandedColumn[] = edge.displayColumns.map((c) => ({
        // 用「表名_列名」：两张 lookup 表的同名 name 列不会退化成 name / name1 无法辨识
        alias: `${edge.toTable.toLowerCase()}_${c}`.replace(/[^\w\u4e00-\u9fa5]/g, "_"),
        table: edge.toTable,
        column: c,
        via: `${edge.fromTable}.${hit} → ${edge.toTable}.${edge.toColumns.join(",")}`,
      }));

      triggers.push({ fromTable: ref.table, fromColumn: hit, toTable: edge.toTable, columns });
      joined.add(toKey);
    }
  }

  return { triggers };
}
