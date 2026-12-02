/**
 * 结果集资产卡 · 纯函数
 *
 * 抽出来的原因：过期判断与「还能不能接着用」的判定是**展示层的安全逻辑**——
 * 判断错了就会把过期数据当成实时数据给用户看，这比 UI 丑严重得多。
 * 放在这里可以脱离 React 直接测。
 */

/** 资产的四种展示状态 */
export type AssetStatus =
  /** 结果表还在：能翻页、能被 abi:// 引用 */
  | "available"
  /** 落盘失败：只有一次性快照 */
  | "snapshot"
  /** 结果表已过期 / 被 GC */
  | "expired";

export type AssetLike = {
  runId?: string;
  cached?: boolean;
  isComplete?: boolean;
  expiresAt?: string;
  rows: unknown[];
  totalRows: number;
};

/**
 * 判定资产状态。
 *
 * 优先级：**过期 > 未落盘 > 可用**。
 * 为什么过期排第一：`cached` 是「当时有没有落盘成功」的快照，它不会随着时间变；
 * 一张 24 小时前落盘成功的表，`cached` 仍然是 true，但数据已经没了。
 */
export function assetStatus(asset: AssetLike, now: number = Date.now()): AssetStatus {
  if (asset.expiresAt && new Date(asset.expiresAt).getTime() <= now) return "expired";
  if (!asset.runId || asset.cached !== true) return "snapshot";
  return "available";
}

/** 还能不能点「加载更多」 */
export function canPageMore(asset: AssetLike, shownRows: number, serverHasMore: boolean, now: number = Date.now()): boolean {
  return assetStatus(asset, now) === "available" && serverHasMore && shownRows < asset.totalRows;
}

/**
 * 剩余可读比例（0~1）。给进度感用：`已显示 300 / 1000`。
 * 总数未知（totalRows 为 0）时返回 null，不编造一个数字。
 */
export function shownRatio(shownRows: number, totalRows: number): number | null {
  if (!Number.isFinite(totalRows) || totalRows <= 0) return null;
  return Math.max(0, Math.min(1, shownRows / totalRows));
}

/** 「3 小时后过期」/「12 分钟后过期」/「已过期」 */
export function formatExpiry(iso: string | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return "已过期";
  const h = Math.floor(ms / 3_600_000);
  if (h >= 1) return `${h} 小时后过期`;
  const m = Math.max(1, Math.floor((ms % 3_600_000) / 60_000));
  return `${m} 分钟后过期`;
}

/**
 * 证据表列表的 React key。
 *
 * 踩过的坑：原实现是 `` `${objectId ?? ""}${schemaName ?? ""}.${name}` `` ——
 * `objectId` 与 `schemaName` 之间**没有分隔符**，于是
 *   `obj_cca50280b84d4d0492d4` + `pd_shanxi.public_da_tie_line_plan`
 * 会被粘成一个串，和另一张表拼出来的结果撞成同一个 key，React 直接报重复 key。
 *
 * 这里用 `|` 分隔并把缺失值写成 `-`，保证「字段边界」永远可辨；
 * 末尾带上下标，即使上游真给了重复条目也不会炸。
 */
export function evidenceTableKey(
  t: { objectId?: string; schemaName?: string; name?: string },
  index: number,
): string {
  return `${t.objectId ?? "-"}|${t.schemaName ?? "-"}|${t.name ?? "-"}|${index}`;
}
