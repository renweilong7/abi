# AI 治理工具 v2：资源级工具 + 统一提案管道（P0 设计稿）

> 状态：**P0 + P0.5 + P1a（关联关系）+ P1b（默认筛选 / 粒度）已实施（2026-12-14）**。实施记录与差异见 §21。
> 关联文档：[ai-governance-design.md](ai-governance-design.md)（V1 提案机制）、[overview.md](overview.md)（功能地图）。
> 本文只覆盖 **P0**：业务域、表级配置、字段配置、标签、业务口径。

---

## 1. 决策记录

| 决策点 | 结论 |
| --- | --- |
| 写入方式 | 工具**只暂存**，统一走提案审批后应用 |
| 首期范围 | 业务域 / 表 / 字段 / 标签 / 业务口径 |
| 工具粒度 | 资源族工具（约 7 个，`action` 枚举），不做一个按钮一个工具 |

三条不可让步的约束：

1. **工具不写资产表**。`govern_*` 只做校验、规范化、暂存；唯一写入口是 `applyProposal`。
2. **一次任务一份提案、一个事务**。跨资源的多步操作（建域 → 归表 → 改描述）应合并成一份提案。
3. **审批人看到的、执行时应用的、回滚时比对的，是同一份规范化清单。**

---

## 2. 目标与非目标

### 2.1 目标

- 模型可以按“资源 + 动作”表达治理意图，而不是面对一个巨大的 `operations` union。
- 工具名与功能清单对齐，新增治理能力时不需要同步改三套东西（UI / API / AI）。
- 保留 V1 已有的：人工审批、事务应用、逐列快照、整单回滚、审计、冲突提示。
- 模型能多步编排：先建域、再归表、再改表描述，最后一次性提交。

### 2.2 非目标（P0 明确不做）

- 不做即时直写；不提供“绕过提案”的工具。
- 不做删除（域 / 标签 / 业务口径）；删除留到 P0.5 的高危流程。
- 不做权限、数据集授权、数据范围。
- 不做数据源创建 / 改密码 / 删除；数据源只留到 P2 的“元信息 + 扫描”。
- 不把治理写工具暴露到 MCP。

---

## 3. 总体架构

```
模型
 ├─ govern_inspect                   只读：域 / 表 / 字段 / 标签 / 口径 / 草稿
 ├─ govern_domain / table / column
 │  govern_tag / definition          只暂存：校验 + 规范化 + 追加到 draft
 └─ govern_submit                    冻结 draft → pending，阻塞等审批
                                        │
                                        ▼
                              governance_proposals
                              draft → pending → applied / rejected
                                        │
                                  人工点确认
                                        ▼
                              applyProposal（一个事务）
                              ├─ 逐列快照 beforeSnapshot
                              ├─ 调用各资源写服务
                              ├─ 写审计（via=ai_proposal proposalId=…）
                              └─ 标 applied
                                        │
                                     撤销
                                        ▼
                              revertProposal（按快照反向恢复）
```

关键不变量：

- `govern_*` 工具的返回状态只有 `staged`，不会出现 `applied`。
- `govern_submit` 才会产生 `pending`；用户确认后才产生 `applied`。
- 任何工具都不直接调用 `db.update(objects)` / `db.insert(domains)`，只调用注册表里的 `apply`。

---

## 4. 工具清单（P0）

| 工具 | 覆盖功能 | 动作 | 权限 | 风险 |
| --- | --- | --- | --- | --- |
| `govern_inspect` | 只读探查 | 现有 4 视图 + `tags` / `definitions` / `draft` | `catalog:write` 或 `metric:write` | 低 |
| `govern_domain` | 业务域 | `create` / `update` / `assign_tables` / `set_datasource_default` / `delete` | `catalog:write`（delete 需管理员） | 中 / 高 |
| `govern_table` | 表级配置 | `update_metadata` / `set_domain` / `set_time_dimension` / `set_recall` / `set_default_filter` / `set_grain` | `catalog:write` | 中 / 高 |
| `govern_column` | 字段配置 | `update` / `update_assets` / `set_tags` | `catalog:write` | 中 |
| `govern_tag` | 标签 | `create` / `update` / `delete` | `catalog:write`（delete 需管理员） | 中 / 高 |
| `govern_definition` | 业务口径 | `create` / `update` / `set_status` / `delete` | `metric:write`（delete 需管理员） | 中 / 高 |
| `govern_relation` | 关联关系 | `create` / `update` / `toggle` / `declare_lookup` / `revoke_lookup` / `delete` | `catalog:write`（delete 需管理员） | 高 |
| `govern_submit` | 提交提案 | 冻结草稿、等待审批 | 任一写权限 | — |

> `domain.delete` / `tag.delete` / `definition.delete` 已按 P0.5 接入：仅管理员可暂存 / 审批，
> `confirm` 必须与名称完全一致，提案卡展示影响面，回滚按整份文档重建。

---

## 5. 动作注册表

### 5.1 类型（示意）

> **实施说明（2026-12-14）**：分两层注册表——
> `server/govern/tool-actions.ts` 负责工具入参 → `RawProposalOp`；
> `server/govern/actions/` 负责展开 / 事务应用 / 回滚 / 快照读取。
> `proposals.ts` 现在只做编排（约 900 行，原 2400+ 行）。

```ts
// server/govern/actions/types.ts
import type { z } from "zod";
import type { Permission } from "@/server/validation";
import type { DbHandle } from "@/server/govern/audit-meta";
import type { AuditMeta } from "@/server/govern/audit-meta";
import type {
  PatchDiff,
  PatchValue,
  ProposalConflict,
  ProposalItem,
  ProposalSnapshot,
} from "@/server/govern/proposal-types";

export type GovernResource =
  | "domain"
  | "table"
  | "column"
  | "tag"
  | "definition";

export type GovernRisk = "low" | "medium" | "high";

/** 暂存阶段展开出的规范化操作：审批卡、apply、revert 共用这一份 */
export type ExpandedOp = {
  opIndex: number;
  actionId: string;                 // "domain.create"
  label: string;                    // "新建业务域「售后退货域」"
  /** 单目标操作（建域、改域、设默认域）的 before/after */
  target?: {
    entityType: GovernResource;
    entityId: string;
    label: string;
    before: Record<string, PatchValue>;
    after: Record<string, PatchValue>;
    diffs: PatchDiff[];
  };
  /** 批量操作的明细行 */
  items: ProposalItem[];
  skippedAlreadyMatched: number;
  /** 资源专用预览数据：标签 usedBy、口径全文、绑定列表等 */
  detail?: Record<string, unknown>;
};

export type ExpandCtx = {
  user: SessionUser;
  /** 预读的表 / 字段 / 域 / 标签 / 口径，避免事务内读 */
  reader: GovernReader;
};

export type ApplyCtx = {
  user: SessionUser;
  proposalId: string;
  /** 事务外预读的上下文，事务内只写不读 */
  reader: GovernReader;
};

export type GovernActionDef<I> = {
  id: string;
  resource: GovernResource;
  action: string;
  permission: Permission;
  risk: GovernRisk;
  input: z.ZodType<I>;
  /** 入参 → 规范化操作；只读，不写库；幂等剔除在这里做 */
  expand(input: I, ctx: ExpandCtx): Promise<ExpandedOp>;
  /** 事务内应用；返回应用条数 */
  apply(
    op: ExpandedOp,
    ctx: ApplyCtx,
    tx: DbHandle,
    snapshots: ProposalSnapshot[],
  ): Promise<number>;
  /** 按快照恢复；只处理自己产生的快照 */
  revert(
    snapshot: ProposalSnapshot,
    ctx: ApplyCtx,
    tx: DbHandle,
  ): Promise<void>;
  /** 依赖冲突扫描；命中即挂到 item.conflict，卡片默认不勾选 */
  conflicts?(op: ExpandedOp, ctx: ExpandCtx): Promise<ProposalConflict[]>;
};
```

### 5.2 P0 动作清单

| action id | 入参要点 | 权限 | 风险 | 备注 |
| --- | --- | --- | --- | --- |
| `domain.create` | `key?` / `name` / `description?` / `coreEntities?` / `enabled?` | `catalog:write` | 中 | 复用 `createDomain` |
| `domain.update` | `domainId` + 可改字段 | `catalog:write` | 中 | 复用 `updateDomain` |
| `domain.assign_tables` | `domainId` / `objectIds[]` | `catalog:write` | 中 | 空 `domainId` = 取消归类 |
| `domain.set_datasource_default` | `datasourceId` / `domainId` | `catalog:write` | 中 | 空 `domainId` = 取消默认域 |
| `domain.delete` | `domainId` / `confirm` | `catalog:write` + 管理员 | 高 | 表转未归类；数据源默认域清空 |
| `table.update_metadata` | `objectIds[]` / `patch` | `catalog:write` | 中 | 中文名、描述、负责人、认证、别名、关键词 |
| `table.set_domain` | `objectIds[]` / `domainId` | `catalog:write` | 中 | 表级单值域 |
| `table.set_time_dimension` | `objectIds[]` / `timeDimension` | `catalog:write` | 中 | 字段必须存在且启用 |
| `table.set_recall` | `objectIds[]` / `enabled` | `catalog:write` | 中 | 停用前扫 `usedBy` |
| `table.set_default_filter` | `objectId` / 条件树 | `catalog:write` | 高 | 执行前强制注入；卡片展示生成 SQL |
| `table.set_grain` | `objectId` / `grain[]` / `grainNote?` | `catalog:write` | 中 | 只声明粒度，不改写 SQL |
| `column.update` | `columnIds[]` / `patch` | `catalog:write` | 中 | 启用、中文名、注释、语义、角色、敏感级 |
| `column.update_assets` | `columnIds[]` / `patch` | `catalog:write` | 中 | 别名、关键词；同表别名唯一 |
| `column.set_tags` | `columnIds[]` / `tags[]` / `mode` | `catalog:write` | 中 | `append` / `replace` |
| `tag.create` | `key?` / `name` / `description?` | `catalog:write` | 中 | key 默认 `tag:名称` |
| `tag.update` | `tagId` + 可改字段 | `catalog:write` | 中 | key 不可改 |
| `tag.delete` | `tagId` / `confirm` | `catalog:write` + 管理员 | 高 | 从所有使用字段上移除 |
| `definition.create` | 完整口径草稿 + `inputs[]` | `metric:write` | 中 | 输入绑定用 `fieldId` |
| `definition.update` | `definitionId` + 完整草稿 | `metric:write` | 中 | 全量替换，避免半更新 |
| `definition.set_status` | `definitionId` / `enabled?` / `status?` / `reviewNeeded?` | `metric:write` | 低 | 状态流转与复核 |
| `definition.delete` | `definitionId` / `confirm` | `metric:write` + 管理员 | 高 | 定义与输入绑定一并删除 |
| `relation.create` | 两端表 / 列 / 基数 / 条件 | `catalog:write` | 高 | 跨库必须显式基数 |
| `relation.update` | `relationId` + 连接方式 / 基数 / 条件 / 说明 | `catalog:write` | 高 | 外键同步关系不可编辑 |
| `relation.toggle` | `relationId` / `enabled` | `catalog:write` | 中 | 启停 |
| `relation.declare_lookup` | `relationId` / `displayColumns` | `catalog:write` | 高 | 仅多→一 / 一对一 |
| `relation.revoke_lookup` | `relationId` | `catalog:write` | 中 | 保留关联本身 |
| `relation.delete` | `relationId` / `confirm` | `catalog:write` + 管理员 | 高 | 外键关系只停用并 dismissed |

### 5.3 注册表与工具的关系

```ts
// server/govern/actions/index.ts
export const ACTIONS: GovernActionDef<any>[] = [
  domainCreate, domainUpdate, domainAssignTables, domainSetDatasourceDefault,
  tableUpdateMetadata, tableSetDomain, tableSetTimeDimension, tableSetRecall,
  columnUpdate, columnUpdateAssets, columnSetTags,
  tagCreate, tagUpdate,
  definitionCreate, definitionUpdate, definitionSetStatus,
];

export const ACTIONS_BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));
```

工具只是注册表的“外壳”：

```ts
// server/agent/govern-tools.ts（示意）
const tool = {
  name: "govern_table",
  description: "暂存表级治理变更……",
  input: tableToolInput, // action 判别联合
  handler: async (input, ctx) => {
    const action = ACTIONS_BY_ID.get(`table.${input.action}`);
    // 1. 权限 2. 校验 3. expand（只读）4. appendDraft 5. 返回 staged
  },
};
```

---

## 6. 工具入参 Schema（示意）

### 6.1 `govern_domain`

```ts
const domainToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    key: z.string().max(40).optional(),
    name: z.string().min(1).max(40),
    description: z.string().max(500).default(""),
    coreEntities: z.array(z.string().max(40)).max(12).default([]),
    enabled: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("update"),
    domainId: z.string().min(1),
    name: z.string().min(1).max(40).optional(),
    description: z.string().max(500).optional(),
    coreEntities: z.array(z.string().max(40)).max(12).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("assign_tables"),
    domainId: z.string(), // "" = 取消归类
    objectIds: z.array(z.string().min(1)).min(1).max(500),
  }),
  z.object({
    action: z.literal("set_datasource_default"),
    datasourceId: z.string().min(1),
    domainId: z.string(), // "" = 取消默认域
  }),
]);
```

### 6.2 `govern_table`

```ts
const tableToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update_metadata"),
    objectIds: z.array(z.string().min(1)).min(1).max(500),
    patch: z.object({
      displayName: z.string().max(80).optional(),
      description: z.string().max(500).optional(),
      owner: z.string().max(64).optional(),
      certified: z.boolean().optional(),
      aliases: z.array(z.string().max(40)).max(5).optional(),
      keywords: z.array(z.string().max(40)).max(10).optional(),
    }),
  }),
  z.object({
    action: z.literal("set_domain"),
    objectIds: z.array(z.string().min(1)).min(1).max(500),
    domainId: z.string(), // "" = 取消归类
  }),
  z.object({
    action: z.literal("set_time_dimension"),
    objectIds: z.array(z.string().min(1)).min(1).max(500),
    timeDimension: z.string().max(80), // "" = 清除
  }),
  z.object({
    action: z.literal("set_recall"),
    objectIds: z.array(z.string().min(1)).min(1).max(500),
    enabled: z.boolean(),
  }),
]);
```

### 6.3 `govern_column`

```ts
const columnToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update"),
    columnIds: z.array(z.string().min(1)).min(1).max(500),
    patch: z.object({
      enabled: z.boolean().optional(),
      displayName: z.string().max(80).optional(),
      comment: z.string().max(500).optional(),
      semanticType: z.enum(["measure", "dimension", "time", "id", "text", "boolean", "unknown"]).optional(),
      role: z.enum(["measure", "dimension", "none"]).optional(),
      classification: z.enum(["none", "pii", "sensitive", "financial"]).optional(),
    }),
  }),
  z.object({
    action: z.literal("update_assets"),
    columnIds: z.array(z.string().min(1)).min(1).max(500),
    patch: z.object({
      aliases: z.array(z.string().max(40)).max(5).optional(),
      keywords: z.array(z.string().max(40)).max(10).optional(),
    }),
  }),
  z.object({
    action: z.literal("set_tags"),
    columnIds: z.array(z.string().min(1)).min(1).max(500),
    tags: z.array(z.string().min(1)).max(20),
    mode: z.enum(["append", "replace"]).default("append"),
  }),
]);
```

> 列 ID 使用与 UI / `/api/catalog/[id]` 一致的 `columnId`（去掉 `fld_` 前缀）。业务口径的输入绑定用完整 `fieldId`，由 `govern_inspect` 的 `columns` 视图额外返回。

### 6.4 `govern_tag`

```ts
const tagToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    key: z.string().max(60).optional(),
    name: z.string().min(1).max(40),
    description: z.string().max(500).default(""),
  }),
  z.object({
    action: z.literal("update"),
    tagId: z.string().min(1),
    name: z.string().min(1).max(40).optional(),
    description: z.string().max(500).optional(),
    enabled: z.boolean().optional(),
  }),
]);
```

### 6.5 `govern_definition`

```ts
const definitionDraftInput = z.object({
  key: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().min(1).max(80),
  definition: z.string().min(1).max(8000),
  aliases: z.array(z.string().max(64)).max(10).default([]),
  keywords: z.array(z.string().max(64)).max(20).default([]),
  tags: z.array(z.string()).max(20).default([]),
  enabled: z.boolean().default(true),
  status: z.enum(["draft", "certified", "deprecated"]).default("draft"),
  version: z.string().max(32).default(""),
  effectiveFrom: z.number().int().min(0).default(0),
  owner: z.string().max(64).default(""),
  inputs: z.array(z.object({
    alias: z.string().min(1).max(64),
    fieldId: z.string().min(1),
  })).default([]),
});

const definitionToolInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), ...definitionDraftInput.shape }),
  z.object({ action: z.literal("update"), definitionId: z.string().min(1), ...definitionDraftInput.shape }),
  z.object({
    action: z.literal("set_status"),
    definitionId: z.string().min(1),
    enabled: z.boolean().optional(),
    status: z.enum(["draft", "certified", "deprecated"]).optional(),
    reviewNeeded: z.boolean().optional(),
  }),
]);
```

### 6.6 `govern_submit`

```ts
const submitToolInput = z.object({
  title: z.string().min(1).max(80),
  summary: z.string().min(1).max(500),
});
```

---

## 7. 草稿、提交与审批

### 7.1 状态机

```
（无记录）
   │ 第一次 govern_* 调用
   ▼
 draft ── govern_submit ──▶ pending ── apply ──▶ applied ── revert ──▶ reverted
   │                           │
   │ 用户手动提交               └── reject ──▶ rejected
   └── 丢弃 / GC
```

规则：

- 一个 `conversation + turn` 最多一份 draft；同一 draft 可追加多个 action。
- draft 状态**不可审批**；`applyProposal` 拒绝非 `pending`。
- `govern_submit` 是唯一把 draft 变成 pending 的入口。
- 模型暂存后没有提交：卡片保留为“草稿（未提交）”，用户可以手动提交；**不会自动生效**。
- 用户取消：`rejected`；已应用：可 `revert`。
- 本轮结束后 draft 仍可继续追加吗？不做：下一轮重新开始一份新 draft，旧 draft 只能提交或丢弃，避免跨轮语义漂移。
- 草稿里所有操作都被幂等剔除（`skippedAlreadyMatched` 覆盖全部）时，`govern_submit` 返回 `noop` 并丢弃草稿，不生成 pending 卡片。

### 7.2 存储

复用 `governance_proposals`，不新增表：

- `status` 增加 `"draft"`（列为 text，无需 DDL）。
- `title` 暂用占位“待提交的治理草稿”，提交时覆盖。
- `operationsJson` 存规范化后的 `ExpandedOp[]`。
- `previewJson` 每次追加后重算。
- `turnId` / `conversationId` / `userId` 已有，按 `turnId + status='draft'` 找当前草稿。

新增服务函数（`server/govern/proposals.ts`）：

```ts
createDraft({ conversationId, turnId, userId, op }): Promise<{ id, preview }>
appendDraft(draftId, op, user): Promise<{ preview }>
submitDraft(draftId, { title, summary }, user): Promise<ProposalView>
discardDraft(draftId, user): Promise<void>
getDraftOfTurn(conversationId, turnId, userId): Promise<ProposalRow | null>
```

工具侧需要拿到与 `propose_governance` 相同的 `ProposalToolApi`（`session` + `emitProposal`）。第一次暂存后调用 `api.emitProposal(draftId)` 向前端推 `proposal` 事件，前端据此渲染 `draft` 卡片；后续暂存只更新卡片内容，不重复推送事件。

### 7.3 提交与等待

`govern_submit` 复用 V1 的 broker：

1. 找到当前 draft；空 → `noop`。
2. `submitDraft` → pending，重算最终 preview；如果全部操作本已满足，返回 `noop` 并丢弃草稿。
3. `registerProposalSession` / `waitForProposal`（与 `propose_governance` 相同）。
4. 返回：
   - `applied`：用户当场确认；
   - `rejected`：用户取消；
   - `pending_offline`：用户没处理，卡片留在对话里；
   - `noop`：所有操作本已满足。

`govern_submit` 的等待上限沿用 `PROPOSAL_WAIT_MS`（10 分钟）。

---

## 8. 提案模型泛化

### 8.1 `ProposalItem`

现有字段是为表 / 字段定制的。P0 需要泛化，同时保留旧字段以兼容历史提案：

```ts
export type ProposalItem = {
  itemId: string;

  /** 新：通用实体标识 */
  entityType?: "domain" | "table" | "column" | "tag" | "definition";
  entityId?: string;
  label?: string;
  sublabel?: string;
  /** 资源专用预览：标签影响面、口径绑定等 */
  detail?: Record<string, unknown>;

  /** 旧：表 / 字段专用；历史提案与现有卡片继续使用 */
  tableName?: string;
  schemaName?: string;
  datasourceName?: string;
  columnName?: string;

  diffs: PatchDiff[];
  conflict?: ProposalConflict;
};
```

渲染规则：有 `entityType` 走通用渲染；没有则回退到旧的 `tableName` / `columnName` 渲染。

### 8.2 `ProposalOp`

```ts
export type ProposalOp = {
  opIndex: number;
  actionId?: string;        // 新
  op: string;               // 旧字段保留，历史提案用
  label: string;
  target?: { ... };         // 泛化 entityType / entityId
  items: ProposalItem[];
  detail?: Record<string, unknown>;
  skippedAlreadyMatched: number;
};
```

### 8.3 `ProposalPreview`

`counts` 从固定四项扩成按资源计数：

```ts
counts: {
  tables: number;
  columns: number;
  domains: number;
  datasources: number;
  tags?: number;
  definitions?: number;
};
```

旧卡片只读前四项，不受影响。

### 8.4 `ProposalSnapshot`

`entityType` 增加 `"tag" | "definition"`：

```ts
entityType: "domain" | "object" | "field" | "datasource" | "tag" | "definition";
```

---

## 9. 读侧：`govern_inspect` 扩视图

现有视图保留：`domains` / `tables` / `columns` / `table_sample_meta`。

P0 新增：

| 视图 | 返回 | 用途 |
| --- | --- | --- |
| `tags` | id / key / name / description / enabled / usedBy 字段数 | 标签编辑前确认影响面 |
| `definitions` | id / key / name / status / enabled / 输入绑定摘要 / 失效数 | 口径编辑前定位 |
| `definitions` + `definitionId` | 完整定义文本 + 全部输入绑定 | 改口径前读全文 |
| `draft` | 当前草稿的操作、预览、影响面 | 提交前自检 |

同时：

- `columns` 视图增加完整 `fieldId`（`fld_xxx`），供业务口径输入绑定使用；`columnId`（去前缀）继续给字段配置用。
- `tables` 视图确保返回 `aliases` / `keywords` / `timeDimension` / `enabled` / `domainId` / `certified` / `owner`，供“改前值”展示。
- `govern_inspect` 的权限从 `catalog:write` 放宽到 `catalog:write || metric:write`（只读治理元数据）。

---

## 10. 权限

### 10.1 模式入口

当前 `/chat?mode=govern` 只对 `catalog:write` 可见。P0 含业务口径（`metric:write`），需要放宽：

```ts
// src/app/(console)/chat/page.tsx
const canGovern = can(user, "catalog:write") || can(user, "metric:write");
```

### 10.2 工具注册

`pi-tools.ts` 按权限注册：

```ts
if (mode === "govern") {
  pi.registerTool(governInspect); // catalog:write || metric:write
  if (can(user, "catalog:write")) {
    register govern_domain / govern_table / govern_column / govern_tag;
  }
  if (can(user, "metric:write")) {
    register govern_definition;
  }
  if (can(user, "catalog:write") || can(user, "metric:write")) {
    register govern_submit;
  }
}
```

注册时过滤只是“不诱导模型”；调用时仍然逐动作再校验一次。

### 10.3 审批权限

提案的必需权限由操作推导，不单独存列：

```ts
function requiredPermissionsOf(ops: ProposalOp[]): Permission[] {
  // actionId 带资源前缀；旧 op 默认 catalog:write
}
```

- 审批人 = 创建人 或 管理员；
- 且当前仍拥有**全部**必需权限；
- 缺权限时卡片显示“需要 metric:write”，按钮不可点；
- 旧提案（无 `actionId`）默认要求 `catalog:write`，行为不变。

---

## 11. 预览与 UI

### 11.1 通用提案卡

`proposal-card.tsx` 从“表 / 字段专用”改成“按资源分组”：

```
┌ 完善售后退货域 · 草稿 / 待审批 ─────────────────┐
│ 3 项变更 · 1 个域 · 2 张表                      │
│                                                 │
│ 业务域                                          │
│  · 新建「售后退货域」                            │
│    key: aftersales                              │
│    说明: 负责退款…【不含】正向支付下单           │
│                                                 │
│ 表                                              │
│  · fact_orders  中文名：订单主表 → 订单事实表    │
│  · dim_customer 停用问数召回：是 → 否            │
│    ⚠ 该表被 2 条业务口径引用                     │
└─────────────────────────────────────────────────┘
```

### 11.2 资源专用预览

| 资源 | 卡片必须展示 |
| --- | --- |
| 业务域 | 新建 / 修改的字段对比、核心实体、说明全文 |
| 表 | 表名、库.Schema、逐字段 before → after、冲突告警 |
| 字段 | 表.字段、逐字段 before → after、`usedBy` 引用 |
| 标签 | 名称、描述、影响字段数；删除（P0.5）时列出前 N 个字段；AI 单次删除影响 >200 字段会被拒绝 |
| 业务口径 | 完整定义文本（可滚动）、状态、输入绑定（变量 → 库.表.字段）、失效绑定标红 |

### 11.3 草稿卡

- 卡片头显示“草稿（未提交）”；
- 底部按钮：「提交审批」/「丢弃」；
- 提交走 `POST /api/govern/proposals/[id]/submit`；丢弃走 `DELETE /api/govern/proposals/[id]`（仅 draft 可删）；
- 提交后状态变 `pending`，按钮变「确认应用 / 取消」。

草稿卡的出现方式：

- `govern_*` 第一次暂存时，工具结果里返回 `draftId` 与预览；运行时向 SSE 推一个 `proposal` 事件（状态 `draft`），前端立即渲染草稿卡；
- 后续暂存只更新这张卡的内容；
- 页面刷新后，`GET /api/conversations?id=…` 返回的 `proposals` 里包含 `draft`，卡片照常还原。

### 11.4 审批按钮

- 缺必需权限时禁用，并显示缺少哪一项；
- 冲突行默认不勾选（沿用现有逻辑）；
- 应用失败回到 `pending` 并显示 `errorMessage`。

---

## 12. Prompt 变更

治理模式的系统提示词需要从“两个工具”改成“资源族工具 + 暂存/提交”：

```text
## 你能用的工具
- govern_inspect：只读探查（域 / 表 / 字段 / 标签 / 口径 / 草稿）
- govern_domain / govern_table / govern_column / govern_tag / govern_definition：
  暂存变更。它们只做校验和暂存，不会写库。
- govern_submit：把本次暂存的变更合并成一份提案，交人审批。

## 工作流程
1. 先 govern_inspect 拿真实 id 和当前值。
2. 用对应的 govern_* 暂存变更（可多次调用）。
3. 最后必须调用 govern_submit；不调用就不会生成提案。
4. 只有拿到 status="applied" 才能说“已生效”。

## 状态语义
- staged：已暂存，未提交，未生效
- pending：已提交，等审批
- applied：已生效
- rejected：用户取消
- noop：目标已满足
```

资源规范继续保留：

- 域说明必须写正反边界；
- 别名保义、关键词不保义；
- 停用字段前看 `usedBy`；
- 业务口径必须绑定真实 `fieldId`，不许编造；
- 一次提案只做一件相关的事；
- 不做删除、权限、数据源（P0 不可用）。

---

## 13. 服务层前置改造

这是改造量最大的部分。

### 13.1 标签写服务

现在标签的创建 / 更新 / 删除 / 列打标都在 `src/app/api/field-assets/route.ts` 里。需要抽到：

```ts
// server/govern/tags.ts
createTag(input, actor, meta?: AuditMeta, handle?: DbHandle)
updateTag(id, patch, actor, meta?, handle?)
deleteTag(id, actor, meta?, handle?)           // P0.5
setColumnTags(objectId, columnIds, tags, mode, actor, meta?, handle?)
```

要求：

- 校验（key 唯一、词表存在、别名冲突）与 UI 共用；
- 接受 `DbHandle`，能在提案事务里执行；
- 写审计统一走 `auditDetail` + `AuditMeta`；
- 删除标签时预读“哪些字段用了它”，供快照与预览。

### 13.2 业务口径写服务

`server/govern/business-definitions.ts` 现在直接使用全局 `db`，且 `validateDraft` 在写之前读表。事务内读会触发 libsql 的 `SQLITE_BUSY`。需要拆成两步：

```ts
prepareDefinition(draft, selfId?): Promise<{
  normalized: DefinitionDraft;
  resolvedInputs: { alias: string; fieldId: string }[];
  issues: string[];
}>
applyDefinition(prepared, actor, meta?, handle?): Promise<string>
```

- `prepare` 在事务外读：字段、标签词表、key 冲突、输入绑定；
- `apply` 在事务内只写：定义行 + 输入绑定行；
- `update` / `delete` 同样拆 prepare / apply；
- 审计统一。

### 13.3 表 / 字段 / 域

`server/govern/catalog-write.ts` 与 `domains.ts` 已经接受 `DbHandle` + `AuditMeta`，无需大改；只需要把新动作的 `expand` / `apply` 适配到注册表。

### 13.4 事务外预读

现有 `collectApplyContext` 要扩展：

- 表的当前值、字段的当前值、域的当前值；
- 标签行 + 使用它的字段；
- 业务口径行 + 输入绑定；
- 数据源默认域。

事务内只写不读，避免 `SQLITE_BUSY`。

---

## 14. 快照与回滚

| 动作 | 快照 | 回滚 |
| --- | --- | --- |
| `domain.create` | `domain.__created` | 删除该域 |
| `domain.update` | 每个被改列 | 恢复 |
| `domain.assign_tables` | `object.domain_id` before/after | 恢复 |
| `domain.set_datasource_default` | `datasource.default_domain_id` | 恢复 |
| `table.update_metadata` | `object` 每个被改列 | 恢复 |
| `table.set_domain` | `object.domain_id` | 恢复 |
| `table.set_time_dimension` | `object.time_dimension` | 恢复 |
| `table.set_recall` | `object.enabled` | 恢复 |
| `column.update` | `field` 每个被改列 | 恢复 |
| `column.update_assets` | `field.aliases` / `keywords` | 恢复 |
| `column.set_tags` | `field.tags` | 恢复 |
| `tag.create` | `tag.__created` | 删除标签 |
| `tag.update` | `tag` 每个被改列 | 恢复 |
| `definition.create` | `definition.__created` | 删除定义 + 输入绑定 |
| `definition.update` | `definition.__document`（定义行 + 输入绑定 JSON） | 整体恢复 |
| `definition.set_status` | `definition` 被改列 | 恢复 |

约定：

- 新建类用 `column = "__created"`，类似现有 `domain.__created`；
- 业务口径用 `__document` 存整份文档（定义 + 输入绑定），因为输入绑定是多行、逐列快照不划算；
- 删除类（P0.5）同样用 `__document`，回滚时重建；
- `revert` 前做冲突检查：目标当前值必须等于快照 `after`，否则拒绝覆盖并返回冲突清单。

---

## 15. 冲突检测

| 场景 | 规则 | 来源 |
| --- | --- | --- |
| 停用字段 | 被时间维度 / 粒度 / 默认筛选 / 业务口径 / 关联引用 → 告警 | `conflicts.ts` |
| 停用表召回 | 被业务口径 / 关联引用 → 告警 | `scanTableConflicts` |
| 删除标签（P0.5） | 被 N 个字段使用 → 告警并列出 | 新增 |
| 业务口径绑定失效 | 输入字段不存在 / 已停用 → 校验失败或告警 | `business-definitions.ts` |
| 别名冲突 | 同表内与其它字段重名 → 拒绝 | `field-assets.ts` |
| key 冲突 | 域 key / 口径 key 已存在 → 拒绝 | 服务层 |
| 重复暂存 | 同一 `action + entity + patch` 重复 → 合并 / 剔除 | 草稿层 |
| 幂等 | 目标已是目标值 → `skippedAlreadyMatched` | 各 action 的 expand |

---

## 16. 测试计划

新增 / 扩展：

| 测试 | 覆盖 |
| --- | --- |
| `test-govern-registry.ts` | action id 唯一、权限合法、schema 可解析、每个 action 都有 apply/revert |
| `test-govern-drafts.ts` | 建草稿、追加、提交、空草稿 noop、非本人不可操作、提交后不可追加 |
| `test-govern-actions.ts` | 每个 action 的 expand / preview / apply / revert；幂等；冲突 |
| `test-govern-proposals.ts` | 现有提案流程回归；新老 op 混用；回滚冲突 |
| `test-govern-ui-state.ts` | 卡片状态：draft / pending / applied / rejected / reverted；缺权限禁用 |
| `test-permissions.ts` | 模式入口、工具注册、审批人权限 |

重点断言：

- 暂存阶段资产表**零改动**；
- 提交后状态是 `pending`，不是 `applied`；
- 应用失败回滚，资产表不变；
- 回滚后值精确恢复，且不覆盖他人期间的修改；
- 缺 `metric:write` 的用户看不到 / 用不了口径工具。

---

## 17. 实施顺序

### Step 0：提案模型泛化（不改行为）

- `ProposalItem` / `ProposalOp` / `ProposalSnapshot` 加通用字段；
- 卡片渲染保留旧回退；
- 全量测试通过（现有提案行为不变）。

验收：现有 `propose_governance` 功能、卡片、回滚完全不变。

### Step 1：注册表 + 现有 5 个 op 迁移

- 建 `server/govern/actions/`；
- 把 `domain.*` / `table.batch_patch` / `column.batch_patch` 包成 action；
- `propose_governance` 内部改走注册表；
- 行为与现在一致。

验收：现有测试全绿；提案预览与执行结果逐字一致。

### Step 2：草稿 + 域 / 表 / 字段工具

- `draft` 状态、`createDraft` / `appendDraft` / `submitDraft`；
- `govern_domain` / `govern_table` / `govern_column` / `govern_submit`；
- `govern_inspect` 增加 `draft` 视图与 `fieldId`；
- Prompt 改成新工具集；
- `propose_governance` 从注册与提示词中移除（代码保留，仅供历史提案审批；不保留双写入口，避免模型混用）。

验收：一条“建域 → 归表 → 改描述”的多步任务生成一份提案、一个事务应用、一次回滚。

### Step 3：标签

- 抽取 `server/govern/tags.ts`；
- `tag.create` / `tag.update` + `govern_tag`；
- `column.set_tags` + `column.update_assets`；
- `govern_inspect` 增加 `tags` 视图。

验收：标签创建、改描述、批量打标都能生成提案；停用字段的 `usedBy` 告警正确。

### Step 4：业务口径

- `business-definitions.ts` 拆 prepare / apply，支持 `DbHandle` + `AuditMeta`；
- `definition.create` / `definition.update` / `definition.set_status` + `govern_definition`；
- `govern_inspect` 增加 `definitions` 视图（列表 + 单条全文）；
- 放宽治理模式入口到 `metric:write`；
- 审批权限按 `requiredPermissionsOf` 计算。

验收：口径创建 / 修改 / 状态流转可提案；输入绑定必须用真实 `fieldId`；缺 `metric:write` 的用户无法审批。

### Step 5：收尾

- 确认 `propose_governance` 已不在注册表与提示词中；清理旧测试对它的依赖（历史提案审批路径保留）；
- 卡片支持 `draft`；
- 草稿 GC（7 天 / 会话删除时）；
- 更新文档与 `docs/INDEX.md`；
- 全量回归。

---

## 18. 兼容与迁移

- **无需 DDL**：`governance_proposals.status` 是 text，增加 `draft` 不涉及表结构。
- **历史提案**：`ProposalItem` 旧字段保留，`op` 旧值保留；渲染回退。
- **`propose_governance`**：代码保留，停止注册与提示词引用；历史 pending 提案仍可审批。
- **草稿清理**：`/api/cron/gc` 增加删除 7 天前的 draft；删除会话时一并删除。
- **权限兼容**：没有 `actionId` 的旧提案默认要求 `catalog:write`，与现在一致。
- **MCP**：不新增治理写工具；`ALL_TOOLS` 不变。

---

## 19. P1 / P2 边界

| 阶段 | 内容 | 前置 |
| --- | --- | --- |
| P1a ✅ | 关联关系 | 已实施：`govern_relation` + `actions/relation.ts` + `relation-write.ts`；预览 ON / 基数；`__document` / `__deleted` 快照 |
| P1b ✅ | 表级默认筛选、业务粒度 | 已实施：`table.set_default_filter` / `table.set_grain` + `actions/table.ts`；卡片展示生成的 WHERE |
| P2 | 数据源元信息、测试连接、扫描 | 凭据不进模型；扫描改后台任务；删除保持人工 |
| P0.5 ✅ | 域 / 标签 / 口径删除 | 影响面预览、管理员二次确认、`__deleted` 快照 |
| 不做 | 权限 / 授权 / 数据范围、凭据读取、原始 SQL | 越权或不可逆 |

---

## 20. 开放问题

1. **删除是否进 P0.5？** 建议是，但必须管理员 + 影响面 + 二次确认；默认不注册给普通治理用户。
2. **业务口径更新是全量替换还是局部 patch？** 建议全量替换（定义文本 + 输入绑定一起改），只有 `set_status` 是局部。
3. **草稿跨轮是否保留？** 建议不保留：本轮结束未提交的草稿只能“提交或丢弃”，下一轮新建，避免语义漂移。
4. **标签删除的回滚范围？** 删除会改很多字段的 `tags`；快照量可能很大。建议限制单次删除影响的字段数，或在 P0.5 再定。
5. **是否需要 `govern_inspect view="draft"`？** 建议要；模型提交前能自检，用户也能在卡片上看清“还没提交”。
6. **工具名是否用 `govern_*` 前缀？** 建议是；与 `ask_user`、`govern_inspect` 一致，便于按模式分组。


---

## 21. 实施记录（P0，2026-12-14）

### 21.1 已落地

| 能力 | 落地位置 |
| --- | --- |
| 资源族工具（domain/table/column/tag/definition/submit） | `src/server/agent/govern-tools.ts` |
| 工具动作注册表（入参 → `RawProposalOp`） | `src/server/govern/tool-actions.ts` |
| 执行层动作注册表（expand / apply / revert / snapshot） | `src/server/govern/actions/`（domain / table / column / tag / definition） |
| 草稿：暂存 / 提交 / 丢弃 | `src/server/govern/proposals.ts`（`stageDraftOp` / `submitDraft` / `discardDraft`） |
| 草稿状态与草稿卡 | `governance_proposals.status = "draft"`、`proposal-card.tsx` |
| 草稿提交 / 丢弃端点 | `POST /api/govern/proposals/[id]/submit`、`DELETE /api/govern/proposals/[id]` |
| 表级业务域动作 | 新增 op `table.set_domain` |
| 标签写服务 | `src/server/govern/tags.ts` |
| 业务口径事务化写服务 | `business-definitions.ts` 的 `applyDefinitionCreate/Update/Patch/Document` |
| 读侧视图 | `govern_inspect` 新增 `tags` / `definitions` / `draft`；`columns` 增加完整 `fieldId` |
| 按动作权限 | `requiredPermissionsOf`；口径需 `metric:write`，其余 `catalog:write` |
| 治理模式入口 | `catalog:write || metric:write` |
| Prompt | 资源族工具 + `govern_submit` + 状态语义 |
| 测试 | `scripts/test-govern-tools-v2.ts`；`npm test` 全绿 |

### 21.2 与设计稿的差异

1. **执行层已收口**：`proposals.ts` 只保留编排（事务、快照、审批状态机、权限），
   各资源的 expand / apply / revert / readSnapshot 在 `server/govern/actions/`。
   新增一种操作 = 注册一个 action，不再改 `proposals.ts` 的大 switch。
2. **`propose_governance` 保留代码但不注册**：历史 pending 提案仍可审批；新会话只看到资源族工具。
3. **P0 不含删除、数据源、权限**：与设计稿一致；删除留 P0.5，数据源留 P2。
4. **`govern_table.set_time_dimension` 复用 `table.batch_patch`**：没有为它单独加 op；
   `set_domain` 因为原 patch 不包含域，单独加了 `table.set_domain`。
5. **业务口径更新是整份替换**：`definition.update` 必须同时给定义与输入绑定；只有 `set_status` 是局部。
6. **草稿空转**：提交时全部操作都被幂等剔除，会删除草稿并返回 `noop`，不生成 pending 卡片。

### 21.3 验证

```bash
npm run typecheck   # 通过
npm test            # 通过（含新增 test-govern-tools-v2.ts）
npm run build       # 通过
```


### 21.4 P0.5 删除补充（2026-12-14）

| 动作 | 实现 |
| --- | --- |
| `domain.delete` | `deleteDomain` 同时清空显式归属与数据源默认域；快照 `domain.__deleted` 记录域文档 + 表 ID + 数据源 ID；回滚重建域并恢复归属 / 默认域 |
| `tag.delete` | `tags.ts` 的 `deleteTagWithFields` / `restoreTagDoc`；快照 `tag.__deleted` 记录标签文档 + 每个受影响字段的 before/after tags；回滚重建词表并逐字段恢复 |
| `definition.delete` | 快照 `definition.__deleted` 记录整份文档（定义 + 输入绑定）；回滚用 `restoreDefinitionDocument` 重建 |

门禁：

- 仅管理员可暂存 / 提交 / 审批删除类提案；普通治理用户调用会得到 403。
- `confirm` 必须与名称完全一致（模型必须先用 `govern_inspect` 读到真实名称）。
- 提案卡展示影响面（表 / 字段 / 绑定数量与前 20 个对象）。
- 回滚冲突：同 key 已被重建、删除后表被归到别的域 / 数据源默认域被改、或标签删除后字段 tags 又被改过，拒绝覆盖并列出冲突项。


### 21.5 P1a 关联关系补充（2026-12-14）

| 能力 | 实现 |
| --- | --- |
| 关系写服务 | `server/govern/relation-write.ts`：校验、创建、更新、启停、lookup、删除、文档恢复 |
| 执行层 action | `server/govern/actions/relation.ts`：expand / apply / revert / readSnapshot |
| 工具 | `govern_relation`：create / update / toggle / declare_lookup / revoke_lookup / delete |
| 读侧 | `govern_inspect` 新增 `relations` 视图（按 objectIds / datasource 过滤，返回 edge 与 ON） |
| 预览 | 提案卡展示 edge、JOIN 方式、基数、附加条件、lookup 带出列与 ON 子句 |
| 删除 | 人工关系硬删除；外键同步关系只停用并标记 `dismissed:`；仅管理员，confirm 必须等于 edge；回滚按 `__deleted` 重建/恢复 |
| 边界 | `sync_fk` 仍只由扫描/页面触发：它要连源库，治理模式没有业务库连接，不暴露给模型 |


### 21.6 P1b 默认筛选 / 业务粒度补充（2026-12-14）

| 能力 | 实现 |
| --- | --- |
| 默认筛选 | `govern_table action=set_default_filter`；条件树递归 schema；expand 阶段校验字段、操作符与值形态，并按字段类型标注 numeric |
| 生成 SQL | 提案卡 `detail.note` 展示 `WHERE ...`；服务在 apply 前完成校验，事务内只写 |
| 粒度 | `govern_table action=set_grain`；选启用列作为粒度键，可带 ≤200 字说明；空数组清除 |
| 快照 | `object.default_filter` / `object.grain` / `object.grain_note`；revert 恢复 |
| 边界 | 默认筛选不接受自由 SQL；粒度不参与 SQL 改写，只下发给模型 |


### 21.7 UX 收尾（2026-12-14）

- 业务口径提案卡改为**专用折叠区块**：完整定义（≤8000 字）与输入绑定单独展示，逐行 diff 不再重复 `definition` / `inputs`，避免长文本把卡片撑爆；修改时同时展示「修改前 / 修改后」。
- 输入绑定在区块里显示为「变量 → 数据源.表.字段」，失效绑定标红。
- 标签删除增加 AI 侧影响上限：单次影响超过 200 个字段直接拒绝，提示到标签管理页人工处理。
