/**
 * 业务粒度（Grain）
 *
 * 「这张表的一行代表什么」——用**哪几列的组合**唯一定位一行业务记录，例如：
 *   事实订单  → ["order_id"]                一行 = 一个订单
 *   订单商品  → ["order_no", "sku_id"]      一行 = 一个订单里的一个商品
 *   行为流水  → ["customer_id", "stat_date"] 一行 = 一个客户当天的记录
 *
 * 为什么用「粒度键」而不是主键 / 自由文本：
 *   - 主键描述的是**技术结构**，物理主键不一定等于业务粒度（流水表主键是自增 id，
 *     业务粒度却是「客户 + 天」）；而且很多视图没有主键；
 *   - 自由文本模型读得懂但无法据此写出确定的 SELECT，而且同一张表不同人的描述会漂移。
 *   粒度键是**可执行**的声明：模型能直接拿它写 COUNT(DISTINCT a, b) 或"先聚合再计数"。
 *
 * 生效方式：grain 与 grainNote **不参与 SQL 改写**（不像 default_filter 强制执行），
 * 它们只下发给模型做口径判断，所以脏数据退化成空即可，不能因为一条坏配置把问数打挂。
 *
 * 存储：objects.grain = JSON string[]；objects.grain_note = 补充说明文本。
 * 读写统一走这里，不要直接 JSON.parse。
 */

/** 解析粒度键：容忍老库留下的随意文本（解析失败就当没配置，最坏是「这条声明不生效」） */
export function parseGrainKeys(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const s = raw.trim();
  if (!s.startsWith("[")) return [];
  try {
    const v = JSON.parse(s);
    if (!Array.isArray(v)) return [];
    // 只认字符串：String(1) / String(null) 会造出 "1" / "null" 这种假列名。
    // 去重保序：先选的在前，展示与提示词顺序稳定
    return [...new Set(v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()))];
  } catch {
    return [];
  }
}

export const serializeGrainKeys = (keys: string[]): string => JSON.stringify(keys);

/** 展示用：order_no + sku_id */
export function formatGrainKeys(keys: string[]): string {
  return keys.join(" + ");
}

/** 粒度键的补充说明长度上限：一句话就够，太长会挤占提示词 */
export const GRAIN_NOTE_MAX_LEN = 200;

/**
 * 校验粒度键。返回 { keys, err }：
 *   - 至少一列
 *   - 字段必须存在且**启用**（停用列不会进入任何下游，选它当粒度键没有意义）
 *   - 不许重复
 * 顺序保留用户勾选顺序（复合键的列序在展示与提示词里保持一致）。
 */
export function validateGrainKeys(input: unknown, available: Set<string>): { keys: string[]; err?: string } {
  if (!Array.isArray(input)) return { keys: [], err: "粒度键必须是列名数组" };
  const keys = input.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
  if (keys.length === 0) return { keys: [], err: "请至少选择一列作为粒度键" };
  if (new Set(keys).size !== keys.length) return { keys, err: "粒度键有重复列" };
  const unknown = keys.filter((k) => !available.has(k));
  if (unknown.length) return { keys, err: `粒度键包含不存在或已停用的字段：${unknown.join("、")}` };
  return { keys };
}

/* ---------------------------------------------------------------- 工具层共用推导 */

/**
 * 一次算出「给模型看的粒度」：机器用的 `grainKeys` + 读得懂的一句话 `grain`。
 *
 * 两个工具共用同一份推导，保证 `get_table_detail` 与 `get_table_relations` 对同一张表给出同一个口径：
 *   - `get_table_detail`：没配置时返回 `grainKeys: []` / `grain: ""`（字段是必填的，用空值表示「未声明」）；
 *   - `get_table_relations`：没配置时返回 **null**，不猜（判断「join 后会不会放大」不能靠猜）。
 *
 * @param visibleColumns 该表当前对用户可见（启用且未被 deny）的列名
 */
export function describeGrain(
  raw: { grain: string; grainNote?: string },
  visibleColumns: Iterable<string>,
  pkColumns: string[] = [],
): { grainKeys: string[]; grain: string } {
  const available = new Set(visibleColumns);
  // 只对仍存在且启用的列保留键：停用列不会出现在 columns 里，给了也写不出 SQL
  const grainKeys = parseGrainKeys(raw.grain).filter((k) => available.has(k));
  if (grainKeys.length === 0) return { grainKeys: [], grain: "" };

  /** 补充说明若已带「一行 =」这类前缀就原样呈现，避免读起来像「一行 = 一个 order_id（一行 = 一个订单商品）」 */
  const note = (raw.grainNote ?? "").trim();
  const noteIsSentence = /^一行/.test(note);
  const grain =
    `一行 = ${grainKeys.map((k) => `一个 ${k}`).join(" + ")}` +
    (note ? (noteIsSentence ? `；${note}` : `（${note}）`) : "") +
    (pkColumns.length ? `；物理主键：${pkColumns.join(", ")}` : "");
  return { grainKeys, grain };
}
