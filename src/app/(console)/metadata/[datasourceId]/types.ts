/**
 * 字段配置页共享的类型
 *
 * 从 `config-client.tsx` 抽出来，供 `_components/` 下的子组件引用；
 * 只放类型，不放值（值的常量在 `labels.ts`）。
 */
import type { PredicateGroup } from "@/server/govern/predicate";
import type { MetadataMatchReason } from "@/server/search/lexicon";
import type { QualityRule } from "@/components/govern/quality-rule-modal";

export type TagOption = { id: string; key: string; name: string; domain: string; enabled: boolean };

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
  sensitivity: string;
  certified: boolean;
  rowCount: number | null;
  sizeBytes: number | null;
  lastSyncedAt: number;
  timeDimension: string;
  /** 业务粒度键：用哪几列的组合唯一定位一行，例如 ["order_no","sku_id"] */
  grain: string[];
  /** 业务粒度的补充说明（如「只保留每个客户每天的首次访问」） */
  grainNote: string;
  /** 业务域：由启用列的标签单向推导（只读），空数组 = 未标注 */
  domains: string[];
  inSemanticLayer: boolean;
  showColumnsCount: number;
  /** 表级默认筛选：下游使用该表时强制带上的条件（AND / OR / NOT + 括号） */
  defaultFilter: PredicateGroup;
  columns: Column[];
  /** 搜索命中理由（仅搜索时有值，供左树高亮） */
  matchTableReasons?: MetadataMatchReason[];
  matchColumnReasons?: Map<string, MetadataMatchReason[]>;
  metrics: { id: string; code: string; name: string; agg: string; metricColumn: string; status: string; unit: string }[];
  synonyms: { id: string; term: string; targetType: string; targetRef: string }[];
  quality: QualityRule[];
};
