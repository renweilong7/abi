/**
 * 拉宽引擎 · IR 类型与判定（Wide Plan IR）
 *
 * 设计文档：docs/wide-plan-ir-design.md
 *
 * 三条不可越界的红线（见文档 §0）：
 *   R1 IR 不表达计算        —— 没有 agg / count_distinct / expr / order / limit
 *   R2 IR 不替用户选分组粒度 —— 不预聚合
 *   R3 JOIN 路径不由模型决定 —— 模型只给「表 + 列」，路径由引擎在关联图上找
 *
 * 本文件只做纯类型与纯判定，不碰数据库、不生成 SQL。
 */
import type { RelationCondition } from "@/server/govern/relation-conditions";

/* ---------------------------------------------------------------- IR 结构 */

/** 行过滤：挂在源表上，JOIN 之前生效（不能写成宽表级 WHERE，否则 LEFT JOIN 会退化成 INNER） */
export type RefCondition = {
  column: string;
  op: RelationCondition["op"];
  values: string[];
};

/** 一次表引用。同一张物理表可以被多个 ref 引用（如买家/卖家都是 user） */
export type Ref = {
  /** 宽表内的引用名，唯一 */
  ref: string;
  /** 物理表名 */
  table: string;
  /** 要拉进宽表的列 —— IR 的唯一产出职责 */
  columns: string[];
  /** 行过滤，挂在本表上 */
  where?: RefCondition[];
  /**
   * 是否把**桥接表**的连接列也带进输出。
   *
   * 场景：IR 只声明了 items 和 product，二者之间需要经过 orders 桥接。
   * 若希望计算层仍能按 orders.id / orders.product_id 关联，就打开此项 ——
   * 引擎会把路径上桥接表参与连接的那些列一并输出。
   *
   * 注意：桥接表若需要输出**其它业务列**，应在 refs 里显式声明它（那就不是桥接表了）。
   */
  includeBridgeColumns?: boolean;
  /**
   * 可选：同一对物理表之间有多条可用边时的消歧（如 order.buyer_id→user.id 与 seller_id→user.id）。
   * 不给则引擎在遇到多条等长路径时拒绝（multiple_paths），绝不猜。
   */
  joinHint?: {
    /** 接到哪个 ref */
    toRef: string;
    /** 本表用于连接的列 */
    myColumns: string[];
    /** 对端用于连接的列 */
    theirColumns: string[];
  };
};

/** 拉宽计划：IR 的全部内容 */
export type WidePlan = {
  /** 基底表：必须是「多」端事实表，指向某个 ref。引擎会校验方向 */
  base: string;
  refs: Ref[];
};

/* ---------------------------------------------------------------- 失败码 */

/**
 * 所有失败都是确定性的、可解释的、可修复的。
 * 不存在「生成了一条可能对也可能错的 SQL」这种中间状态。
 */
export type WideFailCode =
  | "multiple_paths"     // 多条不同路径
  | "direction_violation" // 边方向为「一→多」，会放大行数
  | "fanout"             // 路径上 ≥2 个多端事实表，会互相放大
  | "unreachable_table"  // 某 ref 无法接入
  | "column_not_found"   // ref 里的列不存在
  | "base_invalid"       // base 指向不存在的 ref
  | "plan_invalid";      // IR 结构本身不合法（重复 ref 名、空 refs 等）

/** 关联关系的最小投影（不把 drizzle 行类型带进纯函数） */
export type GraphEdge = {
  id: string;
  /** 「多」端表（物理表名） */
  leftTable: string;
  leftColumns: string[];
  /** 「一」端表（物理表名） */
  rightTable: string;
  rightColumns: string[];
  conditions: RelationCondition[];
  joinType: "left" | "inner";
  cardinality: "many_to_one" | "one_to_one" | "one_to_many" | "many_to_many";
  /**
   * 维度退化：`lookup` 的边在 IR 用到多端连接列时被**自动展开**，
   * 把一端表接进来并带出 `displayColumns`（设计文档 §6.3）。
   */
  role?: "join" | "lookup";
  /** lookup 时自动带出的展示列（一端表上的列名） */
  displayColumns?: string[];
};

/** 引擎能看到的表世界：物理表名 → 可用列 / 所属库 */
export type TableWorld = {
  /** 物理表名(小写) → 列名集合 */
  columns: Map<string, Set<string>>;
  /**
   * 物理表名(小写) → 所属库（schema / database）。
   *
   * ClickHouse / PostgreSQL 必须带上库名才能执行：
   *   public_da_ne_load_forecast        ← 依赖连接的默认库，换连接就错
   *   "default"."public_da_ne_load_forecast"  ← 与连接配置无关，始终正确
   * MySQL / SQLite 不用库名（连接已绑定库，加前缀反而可能出错）。
   *
   * 缺省为空：此时退化为裸表名（兼容单库场景与旧调用方）。
   */
  schemas?: Map<string, string>;
};

/* ---------------------------------------------------------------- 结构校验 */

export type PlanValidation =
  | { ok: true; plan: WidePlan }
  | { ok: false; code: WideFailCode; detail: string; suggestions?: unknown[] };

/**
 * 校验 IR 的结构合法性（不涉及数据库）。
 *
 * 只拦「结构上就不成立」的东西：重复 ref、空 refs、base 不存在、列重复声明。
 * 表/列是否存在、路径能否连通，由引擎在拿到 TableWorld 后再校验。
 */
export function validatePlanShape(raw: unknown): PlanValidation {
  const fail = (detail: string): PlanValidation => ({ ok: false, code: "plan_invalid", detail });

  if (!raw || typeof raw !== "object") return fail("IR 必须是一个对象");
  const p = raw as Partial<WidePlan>;

  if (typeof p.base !== "string" || !p.base.trim()) return fail("缺少 base（基底表的 ref 名）");
  if (!Array.isArray(p.refs) || p.refs.length === 0) return fail("refs 不能为空");

  const seenRefs = new Set<string>();
  const refs: Ref[] = [];
  for (const [i, r] of p.refs.entries()) {
    const label = `refs[${i}]`;
    if (!r || typeof r !== "object") return fail(`${label} 不是对象`);
    if (typeof r.ref !== "string" || !r.ref.trim()) return fail(`${label} 缺少 ref（引用名）`);
    if (typeof r.table !== "string" || !r.table.trim()) return fail(`${label} 缺少 table（物理表名）`);
    if (seenRefs.has(r.ref)) return fail(`引用名 ${r.ref} 重复`);
    seenRefs.add(r.ref);
    if (!Array.isArray(r.columns) || r.columns.length === 0) return fail(`${label}（${r.ref}）没有选择任何列`);
    if (r.columns.some((c) => typeof c !== "string" || !c.trim())) return fail(`${label}（${r.ref}）的列表含非法列名`);
    if (new Set(r.columns).size !== r.columns.length) return fail(`${label}（${r.ref}）的列表有重复列`);

    /**
     * where 逐条校验。
     *
     * 模型给的 where 经常不合契约（写成对象、数组里混进 null、缺 values…），
     * 这些畸形值如果放行，会在后续 `w.column` / `c.values[0]` 处**抛异常**——
     * 异常会击穿整条链路，而不是像其他失败码那样可解释、可重试。
     * 所以在这里一次性拦下，统一归为 plan_invalid。
     */
    const rawWhere = (r as { where?: unknown }).where;
    let where: RefCondition[] = [];
    if (rawWhere !== undefined && rawWhere !== null) {
      // 契约是数组；写成单个对象时容忍为「只有一个条件」
      const list = Array.isArray(rawWhere) ? rawWhere : [rawWhere];
      const conds: RefCondition[] = [];
      for (const [j, w] of list.entries()) {
        const wlabel = `${label}（${r.ref}）where[${j}]`;
        if (!w || typeof w !== "object" || Array.isArray(w)) return fail(`${wlabel} 不是对象`);
        const cond = w as Partial<RefCondition>;
        if (typeof cond.column !== "string" || !cond.column.trim()) return fail(`${wlabel} 缺少 column`);
        if (typeof cond.op !== "string" || !cond.op.trim()) return fail(`${wlabel} 缺少 op`);
        // IS NULL / IS NOT NULL 不需要 values；其余必须有数组
        if (cond.op !== "IS NULL" && cond.op !== "IS NOT NULL") {
          if (!Array.isArray(cond.values)) return fail(`${wlabel} 缺少 values 数组`);
          if (cond.values.some((v) => typeof v !== "string" && typeof v !== "number")) {
            return fail(`${wlabel} 的 values 只能是字符串或数字`);
          }
        }
        conds.push({
          column: cond.column.trim(),
          op: cond.op as RefCondition["op"],
          values: Array.isArray(cond.values) ? cond.values.map((v) => String(v)) : [],
        });
      }
      where = conds;
    }

    refs.push({
      ref: r.ref.trim(),
      table: r.table.trim(),
      columns: r.columns.map((c) => String(c).trim()),
      where,
      joinHint: r.joinHint,
      includeBridgeColumns: r.includeBridgeColumns === true,
    });
  }

  if (!seenRefs.has(p.base)) {
    return { ok: false, code: "base_invalid", detail: `base「${p.base}」不是 refs 中的任何一个引用名` };
  }

  return { ok: true, plan: { base: p.base.trim(), refs } };
}

/**
 * 校验 IR 里引用的表和列都真实存在。
 * @param world 由调用方从 catalog 组装的「物理表 → 列」快照
 */
export function validatePlanAgainstWorld(plan: WidePlan, world: TableWorld): PlanValidation {
  for (const r of plan.refs) {
    const cols = world.columns.get(r.table.toLowerCase()) ?? world.columns.get(r.table);
    if (!cols) {
      return { ok: false, code: "unreachable_table", detail: `表 ${r.table} 不在当前数据源内（或未被召回）` };
    }
    const missing = r.columns.filter((c) => !cols.has(c));
    if (missing.length) {
      return { ok: false, code: "column_not_found", detail: `表 ${r.table} 没有字段：${missing.join("、")}` };
    }
    for (const w of r.where ?? []) {
      if (!cols.has(w.column)) {
        return { ok: false, code: "column_not_found", detail: `过滤条件引用了 ${r.table} 不存在的字段 ${w.column}` };
      }
    }
  }
  return { ok: true, plan };
}

/* ---------------------------------------------------------------- 安全渲染 */

/**
 * 把任意形态的 IR `where` 渲染成一行文本，**保证不抛异常**。
 *
 * 为什么需要：模型给的 IR 不保证符合契约（常见把 where 写成对象而不是数组）。
 * 展示 / 轨迹代码一旦抛错，会被上层当成「宽表流程失败」而放弃整条链路 ——
 * 展示层的错误绝不能杀死主流程。
 */
export function renderWhereSafe(w: unknown): string {
  try {
    if (!w) return "—";
    const list = Array.isArray(w) ? w : [w];
    const parts = list
      .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
      .map((x) => {
        const col = typeof x.column === "string" ? x.column : "?";
        const op = typeof x.op === "string" ? x.op : "=";
        const vals = Array.isArray(x.values) ? x.values.join(",") : String(x.values ?? "");
        return vals ? `${col} ${op} ${vals}` : `${col} ${op}`;
      })
      .filter(Boolean);
    return parts.join("；") || "—";
  } catch {
    return "（无法渲染）";
  }
}
