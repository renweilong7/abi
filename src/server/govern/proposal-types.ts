/**
 * 治理提案的类型契约与工具入参 Schema
 *
 * 设计文档：docs/ai-governance-design.md §6.2 / §7
 *
 * 这个文件是 **工具 / 服务 / 前端**三方的唯一约定来源：
 *   - `proposeGovernanceInput`：模型调用工具时的入参（也是前端反选 / 微调的基准形状）
 *   - `ProposalOp`：**规范化**之后的操作（批量条件已展开为显式 id + before/after）
 *   - `ProposalPreview`：影响面摘要 + 逐项冲突告警（前端卡片按它渲染）
 *
 * 原始入参（`RawProposalOp`）与规范化结果（`ProposalOp`）分开是刻意的：
 * 模型给的是「语法糖」（`objectIds: [...]`、`columnIds: [...]`），审批人看到的必须是
 * 「具体的这一张表 / 这一列，从什么变成什么」。两者混用一个类型，
 * 就很容易在某个地方偷偷把语法糖直接落库，于是 apply 时才发现展开规则与预览时不一致。
 */
import { z } from "zod";
import { CONDITION_OPS } from "./relation-conditions";
import type { PredicateGroup } from "./predicate";

/* ------------------------------------------------------------------ 批量上限 */

/**
 * 单次提案的批量上限。
 *
 * 为什么不是「越大越好」：每一行都要落进 `operationsJson` 给审批人看，
 * 5000 行的卡片既没人会真的逐行核对，也会让一次误操作的影响面不可控。
 * 500 足够覆盖「一个库里的几十张表 × 几个技术列」这类真实批量场景（场景 B 是 74 项）。
 */
export const MAX_BATCH_SIZE = 500;
/**
 * 单次提案最多包含几组操作。
 *
 * 一轮的动作合并成一份提案、一张（轮播）卡片统一审批，所以这里的上限是
 * 「防失控的安全阀」，不是「让模型拆成多份提案」的提示。正常的批量治理
 * （例如一次给几十张表配业务粒度）应当落在同一份提案里；真正超过上限时才分多次。
 */
export const MAX_OPS = 100;

/* ------------------------------------------------------------------ 模型入参 */

const objectIds = z
  .array(z.string().min(1))
  .min(1)
  .max(MAX_BATCH_SIZE)
  .describe("表 ID 列表（来自 govern_inspect 的 objectId）。必须逐张列出，不能写表名通配");

const columnIds = z
  .array(z.string().min(1))
  .min(1)
  .max(MAX_BATCH_SIZE)
  .describe("列 ID 列表（来自 govern_inspect 的 columnId）。必须逐列列出");

/** 表级补丁：只允许「文本与开关」类属性（设计文档 §4.5 的 V1 边界） */
const tablePatchSchema = z
  .object({
    displayName: z.string().max(80).optional().describe("中文名，例如「订单主表」"),
    description: z.string().max(500).optional().describe("表的一句话业务说明：这张表在业务上代表什么"),
    owner: z.string().max(64).optional().describe("负责人：出问题找谁"),
    aliases: z.array(z.string().max(40)).max(10).optional().describe("别名：与表名**等价**的其他叫法（保义）"),
    keywords: z
      .array(z.string().max(40))
      .max(20)
      .optional()
      .describe("关键词：有助于召回的词，**不保证等价**（不保义）。技术列名、缩写放这里"),
    certified: z.boolean().optional().describe("是否认证为可信资产"),
    enabled: z.boolean().optional().describe("是否纳入问数召回。false = 不参与问数检索与执行"),
    timeDimension: z.string().max(80).optional().describe("时间维度字段名（必须是本表字段；留空串表示清除）"),
  })
  .refine((p) => Object.keys(p).length > 0, { message: "patch 不能为空" });

/** 字段级补丁：V1 不含 defaultFilter / grain / 关联关系（那些留到 V1.5） */
const columnPatchSchema = z
  .object({
    enabled: z.boolean().optional().describe("是否纳入问数召回。false = 问数时不再召回该字段"),
    displayName: z.string().max(80).optional().describe("字段中文名"),
    comment: z.string().max(500).optional().describe("字段注释"),
    semanticType: z
      .enum(["measure", "dimension", "time", "id", "text", "boolean", "unknown"])
      .optional()
      .describe("语义类型：度量 / 维度 / 时间 / 标识 / 文本 / 布尔 / 未知"),
    role: z.enum(["measure", "dimension", "none"]).optional().describe("业务角色：可聚合 / 可分组 / 都不是"),
    classification: z.enum(["none", "pii", "sensitive", "financial"]).optional().describe("敏感级别"),
    aliases: z.array(z.string().max(40)).max(5).optional().describe("字段别名（保义）。同表内必须唯一"),
    keywords: z.array(z.string().max(40)).max(10).optional().describe("字段关键词（不保义）"),
    tags: z.array(z.string()).optional().describe("字段标签 key（必须是标签词表里已启用的 key）"),
  })
  .refine((p) => Object.keys(p).length > 0, { message: "patch 不能为空" });

/** 默认筛选条件树（递归；与 predicate.ts 的 PredicateGroup 对齐） */
const conditionLeafSchema = z.object({
  column: z.string().min(1),
  op: z.enum(CONDITION_OPS),
  values: z.array(z.string().max(500)).max(500).default([]),
  numeric: z.boolean().optional(),
  link: z.enum(["and", "or", "not"]).optional(),
});
export const conditionGroupSchema: z.ZodType<PredicateGroup> = z.lazy(() =>
  z.object({
    items: z.array(z.union([conditionLeafSchema, conditionGroupSchema])).max(50),
    link: z.enum(["and", "or", "not"]).optional(),
  }),
);

/* ------------------------------------------------------------------ 业务口径 */

const definitionInputSchema = z.object({
  alias: z.string().min(1).max(32).describe("定义文本里的变量名"),
  fieldId: z.string().min(1).describe("绑定的原生字段 id（来自 govern_inspect 的 columns 视图 fieldId）"),
});

/** 业务口径草稿：新建 / 更新共用。`definition` 是文本，平台不解析、不执行 */
export const definitionDraftSchema = z.object({
  key: z.string().min(1).max(64).describe("稳定标识，字母 / 数字 / 下划线 / 连字符"),
  name: z.string().min(1).max(80),
  definition: z.string().min(1).max(8000).describe("业务定义文本：含义、计算步骤、必要条件"),
  aliases: z.array(z.string().max(64)).max(10).default([]),
  keywords: z.array(z.string().max(64)).max(20).default([]),
  tags: z.array(z.string()).max(20).default([]),
  enabled: z.boolean().default(true),
  status: z.enum(["draft", "certified", "deprecated"]).default("draft"),
  version: z.string().max(32).default(""),
  effectiveFrom: z.number().int().min(0).default(0),
  owner: z.string().max(64).default(""),
  inputs: z.array(definitionInputSchema).default([]),
});

/**
 * V1 操作集（设计文档 §6.2）。
 *
 * 刻意**不含**：删除资产、权限与数据范围、业务口径、defaultFilter / grain / 关联关系。
 * 这些要么后果不可逆（删除），要么牵动全平台的访问语义（权限），
 * 不适合由一个「看着读表结果写提案」的模型发起。
 */
export const proposalOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("domain.create"),
    name: z.string().min(1).max(40).describe("域名，例如「售后退货域」"),
    key: z.string().max(40).optional().describe("稳定标识（小写字母/数字/下划线）；不传按名称生成"),
    description: z
      .string()
      .max(500)
      .default("")
      .describe("域说明：必须写清**做什么**与**【不含】什么**。例：「负责退款、退货申请与售后工单；【不含】正向支付下单。」"),
    coreEntities: z
      .array(z.string().max(40))
      .max(12)
      .default([])
      .describe("核心业务实体（≤12 个），如 退货单、退款金额、退货率。提炼高频业务名词，不要堆技术列名"),
    enabled: z.boolean().default(true),
  }),
  z.object({
    op: z.literal("domain.update"),
    domainId: z.string().min(1).describe("域 ID（来自 govern_inspect 的 domains）"),
    name: z.string().min(1).max(40).optional(),
    description: z.string().max(500).optional().describe("同样的规范：正向范围 + 【不含】负向边界"),
    coreEntities: z.array(z.string().max(40)).max(12).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("domain.set_datasource_default"),
    datasourceId: z.string().min(1).describe("数据源 ID"),
    domainId: z.string().describe("默认域 ID；空串 = 取消默认域。库里没显式指定域的表跟随它"),
  }),
  z.object({
    op: z.literal("domain.assign_tables"),
    domainId: z.string().describe("目标域 ID；空串 = 取消显式归类（回退跟随数据源默认域）"),
    objectIds,
  }),
  z.object({
    op: z.literal("domain.delete"),
    domainId: z.string().min(1),
    /** 必须与域名完全一致：删除是管理员高危操作，防止模型手滑 */
    confirm: z.string().min(1).describe("确认串：必须与业务域名称完全一致"),
  }),
  z.object({
    op: z.literal("table.batch_patch"),
    objectIds,
    patch: tablePatchSchema,
  }),
  z.object({
    op: z.literal("table.set_domain"),
    objectIds,
    domainId: z.string().describe("目标域 ID；空串 = 取消显式归类（回退跟随数据源默认域）"),
  }),
  z.object({
    op: z.literal("table.set_default_filter"),
    objectId: z.string().min(1),
    filter: conditionGroupSchema.describe("条件树；空 items = 清除默认筛选"),
  }),
  z.object({
    op: z.literal("table.set_grain"),
    objectId: z.string().min(1),
    grain: z.array(z.string().min(1)).max(20).describe("粒度键；空数组 = 清除"),
    grainNote: z.string().max(200).default("").describe("粒度补充说明"),
  }),
  z.object({
    op: z.literal("column.batch_patch"),
    columnIds,
    patch: columnPatchSchema,
  }),
  z.object({
    op: z.literal("tag.delete"),
    tagId: z.string().min(1),
    confirm: z.string().min(1).describe("确认串：必须与标签名称完全一致"),
  }),
  z.object({
    op: z.literal("column.set_tags"),
    columnIds,
    tags: z.array(z.string().min(1)).max(20).describe("目标标签 key 列表"),
    mode: z.enum(["append", "replace"]).default("append").describe("append = 追加；replace = 用这份列表替换"),
  }),
  z.object({
    op: z.literal("tag.create"),
    key: z.string().max(60).optional().describe("标签 key；不传默认 tag:名称"),
    name: z.string().min(1).max(40),
    description: z.string().max(500).default(""),
  }),
  z.object({
    op: z.literal("tag.update"),
    tagId: z.string().min(1),
    name: z.string().min(1).max(40).optional(),
    description: z.string().max(500).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("definition.create"),
    ...definitionDraftSchema.shape,
  }),
  z.object({
    op: z.literal("definition.update"),
    definitionId: z.string().min(1),
    ...definitionDraftSchema.shape,
  }),
  z.object({
    op: z.literal("definition.set_status"),
    definitionId: z.string().min(1),
    enabled: z.boolean().optional(),
    status: z.enum(["draft", "certified", "deprecated"]).optional(),
    reviewNeeded: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("definition.delete"),
    definitionId: z.string().min(1),
    confirm: z.string().min(1).describe("确认串：必须与业务口径名称完全一致"),
  }),

  /* ---------------------------------------------------------------- 关联关系 */
  z.object({
    op: z.literal("relation.create"),
    leftTableId: z.string().min(1),
    leftColumns: z.array(z.string().min(1)).min(1).max(10),
    rightTableId: z.string().min(1),
    rightColumns: z.array(z.string().min(1)).min(1).max(10),
    joinType: z.enum(["left", "inner"]).default("left"),
    cardinality: z.enum(["many_to_one", "one_to_one", "one_to_many", "many_to_many"]).optional(),
    conditions: z
      .array(
        z.object({
          side: z.enum(["LEFT", "RIGHT"]),
          column: z.string().min(1),
          op: z.enum(CONDITION_OPS),
          values: z.array(z.string()).default([]),
        }),
      )
      .max(20)
      .default([]),
    description: z.string().max(500).default(""),
  }),
  z.object({
    op: z.literal("relation.update"),
    relationId: z.string().min(1),
    joinType: z.enum(["left", "inner"]).optional(),
    cardinality: z.enum(["many_to_one", "one_to_one", "one_to_many", "many_to_many"]).optional(),
    conditions: z
      .array(
        z.object({
          side: z.enum(["LEFT", "RIGHT"]),
          column: z.string().min(1),
          op: z.enum(CONDITION_OPS),
          values: z.array(z.string()).default([]),
        }),
      )
      .max(20)
      .optional(),
    description: z.string().max(500).optional(),
  }),
  z.object({
    op: z.literal("relation.toggle"),
    relationId: z.string().min(1),
    enabled: z.boolean(),
  }),
  z.object({
    op: z.literal("relation.declare_lookup"),
    relationId: z.string().min(1),
    displayColumns: z.array(z.string().min(1)).min(1).max(20),
  }),
  z.object({
    op: z.literal("relation.revoke_lookup"),
    relationId: z.string().min(1),
  }),
  z.object({
    op: z.literal("relation.delete"),
    relationId: z.string().min(1),
    confirm: z.string().min(1).describe("确认串：必须与 inspect 返回的 edge 完全一致"),
  }),
]);

export type RawProposalOp = z.infer<typeof proposalOpSchema>;
export type ProposalPatch = z.infer<typeof tablePatchSchema> | z.infer<typeof columnPatchSchema>;

export const proposeGovernanceInput = z.object({
  title: z.string().min(1).max(80).describe("提案标题，一句话说清这次改什么，如「完善公有数据业务域」"),
  summary: z.string().min(1).max(500).describe("为什么这样改：依据哪些表 / 字段、边界是怎么判定的。审批人靠这句话判断该不该批"),
  operations: z
    .array(proposalOpSchema)
    .min(1)
    .max(MAX_OPS)
    .describe("变更操作。批量操作请传**显式 ID 列表**（先 govern_inspect 取 id），不要传表名条件"),
});

export type ProposeGovernanceInput = z.infer<typeof proposeGovernanceInput>;

/* ------------------------------------------------------------------ 规范化结果 */

/** 值可以是标量，也可以是字符串数组（别名 / 关键词 / 核心实体） */
export type PatchValue = string | number | boolean | string[] | null;

/** 一个字段或一整张表的一次「改了什么」 */
export type PatchDiff = { field: string; before: PatchValue; after: PatchValue };

/**
 * 一行待确认的变更（前端卡片里的「明细行」）。
 *
 * `itemId` 是**反选与剔除的唯一键**：前端把它放进 `excludedItemIds`，
 * 服务端据此跳过。它由 `opIndex:entityId` 生成，稳定且可读，
 * 不用数组下标 —— 下标在剔除之后会整体错位，等于把「剔除第 3 行」变成「剔除新的第 3 行」。
 */
export type ProposalItem = {
  itemId: string;
  /**
   * 对象展示名。
   *
   * 历史字段名叫 `tableName`，但它实际承担的是「这一行是什么对象」；
   * 标签 / 业务口径等新资源没有表名，仍复用这个字段放展示名，卡片无需改结构。
   */
  tableName: string;
  schemaName?: string;
  datasourceName?: string;
  columnName?: string;
  /** 通用实体标识：新资源（标签 / 口径）用它，旧卡片可忽略 */
  entityType?: "domain" | "table" | "column" | "tag" | "definition" | "relation";
  entityId?: string;
  /** 展示用的短标签（优先于 tableName 渲染） */
  label?: string;
  sublabel?: string;
  /** 资源专用预览：标签影响面、口径输入绑定等 */
  detail?: Record<string, unknown>;
  /** before → after 的逐字段对比（只放**真的变了**的字段） */
  diffs: PatchDiff[];
  /** 冲突告警：命中即默认不勾选 */
  conflict?: ProposalConflict;
};

export type ProposalConflict = {
  level: "warn";
  reasons: string[];
};

/** 依赖冲突扫描结果（每个 item 一条） */
export type ConflictHit = { itemId: string; reasons: string[] };

/** 展开后的操作：批量条件在这时已经变成 `items` */
export type ProposalOp = {
  opIndex: number;
  /** 新：注册表里的动作 id（如 "tag.create"）。历史提案没有这个字段 */
  actionId?: string;
  op: RawProposalOp["op"];
  /** 一句话描述这次操作，卡片标题行用 */
  label: string;
  /**
   * 域级操作（domain.create / update / set_datasource_default）的 before/after。
   * 批量操作（*.batch_patch / assign_tables）没有 targetDiff，明细在 items 里。
   */
  target?: {
    targetId: string;
    entityType?: "domain" | "datasource" | "tag" | "definition" | "table" | "relation";
    label?: string;
    before: Record<string, PatchValue>;
    after: Record<string, PatchValue>;
    diffs: PatchDiff[];
  };
  items: ProposalItem[];
  /** 资源专用预览数据（标签影响面、口径全文等）；卡片按需渲染 */
  detail?: Record<string, unknown>;
  /** 被幂等剔除（已经是目标值）的项数，用于卡片上的「另有 N 项本已满足」 */
  skippedAlreadyMatched: number;
};

/** 操作摘要（不依赖具体 op 的形状，给卡片顶部一行展示） */
export type ProposalPreview = {
  /** 「38 张表共 72 个字段待停用」这类聚合结论 */
  headline: string;
  /** 按操作拆开的数量统计 */
  counts: {
    tables: number;
    columns: number;
    domains: number;
    datasources: number;
    tags?: number;
    definitions?: number;
  };
  /** 有冲突的行数（默认不勾选） */
  conflictCount: number;
  /** 本已满足目标值、未进入清单的行数 */
  skippedAlreadyMatchedCount: number;
  /** 影响面提醒（如「停用后这 3 张表在问数里将不再可见」） */
  warnings: string[];
};

/** 提案卡片的完整数据（REST 与 SSE 共同下发） */
export type ProposalView = {
  id: string;
  conversationId: string;
  turnId: string;
  title: string;
  summary: string;
  status: ProposalStatus;
  operations: ProposalOp[];
  preview: ProposalPreview;
  /** 用户在卡内做过的微调与剔除（回放时还原卡片的勾选状态） */
  userEdits: ProposalUserEdits;
  errorMessage: string;
  createdAt: number;
  resolvedAt: number | null;
  revertedAt: number | null;
  /** 当前用户是否可以审批 / 撤销（本人或管理员，且有对应权限） */
  canApprove: boolean;
  /** 当前用户是否可以提交这份草稿（仅 draft 状态有意义） */
  canSubmit: boolean;
};

export type ProposalStatus = "draft" | "pending" | "applying" | "applied" | "rejected" | "reverted";

/** 用户在卡片上做的微调 */
export type ProposalUserEdits = {
  /** 被反选 / 剔除的行 */
  excludedItemIds?: string[];
  /** 对域 / 表文本字段的就地修改，键是 `opIndex`；值是要覆盖的字段 */
  overrides?: Record<string, Record<string, PatchValue>>;
  /** 已逐个确认应用的操作（按 opIndex）；进度按动作记录，不再整单一次性应用 */
  appliedOpIndexes?: number[];
  /** 已逐个取消的操作（按 opIndex） */
  rejectedOpIndexes?: number[];
  /** 取消原因（整单取消 / 逐个取消时可选） */
  reason?: string;
};

/**
 * 执行前快照（每条对应一个「被改动的具体对象」）。
 *
 * 回滚靠它精确恢复：`entityType + entityId + column` 唯一定位一个值。
 * 只记**实际被写**的列，不把整行抄下来 —— 整行快照会把「别人在此期间改的、与本次无关的字段」
 * 也一起回滚掉。
 */
export type ProposalSnapshot = {
  entityType: "domain" | "object" | "field" | "datasource" | "tag" | "definition" | "relation";
  entityId: string;
  /** 列名（库里的 snake_case），一条快照只记一列 */
  column: string;
  before: PatchValue;
  after: PatchValue;
};

/* ------------------------------------------------------------------ 工具返回 */

/**
 * `propose_governance` 返回给模型的结构化结果（设计文档 §6.2）。
 *
 * 三种结局对应三种话术，模型据此决定「要不要再调一次工具」：
 *   - `noop`           ：所有目标已是目标状态，**没有生成卡片**，直接告诉用户无需修改
 *   - `applied/rejected`：用户当场点了确认 / 取消，本轮可以收尾
 *   - `pending_offline`：卡片已留在对话里，等待用户稍后点确认，本轮应结束并说明去哪点
 */
export type ProposeGovernanceResult =
  | { status: "noop"; message: string; skippedAlreadyMatchedCount: number }
  | {
      status: "applied";
      proposalId: string;
      appliedCount: number;
      skippedCount: number;
      revertable: boolean;
      message: string;
    }
  | { status: "rejected"; proposalId: string; message: string }
  | { status: "pending_offline"; proposalId: string; pendingCount: number; message: string };
