/**
 * 字段配置页共享的类型
 *
 * 从 `config-client.tsx` 抽出来，供 `_components/` 下的子组件引用；
 * 只放类型，不放值（值的常量在 `labels.ts`）。
 */
import type { PredicateGroup } from "@/server/govern/predicate";
import type { MetadataMatchReason } from "@/server/search/lexicon";

export type TagOption = { id: string; key: string; name: string; description: string; enabled: boolean };

/** 表级默认筛选：直接复用服务端的条件树类型，避免两处结构漂移 */
export type DefaultFilterTree = PredicateGroup;

export type Column = {
  id: string;
  name: string;
  dataType: string;
  semanticType: string;
  role: string;
  enabled: boolean;
  comment: string;
  displayName: string;
  classification: string;
  isPk: boolean;
  isNullable: boolean;
  stats: Record<string, unknown>;
  aliases: string[];
  keywords: string[];
  tags: string[];
};

export type TableNode = {
  id: string;
  schema: string;
  name: string;
  kind: string;
  displayName: string;
  comment: string;
  description: string;
  owner: string;
  certified: boolean;
  rowCount: number | null;
  sizeBytes: number | null;
  lastSyncedAt: number;
  timeDimension: string;
  /** 业务粒度键：用哪几列的组合唯一定位一行，例如 ["order_no","sku_id"] */
  grain: string[];
  /** 业务粒度的补充说明（如「只保留每个客户每天的首次访问」） */
  grainNote: string;
  /**
   * 所属业务域（`objects.domainId` 的值）；空串 = 未归类。
   * 表级**直接指定**，不再从字段标签推导。
   */
  domainId: string;
  /** 业务域名（由 domainId 反查得到，只读展示用）；空数组 = 未归类 */
  domains: string[];
  inSemanticLayer: boolean;
  showColumnsCount: number;
  /** 表级默认筛选：下游使用该表时强制带上的条件（AND / OR / NOT + 括号） */
  defaultFilter: PredicateGroup;
  columns: Column[];
  /** 搜索命中理由（仅搜索时有值，供左树高亮） */
  matchTableReasons?: MetadataMatchReason[];
  matchColumnReasons?: Map<string, MetadataMatchReason[]>;
  /** 该表涉及的指标（派生字段）；归属由指标的输入字段反推，跨表指标会在每张涉及的表上出现 */
  metrics: { id: string; code: string; name: string; dataType: string; status: string; unit: string }[];
  /** 表级别名：这张表的其他叫法（保义，与表名可互换） */
  aliases: string[];
  /** 表级关键词：检索线索（不保义） */
  keywords: string[];
};
