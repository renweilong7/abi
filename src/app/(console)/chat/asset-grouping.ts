/**
 * 资产清单 · 按轮分组（纯函数）
 *
 * 为什么单独一层：分组与排序是「资产面板为什么会这样排」的全部逻辑，错了就会把
 * 用户导到错误的轮次。放在组件外可以脱开 React 单测（见 scripts/test-assets.ts）。
 *
 * 现实约束：
 *   - 台账 `query_runs` 从 2026-12 起才记 `turn_id`，老数据的 `turnId` 是空串；
 *     它们**不能丢**，也不能假装归到某一轮 —— 单独成一组「未归属」。
 *   - 轮次可能被删掉，台账还在。所以排序依据是结果产生的时间，不是 `turnSeq`。
 */

/** 与 `/api/conversations/assets` 返回的资产形状一致（字段多了不影响这里） */
export type ConversationAsset = {
  runId: string;
  datasourceId: string;
  label: string;
  totalRows: number;
  isComplete: boolean;
  status: "available" | "expired" | "snapshot";
  available: boolean;
  columns: { name: string; type: string }[];
  maskedColumns: string[];
  inputSql: string;
  executedSql: string;
  expiresAt: string | null;
  createdAt: string;
  turnId: string;
  turnSeq: number | null;
  question: string;
  isPrimary: boolean;
};

export type AssetGroup = {
  key: string;
  /** 分组标题，如「第 2 轮」/「未归属」 */
  title: string;
  question: string;
  assets: ConversationAsset[];
};

const ORPHAN = "__orphan__";

/**
 * 按轮次分组。
 *
 * 排序：当前打开的那一轮排最前（用户正在看它），其余按「该轮最后一条结果」的时间倒序。
 * 组内按执行顺序（`createdAt` 正序）——那才是「探查 → 明细 → 核对」的真实先后。
 */
export function groupAssets(assets: ConversationAsset[], currentTurnId?: string | null): AssetGroup[] {
  const byTurn = new Map<string, ConversationAsset[]>();
  for (const a of assets) {
    const key = a.turnId || ORPHAN;
    const list = byTurn.get(key) ?? [];
    list.push(a);
    byTurn.set(key, list);
  }

  const groups: AssetGroup[] = [...byTurn.entries()].map(([key, list]) => {
    const ordered = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      key,
      title: key === ORPHAN ? "未归属" : `第 ${ordered[0].turnSeq ?? "?"} 轮`,
      question: key === ORPHAN ? "早期结果：记录里没有轮次归属，只按时间列出" : ordered[0].question,
      assets: ordered,
    };
  });

  const rank = (g: AssetGroup) => (currentTurnId && g.key === currentTurnId ? 0 : 1);
  groups.sort((x, y) => {
    if (rank(x) !== rank(y)) return rank(x) - rank(y);
    const tx = x.assets[x.assets.length - 1]?.createdAt ?? "";
    const ty = y.assets[y.assets.length - 1]?.createdAt ?? "";
    return ty.localeCompare(tx);
  });
  return groups;
}
