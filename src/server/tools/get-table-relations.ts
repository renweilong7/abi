/**
 * T5 · get_table_relations
 *
 * 意图：**关联子图** —— 这几张表之间是怎么连起来的？
 *
 *   tables=[A] + includeNeighbors  → A 的邻居（浏览：这张表能关联谁）
 *   tables=[A,B,C]                → 只涉及 A/B/C 的关联子图：连通分量、两两之间的关联键与路径、推荐根表
 *
 * 邻居为什么必须显式打开：只传一张表时，「两两之间的关联」是空集，
 * 一个默认就往回倒边、一个默认不倒，会让同一句描述产生两种结果。所以邻居一律由调用方要，
 * 且当 `tables` 全是孤立表时**自动打开**（否则工具什么也不返回，没有意义）。
 *
 * 与 execute_sql 内的 JOIN 治理校验分工：本工具**看关联**，治理校验**判合规**。
 *   - T5：给出「直连 / 需中转 / 接不上」与关联键，并推荐根表（baseTable 的答案）
 *   - T6：在确定要哪些表之后，给出排好序的 JOIN 步骤、fanout 与方向校验
 * 合并成一个工具会让 Agent 在两种模态间切换，增加 prompt 复杂度与误调率（设计文档 §2）。
 *
 * 安全：
 *   - 用 `loadVisibleScope` 算「能看哪些表」，与 search_assets / browse_catalog 同一个答案；
 *   - 只返回两端表都可见的边，只返回 enabled=1 的关联；
 *   - 被拒的表只报数量，不泄露表名。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { semanticRelations } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { loadVisibleScope, type VisibleObject } from "./access-scope";
import { parseCols } from "@/server/govern/relation-cols";
import { describeGrain } from "@/server/govern/grain";
import { onCondition, parseConditions, type RelationCondition } from "@/server/govern/relation-conditions";
import { parseJson } from "@/lib/utils";
import { ToolError, type ToolContext } from "./context";

/** 关联基数（存储里是自由文本，这里收紧成枚举，脏值归为 many_to_one） */
const CARDINALITIES = ["many_to_one", "one_to_one", "one_to_many", "many_to_many"] as const;
type Cardinality = (typeof CARDINALITIES)[number];

/** 表列表上限：pairs 是 O(n²)，超过就得让 Agent 分批问 */
const MAX_TABLES = 10;

export const getTableRelationsInput = z.object({
  datasourceId: z.string().describe("数据源 ID"),
  tables: z
    .array(z.string())
    .min(1)
    .max(MAX_TABLES)
    .describe(
      `要分析关联的 1~${MAX_TABLES} 张表（objectId、物理表名或 schema.表名）。` +
        "单张表 = 看它能关联谁；多张表 = 求这些表之间的关联子图：连通分量、两两之间的关联键与路径、推荐根表",
    ),
  maxHops: z.number().int().min(1).max(3).optional().describe("路径搜索深度上限，默认 2，最大 3"),
  includeNeighbors: z
    .boolean()
    .optional()
    .describe(
      "是否附上这些表在 maxHops 内能关联到的其它表（默认 false：只返回入参表参与的那部分子图）。" +
        "传单张表「看它能关联谁」时要设为 true；若这些表之间本来就没有关联，工具会自动打开",
    ),
  includeUnrelatedKeys: z
    .boolean()
    .optional()
    .describe("接不上的表之间是否列出「同名同类型但未治理的列」作为补配关联的建议（默认 false）"),
});

export type GetTableRelationsInput = z.infer<typeof getTableRelationsInput>;

/* ------------------------------------------------------------------ 输出结构 */

export type TableRef = { objectId: string; name: string; displayName: string; schemaName: string };

/**
 * 表在子图中的事实：身份 + 粒度 + 度数。
 *
 * `grainKeys` / `grain` 只来自治理配置（`objects.grain`），**没配置就是 null**：
 * 判断「JOIN 后会不会放大」靠粒度 × 基数，粒度猜错比没有更糟。
 */
export type TableNodeView = TableRef & {
  ref: string;
  kind: string;
  /** 治理配置的粒度键；null = 未配置 */
  grainKeys: string[] | null;
  /** 粒度的一句话说明（如「一行 = 一个 order_id」）；null = 未配置 */
  grain: string | null;
  degree: number;
  isHub: boolean;
  componentId: number;
};

/** 一条边「从 → 到」的基数；方向由 fromSide / toSide 自带主语，不需要记住存储约定 */
export type EdgeDirection = {
  fromTable: string;
  toTable: string;
  /** from 侧是「多」还是「一」；fromSide="many" 且 toSide="one" 即多→一，JOIN 不放大行数 */
  fromSide: "many" | "one";
  toSide: "many" | "one";
  /**
   * 从 from 走向 to 会不会让行数放大。
   * 等价于 `fromSide === "many" && toSide === "one" ? false : true` —— 直接给结论避免模型自己推。
   */
  growsRows: boolean;
};

export type RelationEdgeView = {
  relationId: string;
  /** 多端（存储的左表）：从这张表出发不放大行数 */
  leftTable: TableRef;
  leftColumns: string[];
  /** 一端（存储的右表） */
  rightTable: TableRef;
  rightColumns: string[];
  /** 两个方向各自的事实，一条边两条（自关联只有一条）。不做消歧，全部交给模型判断 */
  directions: EdgeDirection[];
  /** 连接键的结构化表达：复合键按顺序一一配对 */
  joinKeys: {
    /** 多端列 */
    leftColumn: string;
    /** 一端列 */
    rightColumn: string;
  }[];
  joinType: "left" | "inner";
  role: "join" | "lookup";
  /** lookup 时自动带出的展示列 */
  displayColumns: string[];
  /** 附加条件的可读描述 */
  conditionsDesc: string;
  /**
   * 渲染好的 ON 子句，**直接用真实表名**：`fact_orders."customer_id" = dim_customer."customer_id"`。
   * 别名由模型自己决定；这里不给 l/r/m/o 这类占位符，省掉一次改写、也避免换错。
   * 复合键时各分支用 AND 连接；附加条件（如 `dim_customer."status" = 1`）一并带上。
   */
  onSql: string;
  /** 自关联（parent_id → id 之类）：两端同一张表 */
  isSelfJoin: boolean;
  description: string;
};

export type PairStatus = "direct" | "path" | "bridged" | "disconnected" | "unrelated";

export type TablePair = {
  fromTable: string;
  toTable: string;
  /**
   * - direct       ：有直连边（relationIds 里可能有多条，需用 joinHints 消歧）
   * - path         ：要靠中间表接力，但中间表全在本次 tables 里
   * - bridged      ：要经过**不在本次 tables 里**的表（bridgeTables）
   * - disconnected ：在 maxHops 内没有任何关联路径
   * - unrelated    ：disconnected（或 bridged）且开启了 includeUnrelatedKeys 并发现了疑似同名列
   */
  status: PairStatus;
  /** direct 时的候选关联（>1 条表示同一对表间有多条边） */
  relationIds: string[];
  /** path / bridged 时的最短跳数 */
  hops?: number;
  /** path / bridged 时依次经过的表（含两端） */
  pathTables?: string[];
  /** 不在入参里、但路径必须经过的表 */
  bridgeTables?: string[];
  /** 疑似未治理的关联候选（需要 includeUnrelatedKeys） */
  suggestedKeys?: { leftColumn: string; rightColumn: string; dataType: string }[];
  /** 一句话处置建议（可直接照做：拼 SQL 时按它取连接键与方向） */
  hint: string;
};

export type RelationComponent = {
  id: number;
  tables: string[];
  /** 推荐根表：写 JOIN 时从这张表出发（多端 / 事实表） */
  rootTable: string;
  edgeCount: number;
};

export type GetTableRelationsOutput = {
  tables: TableNodeView[];
  /** 连通分量（单表无关联时也自成一个分量）；第一个分量是主分量 */
  components: RelationComponent[];
  /** 参与子图的边（无向、按 relationId 去重） */
  edges: RelationEdgeView[];
  /** 两两之间的关联结论：n 张表 → n(n-1)/2 条 */
  pairs: TablePair[];
  /** 路径上被补进来的中转表（不在入参里） */
  bridgeTables: string[];
  /** 不在子图里的邻居数量（只给数量，不泄露表名）：非 0 就说明这张表还有别的关联可看 */
  hiddenNeighbors: number;
  warnings: string[];
};

/* ------------------------------------------------------------------ 主流程 */

/** 一条已解析的关联边（DB 行 → 纯数据，避免循环里重复 parse） */
type Edge = {
  id: string;
  leftId: string;
  rightId: string;
  leftColumns: string[];
  rightColumns: string[];
  conditions: RelationCondition[];
  cardinality: Cardinality;
  joinType: "left" | "inner";
  role: "join" | "lookup";
  displayColumns: string[];
  description: string;
};

export async function getTableRelations(input: GetTableRelationsInput, ctx: ToolContext): Promise<GetTableRelationsOutput> {
  const maxHops = input.maxHops ?? 2;
  const includeNeighbors = input.includeNeighbors === true;
  const scope = await loadVisibleScope(ctx, input.datasourceId);

  /* ---------------------------------------------------------- 1. 解析表 */

  const allById = new Map(scope.allObjects.map((o) => [o.id, o]));
  const resolve = (raw: string): VisibleObject | undefined => {
    const want = raw.trim().toLowerCase();
    const hit =
      allById.get(raw.trim()) ??
      scope.allObjects.find((o) => o.name.toLowerCase() === want) ??
      scope.allObjects.find((o) => `${o.schemaName}.${o.name}`.toLowerCase() === want);
    // 只认可见对象：missing 的、权限外的都当作「找不到 / 不可用」
    return hit && scope.visibleById.has(hit.id) ? hit : undefined;
  };

  const resolved: VisibleObject[] = [];
  const notFound: string[] = [];
  const duplicated: string[] = [];
  for (const raw of input.tables) {
    const o = resolve(raw);
    if (!o) {
      notFound.push(raw);
      continue;
    }
    if (resolved.some((x) => x.id === o.id)) {
      duplicated.push(o.name);
      continue;
    }
    resolved.push(o);
  }
  if (notFound.length > 0) {
    /**
     * 找不到与没权限要分开报：前者是表名写错（应该去搜），后者是权限问题（不该去搜）。
     * 没权限时不点名被拒的表，只给数量。
     */
    const hidden = notFound.filter((raw) => {
      const want = raw.trim().toLowerCase();
      const o = allById.get(raw.trim()) ??
        scope.allObjects.find((x) => x.name.toLowerCase() === want) ??
        scope.allObjects.find((x) => `${x.schemaName}.${x.name}`.toLowerCase() === want);
      return o !== undefined;
    });
    if (hidden.length > 0) {
      throw new ToolError(`${hidden.length} 张表不在你的访问范围内（或已在源端删除）`, "forbidden", [
        "用 list_datasources 确认可访问的数据源与表范围",
        "用 search_assets / browse_catalog 检索你有权访问的表",
      ]);
    }
    throw new ToolError(`数据源内找不到表：${notFound.join("、")}`, "not_found", [
      "用 search_assets 检索表名，或用 browse_catalog 浏览可见表",
    ]);
  }
  if (resolved.length === 0) {
    throw new ToolError("没有可用的表", "invalid_input", ["至少传一张你能访问的表"]);
  }

  const warnings: string[] = [];
  if (duplicated.length > 0) warnings.push(`重复的表已合并：${deduplicated(duplicated).join("、")}`);

  const idOf = new Map(resolved.map((o) => [o.name.toLowerCase(), o.id]));
  const requested = new Set(resolved.map((o) => o.id));

  /* ---------------------------------------------------------- 2. 关联图（只留可见边） */

  const rows = await db
    .select()
    .from(semanticRelations)
    .where(and(eq(semanticRelations.leftDatasourceId, input.datasourceId), eq(semanticRelations.enabled, 1)));

  const edges: Edge[] = [];
  for (const r of rows) {
    if (!scope.visibleIds.has(r.leftTableId) || !scope.visibleIds.has(r.rightTableId)) continue;
    edges.push({
      id: r.id,
      leftId: r.leftTableId,
      rightId: r.rightTableId,
      leftColumns: parseCols(r.leftColumn),
      rightColumns: parseCols(r.rightColumn),
      conditions: parseConditions(r.conditions),
      cardinality: (CARDINALITIES as readonly string[]).includes(r.cardinality)
        ? (r.cardinality as Cardinality)
        : "many_to_one",
      joinType: r.joinType === "inner" ? "inner" : "left",
      role: r.role === "lookup" ? "lookup" : "join",
      displayColumns: parseJson<string[]>(r.displayColumns, []),
      description: r.description,
    });
  }
  const edgeById = new Map(edges.map((e) => [e.id, e]));

  /** 邻接表：objectId → [{ edge, otherId }]，自关联会出现两次（自己连自己） */
  const adj = new Map<string, { edge: Edge; otherId: string }[]>();
  const link = (from: string, to: string, edge: Edge) => {
    const list = adj.get(from) ?? [];
    list.push({ edge, otherId: to });
    adj.set(from, list);
  };
  for (const e of edges) {
    // 自关联只用来看「这条边存在」，不参与寻路（自己连自己带不到新表上）
    if (e.leftId === e.rightId) continue;
    link(e.leftId, e.rightId, e);
    link(e.rightId, e.leftId, e);
  }

  /* ---------------------------------------------------------- 3. 入参表两两之间的路径 */

  const pairs: TablePair[] = [];
  /** 所有在路径上被带回子图的边 */
  const usedEdgeIds = new Set<string>();
  /** 路径上出现的非入参中间表 */
  const bridgeIds = new Set<string>();

  for (let i = 0; i < resolved.length; i++) {
    for (let j = i + 1; j < resolved.length; j++) {
      const a = resolved[i];
      const b = resolved[j];
      const direct = (adj.get(a.id) ?? []).filter((x) => x.otherId === b.id).map((x) => x.edge.id);
      if (direct.length > 0) {
        for (const id of direct) usedEdgeIds.add(id);
        pairs.push({
          fromTable: a.name,
          toTable: b.name,
          status: "direct",
          relationIds: direct,
          hint: directHint(a, b, direct.map((id) => edgeById.get(id)!)),
        });
        continue;
      }

      const path = shortestPath(a.id, b.id, adj, maxHops);
      if (path) {
        for (const step of path) usedEdgeIds.add(step.edge.id);
        const pathTables = [a.name, ...path.map((s) => tableOf(scope, s.otherId).name)];
        const bridges = path.map((s) => s.otherId).filter((id) => !requested.has(id));
        for (const id of bridges) bridgeIds.add(id);
        const bridgeNames = bridges.map((id) => tableOf(scope, id).name);
        pairs.push({
          fromTable: a.name,
          toTable: b.name,
          status: bridges.length > 0 ? "bridged" : "path",
          relationIds: path.map((s) => s.edge.id),
          hops: path.length,
          pathTables,
          bridgeTables: bridgeNames,
          hint:
            bridges.length > 0
              ? `${path.length} 跳可达，需经 ${bridgeNames.join(" → ")} 中转：JOIN 时把中转表也写进来，按顺序连`
              : `${path.length} 跳可达，经 ${pathTables.slice(1, -1).join(" → ")} 中转（都在这组里）：` +
                `从 ${rootCandidateOf(scope, path, a, b)} 出发依次 JOIN [${pathTables.slice(1).join(", ")}]`,
        });
        continue;
      }

      pairs.push({
        fromTable: a.name,
        toTable: b.name,
        status: "disconnected",
        relationIds: [],
        hint: `${maxHops} 跳内无关联路径：拆成两次查询，或在治理台补配关联`,
      });
    }
  }

  /* ---------------------------------------------------------- 4. 疑似未治理的关联（可选） */

  if (input.includeUnrelatedKeys === true) {
    const colRows = scope.visibleColumns.filter((c) => c.enabled === 1);
    for (const pair of pairs) {
      if (pair.status !== "disconnected" && pair.status !== "bridged") continue;
      const found = sharedColumns(scope, colRows, pair.fromTable, pair.toTable);
      if (found.length === 0) continue;
      pair.status = "unrelated";
      pair.suggestedKeys = found;
      pair.hint += `；两表都有 ${found.map((f) => f.leftColumn).join("、")} 列，若语义一致可在治理台补配关联`;
    }
  }

  /* ---------------------------------------------------------- 5. 连通分量 + 推荐根表 */

  const compOf = new Map<string, number>();
  const components: RelationComponent[] = [];
  for (const o of resolved) {
    if (compOf.has(o.id)) continue;
    const members = reachable(o.id, adj);
    const id = components.length;
    for (const m of members) compOf.set(m, id);
    components.push({ id, tables: [], rootTable: "", edgeCount: 0 });
  }
  for (const o of resolved) {
    const c = components[compOf.get(o.id)!];
    c.tables.push(o.name);
  }
  for (const c of components) {
    const ids = c.tables.map((n) => idOf.get(n.toLowerCase())!);
    const idSet = new Set(ids);
    c.edgeCount = edges.filter((e) => idSet.has(e.leftId) && idSet.has(e.rightId)).length;
    c.rootTable = recommendRoot(ids, edges, scope, adj);
  }
  // 主分量（表最多）排前面：Agent 最关心的就是它
  components.sort((x, y) => y.tables.length - x.tables.length || x.id - y.id);
  components.forEach((c, i) => (c.id = i));

  if (components.length > 1) {
    warnings.push(
      `这些表分属 ${components.length} 个互不相连的组：${components.map((c) => c.tables.join("+")).join(" | ")}；跨组不能 JOIN，需拆成独立查询`,
    );
  }

  /* ---------------------------------------------------------- 6. 邻居 */

  /**
   * `hiddenNeighbors` 恒为「在子图之外、但从子图边缘一步可达的表数」。
   * 两种模式都返回它：否则 includeNeighbors=false 时 Agent 看不出这张表还有别的关联，会以为它是孤岛。
   */
  const subgraph = new Set<string>(resolved.map((o) => o.id));

  if (includeNeighbors) {
    // 从入参表出发逐层外扩，每张候选表只由最近的一跳接入
    let frontier = new Set<string>(subgraph);
    for (let hop = 0; hop < maxHops && frontier.size > 0; hop++) {
      const next = new Set<string>();
      for (const id of frontier) {
        for (const { edge, otherId } of adj.get(id) ?? []) {
          usedEdgeIds.add(edge.id);
          if (subgraph.has(otherId)) continue;
          subgraph.add(otherId);
          next.add(otherId);
        }
      }
      frontier = next;
    }
  }

  // 子图边缘一步可达的邻居（与权限口径一致：不可见的边在构图时就已经滤掉了）
  const neighbors = new Set<string>();
  for (const id of subgraph) {
    for (const { otherId } of adj.get(id) ?? []) {
      if (!subgraph.has(otherId)) neighbors.add(otherId);
    }
  }
  const hiddenNeighbors = neighbors.size;
  if (!includeNeighbors && hiddenNeighbors > 0) {
    warnings.push(`另有 ${hiddenNeighbors} 张表与这些表关联，未展开（需要时设 includeNeighbors=true）`);
  }

  /* ---------------------------------------------------------- 7. 组装输出 */

  const degree = new Map<string, number>();
  for (const id of usedEdgeIds) {
    const e = edgeById.get(id)!;
    degree.set(e.leftId, (degree.get(e.leftId) ?? 0) + 1);
    degree.set(e.rightId, (degree.get(e.rightId) ?? 0) + 1);
  }
  const maxDegree = Math.max(...resolved.map((o) => degree.get(o.id) ?? 0));
  const hubs = resolved.filter((o) => (degree.get(o.id) ?? 0) === maxDegree && maxDegree >= 2);

  /**
   * 粒度：只读治理配置（`objects.grain`），没配置就是 null —— 不退回主键去猜。
   * 同一张表的粒度必须和 get_table_detail 说法一致，所以共用 `describeGrain`。
   */
  const columnsOf = new Map<string, string[]>();
  const pkColumnsOf = new Map<string, string[]>();
  for (const c of scope.visibleColumns) {
    if (c.enabled !== 1) continue;
    const list = columnsOf.get(c.objectId) ?? [];
    list.push(c.name);
    columnsOf.set(c.objectId, list);
    if (c.isPk === 1) {
      const pks = pkColumnsOf.get(c.objectId) ?? [];
      pks.push(c.name);
      pkColumnsOf.set(c.objectId, pks);
    }
  }
  const grainOf = (o: VisibleObject) => {
    const d = describeGrain(o, columnsOf.get(o.id) ?? [], pkColumnsOf.get(o.id) ?? []);
    // 空 = 未配置：这里返回 null 而不是空数组/空串，避免模型把「没配」读成「没有粒度」
    return { grainKeys: d.grainKeys.length > 0 ? d.grainKeys : null, grain: d.grain || null };
  };

  const edgeViews = [...usedEdgeIds]
    .map((id) => edgeById.get(id)!)
    .sort((x, y) => (requested.has(x.leftId) ? 0 : 1) - (requested.has(y.leftId) ? 0 : 1) || x.id.localeCompare(y.id))
    .map((e) => renderEdge(e, scope));

  return {
    tables: resolved.map((o) => ({
      ...toRef(o),
      ref: o.name,
      kind: o.kind,
      ...grainOf(o),
      degree: degree.get(o.id) ?? 0,
      isHub: hubs.length === 1 && hubs[0].id === o.id,
      componentId: compOf.get(o.id)!,
    })),
    components,
    edges: edgeViews,
    pairs,
    bridgeTables: [...bridgeIds].map((id) => tableOf(scope, id).name),
    hiddenNeighbors,
    warnings: [
      ...warnings,
      ...(hubs.length > 1 ? [`有 ${hubs.length} 张表并列最高度数，选哪张当 base 需按业务粒度判断`] : []),
    ],
  };
}

/* ------------------------------------------------------------------ 渲染 */

function renderEdge(e: Edge, scope: Awaited<ReturnType<typeof loadVisibleScope>>): RelationEdgeView {
  const left = toRef(tableOf(scope, e.leftId));
  const right = toRef(tableOf(scope, e.rightId));
  return {
    relationId: e.id,
    leftTable: left,
    leftColumns: e.leftColumns,
    rightTable: right,
    rightColumns: e.rightColumns,
    directions: directionsOf(e, left.name, right.name),
    joinKeys: e.leftColumns.map((c, i) => ({ leftColumn: c, rightColumn: e.rightColumns[i] })),
    joinType: e.joinType,
    role: e.role,
    displayColumns: e.displayColumns,
    conditionsDesc: describeConditions(e.conditions, left.name, right.name),
    // 真实表名，直接可拼；别名由模型自己决定
    onSql: onCondition(left.name, e.leftColumns, right.name, e.rightColumns, e.conditions, true),
    isSelfJoin: e.leftId === e.rightId,
    description: e.description,
  };
}

/**
 * 一条边的两个方向（自关联只有一个）：每个方向都写明 from/to 各是「多」还是「一」。
 *
 * 存储约定是 left=多端、right=一端，但这里**不要求模型知道这个约定** ——
 * 事实直接摆在 fromSide / toSide 上，读反了是工具的锅，不是模型的锅。
 */
function directionsOf(e: Edge, leftName: string, rightName: string): EdgeDirection[] {
  if (e.leftId === e.rightId) {
    return [{ fromTable: leftName, toTable: rightName, fromSide: "many", toSide: "one", growsRows: false }];
  }
  /** leftSide 是多还是少：many_to_one / one_to_many 的 left 是「多」，one_to_one 两端都是「一」 */
  const leftIsMany = e.cardinality === "many_to_one" || e.cardinality === "one_to_many";
  const leftSide: "many" | "one" = leftIsMany ? "many" : "one";
  const rightSide: "many" | "one" = e.cardinality === "one_to_many" ? "many" : "one";
  return [
    { fromTable: leftName, toTable: rightName, fromSide: leftSide, toSide: rightSide, growsRows: leftSide === "many" && rightSide === "one" ? false : true },
    { fromTable: rightName, toTable: leftName, fromSide: rightSide, toSide: leftSide, growsRows: leftSide === "many" && rightSide === "one" ? false : true },
  ];
}

/**
 * 附加条件的可读描述：`o."status" = 1`
 *
 * 只给人看（说明这条边带了什么约束），所以不区分方言；真正的 SQL 由调用方按 onSql 的列名
 * 与自己的方言重写引号。这里统一用双引号，避免与 MySQL 之外的分析场景混用反引号。
 */
function describeConditions(conds: RelationCondition[], leftName: string, rightName: string): string {
  if (conds.length === 0) return "";
  return conds
    .map((c) => {
      const table = c.side === "LEFT" ? leftName : rightName;
      const col = `"${c.column.replace(/"/g, '""')}"`;
      const vals = c.values.length ? ` ${c.values.join(", ")}` : "";
      return `${table}.${col} ${c.op}${vals}`;
    })
    .join(" AND ");
}

/* ------------------------------------------------------------------ 图算法 */

type Step = { edge: Edge; otherId: string };

/** 从 from 到 to 的最短路径（BFS，限制 maxHops）；返回依次经过的边与到达的表 */
function shortestPath(from: string, to: string, adj: Map<string, Step[]>, maxHops: number): Step[] | null {
  const seen = new Set<string>([from]);
  let frontier: { id: string; path: Step[] }[] = [{ id: from, path: [] }];
  for (let depth = 0; depth < maxHops && frontier.length > 0; depth++) {
    const next: { id: string; path: Step[] }[] = [];
    for (const node of frontier) {
      for (const step of adj.get(node.id) ?? []) {
        // 自关联（自己连自己）不可能把搜索带到新表上，跳过
        if (step.otherId === node.id) continue;
        const path = [...node.path, step];
        if (step.otherId === to) return path;
        if (seen.has(step.otherId)) continue;
        seen.add(step.otherId);
        next.push({ id: step.otherId, path });
      }
    }
    frontier = next;
  }
  return null;
}

/** 从 start 出发在同一连通分量里能到达的全部表（含自身） */
function reachable(start: string, adj: Map<string, Step[]>): string[] {
  const seen = new Set<string>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const { otherId } of adj.get(cur) ?? []) {
      if (seen.has(otherId)) continue;
      seen.add(otherId);
      stack.push(otherId);
    }
  }
  return [...seen];
}

/**
 * 直连时的一句话建议。
 *
 * base 取「多端」那一端（存储约定 left=多端）：方向写反会让 JOIN 的 ON 条件
 * 与治理口径相反，所以这里不按入参顺序猜。
 */
function directHint(a: VisibleObject, b: VisibleObject, edges: Edge[]): string {
  if (edges.length > 1) {
    return `直连有 ${edges.length} 条边：按 joinKeys 明确指定连接列，别无脑用同名列`;
  }
  const e = edges[0];
  const aIsLeft = e.leftId === a.id;
  const [base, target] = aIsLeft ? [a, b] : [b, a];
  return `直连可用：从 ${base.name} JOIN ${target.name}，按 joinKeys 取连接列`;
}

/**
 * 推荐根表：写 JOIN 时的起点。
 * 优先「在这组里以多端身份出现次数最多」的表（事实表），再按度数，最后按入参顺序。
 */
function recommendRoot(ids: string[], edges: Edge[], scope: Awaited<ReturnType<typeof loadVisibleScope>>, adj: Map<string, Step[]>): string {
  const manyCount = new Map<string, number>();
  for (const e of edges) {
    if (!ids.includes(e.leftId) || !ids.includes(e.rightId) || e.leftId === e.rightId) continue;
    manyCount.set(e.leftId, (manyCount.get(e.leftId) ?? 0) + 1);
  }
  const score = (id: string) => (manyCount.get(id) ?? 0) * 100 + (adj.get(id) ?? []).length;
  let best = ids[0];
  for (const id of ids) if (score(id) > score(best)) best = id;
  return tableOf(scope, best).name;
}

/** 路径中间表的推荐根：取路径里第一个「多端」，退化时用起点 */
function rootCandidateOf(scope: Awaited<ReturnType<typeof loadVisibleScope>>, path: Step[], a: VisibleObject, b: VisibleObject): string {
  const first = path[0];
  if (first && (first.edge.cardinality === "many_to_one" || first.edge.cardinality === "one_to_one") && first.edge.leftId !== first.edge.rightId) {
    return tableOf(scope, first.edge.leftId).name;
  }
  return a.name || b.name;
}

/**
 * 两张未关联的表之间疑似可用的关联键：同名 + 同数据类型的列。
 * 只作为「建议」返回，绝不当作关联使用。
 */
function sharedColumns(
  scope: Awaited<ReturnType<typeof loadVisibleScope>>,
  colRows: { objectId: string; name: string; dataType: string }[],
  leftName: string,
  rightName: string,
): { leftColumn: string; rightColumn: string; dataType: string }[] {
  const byObject = new Map<string, { name: string; dataType: string }[]>();
  for (const c of colRows) {
    const list = byObject.get(c.objectId) ?? [];
    list.push({ name: c.name, dataType: c.dataType });
    byObject.set(c.objectId, list);
  }
  const idOf = (n: string) => scope.visible.find((o) => o.name === n)?.id;
  const li = idOf(leftName);
  const ri = idOf(rightName);
  if (!li || !ri) return [];
  const right = new Map((byObject.get(ri) ?? []).map((c) => [c.name.toLowerCase(), c]));
  const out: { leftColumn: string; rightColumn: string; dataType: string }[] = [];
  for (const c of byObject.get(li) ?? []) {
    const hit = right.get(c.name.toLowerCase());
    if (hit && hit.dataType === c.dataType) out.push({ leftColumn: c.name, rightColumn: hit.name, dataType: c.dataType });
  }
  return out.slice(0, 5);
}

/* ------------------------------------------------------------------ 辅助 */

function tableOf(scope: Awaited<ReturnType<typeof loadVisibleScope>>, id: string): VisibleObject {
  return scope.visibleById.get(id) ?? scope.allObjects.find((o) => o.id === id)!;
}

function toRef(o: VisibleObject): TableRef {
  return { objectId: o.id, name: o.name, displayName: o.displayName || o.name, schemaName: o.schemaName };
}

function deduplicated(list: string[]): string[] {
  return [...new Set(list)];
}

export const getTableRelationsTool = {
  name: "get_table_relations",
  description:
    "分析 1~N 张表之间的关联子图：给出判断 JOIN 是否放大行数所需的事实 —— " +
    "每张表的粒度（grainKeys / grain，未配置为 null）、每条边的连接键（joinKeys）与两个方向的基数（directions[].fromSide/toSide）、" +
    "两两之间的路径与连通分量，以及推荐根表（写 JOIN 时的起点）。 " +
    "onSql 用真实表名渲染，别名由你自己决定；多条边一律全部列出、不做消歧，请结合问题自己选。 " +
    "想「看这张表能关联谁」时传单张表并设 includeNeighbors=true。 " +
    "本工具只给事实，不做 JOIN 排序与扇出判定；JOIN 是否规范由 execute_sql 执行时自动校验并写入 warnings。",
  input: getTableRelationsInput,
  handler: getTableRelations,
};
