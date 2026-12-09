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

/** 表详情里「关联业务口径」的一张卡片 */
export type BusinessDefinitionCard = {
  id: string;
  name: string;
  status: "draft" | "certified" | "deprecated";
  /** 这条口径在本表上绑定的变量名（点击跳转到口径页时用于辨认） */
  variableAliases: string[];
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
  /**
   * 该表涉及的**业务口径**（问题不是「这张表有哪些指标」，而是「哪些口径引用了这张表的列」）。
   *
   * 口径不归属任何一张表（它不是字段），这里按 `definition.inputs[].objectId` 反推；
   * 一条跨表口径会在它引用的每张表上都出现。只含可召回的（启用 + 非废弃）。
   */
  businessDefinitions: BusinessDefinitionCard[];
  /** 表级别名：这张表的其他叫法（保义，与表名可互换） */
  aliases: string[];
  /** 表级关键词：检索线索（不保义） */
  keywords: string[];
};
