# AI 辅助治理（对话式配置治理资产）设计与落地方案

> **状态**：**已实施（Stage 0–4 全部落地）**，验收结果见 §11
> **日期**：2026-12-10
> **前序**：`docs/agent-intelligence-roadmap.md` §5（方向五 · AI 辅助治理）
> **约束遵循**：`docs/governance-principles.md`、`docs/mcp-tools-design.md`

---

> **更新（2026-12-14）**：治理写入口已从单一 `propose_governance` 拆成资源族工具
> （`govern_domain` / `govern_table` / `govern_column` / `govern_tag` / `govern_definition`）
> + `govern_submit`，并引入 `draft` 草稿状态；P0.5 补了管理员删除（域 / 标签 / 口径），P1a 补了关联关系，P1b 补了默认筛选与业务粒度。本文保留 V1 设计与验收记录；
> 新工具契约见 [ai-governance-tools-v2.md](ai-governance-tools-v2.md)。


## 1. 背景与定位

当前 ABI 平台的治理资产（业务域、表/字段元数据、是否纳入问数召回、默认筛选、业务粒度、关联关系、业务口径）全部依赖前端表单逐项配置。在实际使用中，表单在两类高频场景下效率极低：

1. **语义归纳与起草**（如「帮我完善公有数据业务域」）：需要通读数十张表的表名、注释与字段结构，归纳出符合域地图要求的边界说明（做什么 /【不含】什么）和核心实体。
2. **跨表批量配置**（如「将 `pd_shanxi` 库下所有表的 `create_user` 和 `create_time` 字段取消选中问数时不召回」）：当前元数据页树形界面只能逐表点选，几十张表重复勾选成本极高。

本方案将 `docs/agent-intelligence-roadmap.md` §5 的「提议 / 审批 / 执行」三段式架构，结合当前代码实现与真实场景落地为可实施设计。

---

## 2. 已确认的核心决策

| # | 决策项 | 结论 | 设计理由 |
| --- | --- | --- | --- |
| 1 | **入口与模式隔离** | **显式模式隔离（问数 vs 治理）** | `/chat` 顶栏提供「智能问数 \| 资产治理」模式切换（仅对有写权限用户可见），会话级通过 `conversations.mode` 隔离提示词、工具集与历史列表；同时支持从 `/domains`、`/metadata` 带上下文跳入治理对话，杜绝「边问数边误改口径」。 |
| 2 | **依赖冲突处理** | **标黄预警 + 默认跳过** | 批量停用字段/表时自动扫描 `timeDimension`、`grain`、`defaultFilter`、`business_definition_inputs`、`semantic_relations` 引用；命中的冲突项标黄置顶且默认不勾选，由操作者显式决定是否纳入本次变更。 |
| 3 | **提案卡片交互** | **卡片内可微调 + 逐行反选** | 域/表文本属性（`description`、`coreEntities`、`displayName`、`aliases`、`keywords`）支持在提案卡内直接编辑后应用；批量清单支持逐行取消勾选。 |
| 4 | **回滚机制** | **整张提案单一键回滚** | 落库时保存 `beforeSnapshotJson`；点击「撤销」按整单恢复至执行前状态。若执行后目标对象已被其它操作修改，则拒绝盲目覆盖并提示冲突。 |

---

## 3. 对原 Roadmap §5 的三处关键修正

对照当前代码库，原规划在落地前需要修正三个前提：

1. **V1 直接覆盖「业务域完善」与「受控批量操作」**
   原 Roadmap 将批量变更排在 G2（P2），G0 只做单表单字段修改。但单条改名在 UI 上本就很快，聊天治理真正的 10x 价值集中在**跨表批量操作**与**基于读表的语义归纳**。V1 通过「服务端展开确定性目标列表 + 逐行预览反选 + 单批上限保护」使批量变更同样安全可控。
2. **补充治理态只读探查工具（打破问数读工具的盲区）**
   现有 `search_assets` / `browse_catalog` / `get_table_detail` 统一走 `src/server/tools/access-scope.ts` 的 `loadVisibleScopeMulti`，会过滤掉 `objects.enabled = 0` 的表、`fields.enabled = 0` 的列，且 `list_datasources` 忽略空壳域与库级 `defaultDomainId`。如果域下暂无表，或想重新启用已被停用的字段，问数工具根本看不见它们。因此治理模式必须配独立的只读探查工具 `govern_inspect`。
3. **「持久化提案表 + 内存唤醒」混合模式替代纯内存 `ask_user`**
   `src/server/agent/ask-user.ts` 的 `PendingAsk` 存在进程内存中（10 分钟超时，服务重启即 410 失效，且只收一段文本）。治理提案往往需要用户去元数据页核对几分钟、或在卡片内编辑后再提交，因此提案必须先落入数据库 `governance_proposals` 表。SSE 连接存活时可直接唤醒本轮继续；即使超时、刷新或重启，历史对话中的提案卡依然可以通过 REST 接口独立完成审批或撤销。

---

## 4. 横切原则与安全边界

1. **绝不暴露给外部 MCP**：`govern_inspect` 与 `propose_governance` **不加入** `src/server/tools/registry.ts` 的 `ALL_TOOLS`（`/api/mcp` 保持全只读），仅在 `src/server/agent/pi-tools.ts` 中针对内置 Agent 且 `mode === "govern"` 时注入。
2. **权限严格透传，AI 不能提权**：
   - `govern_inspect` 与 `propose_governance` 校验当前会话用户具备 `catalog:write`（后续扩展业务口径时校验 `metric:write`）。
   - 对非管理员用户，批量探查与修改仍受 `accessPlanFor` / `tableAllowed` 边界约束（仅可治理其可见范围，或要求具备 `catalog:write` —— 与现有 `src/app/api/catalog/[id]/route.ts` 的权限语义保持一致）。
3. **提案 ≠ 执行**：模型调用 `propose_governance` 仅创建 `status = "pending"` 的记录，任何资产表（`domains` / `objects` / `fields`）在用户点击「确认应用」前零改动。
4. **写逻辑单一来源（前置重构）**：AI 执行必须与前端表单调用同一套服务层函数，走同一套校验、归一与 `logAudit()`。
5. **V1 明确不做**：删除资产（表/域/口径）、修改权限与数据范围（`scopes` / `datasource_grants`）、修改业务口径与复杂条件树（`defaultFilter` / `grain` / `semantic_relations` 留到 V1.5 增量接入 `operations` union）。

---

## 5. 数据模型与服务层收口

### 5.1 前置重构：服务层下沉与审计补全

目前 `business-definitions`、`default-filter`、`grain`、`relations`、`field-assets` 已在 `src/server/govern/` 收敛，但以下四个写入口仍散落在 Route Handler 中，且部分缺少审计：

| 现有路由 | 现状缺口 | 收口目标模块 |
| --- | --- | --- |
| `src/app/api/domains/route.ts` | 逻辑在路由内 | `src/server/govern/domains.ts` |
| `src/app/api/catalog/route.ts`（`PATCH`） | 无 `logAudit` | `src/server/govern/catalog-write.ts` |
| `src/app/api/catalog/[id]/route.ts`（`domainId` / `timeDimension` / 列属性） | 改 `domainId`、`timeDimension`、列属性（含 `enabled`）无 `logAudit` | `src/server/govern/catalog-write.ts` |
| `src/app/api/semantic/route.ts`（`toggle`） | 逻辑在路由内 | `src/server/govern/catalog-write.ts` |

统一服务层接受可选 `auditMeta?: { source: "ui" | "ai_proposal"; proposalId?: string }`，写入 `audit_logs.detail`（保持现有 `audit_logs` 表结构不变），使审计记录可清晰区分「表单修改」「AI 提案应用」「AI 提案回滚」。

### 5.2 Schema 变更（`src/server/db/schema.ts`）

#### A. `conversations` 表增加 `mode` 字段

```ts
mode: text("mode").notNull().default("ask"), // "ask" | "govern"
```

* 迁移（`db/migrate.ts`）幂等添加列，存量会话默认为 `"ask"`。
* 读取方：`GET /api/conversations` 按 `mode` 过滤列表；`POST /api/conversations/turn` 校验传入 `mode` 与已有会话 `conv.mode` 一致（不允许同一会话混跑两种模式）。

#### B. 新增 `governance_proposals` 表

```ts
export const governanceProposals = sqliteTable(
  "governance_proposals",
  {
    id: id(),                                              // prop_xxx
    conversationId: text("conversation_id").notNull(),
    turnId: text("turn_id").notNull(),
    userId: text("user_id").notNull(),
    title: text("title").notNull(),                        // 如「完善公有数据业务域」
    summary: text("summary").notNull().default(""),        // 变更理由与范围说明
    /** pending | applied | rejected | reverted | expired */
    status: text("status").notNull().default("pending"),
    /** 规范化操作列表（JSON ProposalOp[]），所有批量条件已展开为显式 ID 与 before/after */
    operationsJson: text("operations_json").notNull(),
    /** 影响面摘要 + 依赖冲突警告列表（JSON ProposalPreview） */
    previewJson: text("preview_json").notNull(),
    /** 执行前快照（JSON ProposalSnapshot[]），仅在 apply 时原子写入，供 revert 精确回滚 */
    beforeSnapshotJson: text("before_snapshot_json").notNull().default("[]"),
    /** 用户在卡片上做的微调与剔除记录（JSON） */
    userEditsJson: text("user_edits_json").notNull().default("{}"),
    errorMessage: text("error_message").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
    resolvedAt: integer("resolved_at"),
    revertedAt: integer("reverted_at"),
  },
  (t) => [
    index("gov_prop_conv_idx").on(t.conversationId, t.createdAt),
    index("gov_prop_turn_idx").on(t.turnId),
    index("gov_prop_user_idx").on(t.userId, t.status),
  ],
);
```

**「有读取方才算活着」核查**（`docs/governance-principles.md`）：

| 字段 / 表 | 读取方 | 作用 |
| --- | --- | --- |
| `conversations.mode` | `/api/conversations`、`/api/conversations/turn`、前端聊天工作区 | 隔离问数与治理会话列表、提示词和工具集 |
| `governance_proposals` | 提案工具、`ProposalBroker`、`/api/govern/proposals/[id]/*`、对话回放 `turns` 聚合、前端 `GovernanceProposalCard` | 持久化待审批卡片、支持微调/反选/跨刷新审批、支持整单回滚 |

---

## 6. Agent 工具契约（仅限 Govern 模式）

工具注册边界（`src/server/agent/pi-tools.ts`）：

```ts
// mode === "ask"（默认）：ALL_TOOLS + ask_user（与现状一致）
// mode === "govern"：仅当 can(user, "catalog:write") 时注册：
//   - govern_inspect（治理态只读探查）
//   - propose_governance（生成结构化提案）
//   - ask_user（澄清范围歧义，与问数复用同一 broker）
```

> **为什么治理模式不混入 `execute_sql`？**
> 避免模型在治理模式下跑业务查数或误写探查 SQL；治理配置只需要读平台元数据库（`datasources` / `domains` / `objects` / `fields` / `business_definitions` / `semantic_relations`），无需连业务库执行 SQL。若后续 G3 需结合样例数据做推断，可通过 `govern_inspect` 复用 `native_fields.stats.samples`。

### 6.1 `govern_inspect`（治理态只读探查）

统一覆盖「找域、找库/Schema、找表、批量找字段、抽样读表结构归纳语义」：

```ts
const governInspectInput = z.object({
  view: z.enum(["domains", "tables", "columns", "table_sample_meta"]),
  /** 数据源过滤（支持 id 或精确/模糊名称，自动识别库名与 schemaName） */
  datasource: z.string().optional(),
  schemaName: z.string().optional(),
  domainId: z.string().optional(),
  /** 仅看未归类表（有效域为空） */
  unclassifiedOnly: z.boolean().optional(),
  /** 表名关键字/前缀过滤（如 "ods_"） */
  tablePattern: z.string().optional(),
  /** 指定表 ID 列表 */
  objectIds: z.array(z.string()).max(100).optional(),
  /** 字段名精确匹配列表（如 ["create_user", "create_time"]） */
  columnNames: z.array(z.string()).max(50).optional(),
  /** 字段启用状态过滤（默认不过滤，可查已停用列） */
  columnEnabled: z.boolean().optional(),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
```

各 `view` 返回精简结构：
* **`domains`**：全部域（含停用与空描述域 `id`、`key`、`name`、`description`、`coreEntities`、`enabled`、`tableCount`），外加 `datasourceDefaults[]`（含 `datasourceId`、`datasourceName`、`defaultDomainId`、`schemas[]`）与 `unclassifiedTableCount`。
  * *关键设计*：返回每个数据源下包含哪些 `schemaName`，让模型一眼分辨用户说的「`pd_shanxi` 库」是 `datasource.name` 还是 `objects.schemaName`。
* **`tables`**：返回表列表（不过滤 `objects.enabled = 0`），每张表包含 `objectId`、`datasourceId`、`datasourceName`、`schemaName`、`name`、`displayName`、`comment`、`description`、`effectiveDomainId`、`explicitDomainId`、`enabled`（是否纳入问数）、`certified`、`timeDimension`、`enabledColumnCount`、`totalColumnCount`。
* **`columns`**：跨表按条件检索列（不过滤 `fields.enabled = 0`），每列返回 `columnId`、`objectId`、`tableName`、`schemaName`、`datasourceName`、`name`、`displayName`、`comment`、`dataType`、`semanticType`、`role`、`enabled`、`usedBy`（是否被当前表的 `timeDimension` / `grain` / `defaultFilter`、或任何 `business_definition` / `semantic_relation` 引用）。
* **`table_sample_meta`**：用于「完善业务域 / 表描述」的批量轻量读取。一次最多返回 40 张表的 `name`、`displayName`、`comment`、`description` 及每张表前 20 个重要列（`name` + `displayName/comment`），防止大表撑爆上下文。

### 6.2 `propose_governance`（生成变更提案）

#### 入参 Schema（V1 操作集）

```ts
const proposalOpSchema = z.discriminatedUnion("op", [
  // 1. 业务域 CRUD（不含删除）
  z.object({
    op: z.literal("domain.create"),
    name: z.string().min(1).max(40),
    key: z.string().optional(),
    description: z.string().max(500).default(""),
    coreEntities: z.array(z.string().max(40)).max(12).default([]),
    enabled: z.boolean().default(true),
  }),
  z.object({
    op: z.literal("domain.update"),
    domainId: z.string().min(1),
    name: z.string().min(1).max(40).optional(),
    description: z.string().max(500).optional(),
    coreEntities: z.array(z.string().max(40)).max(12).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    op: z.literal("domain.set_datasource_default"),
    datasourceId: z.string().min(1),
    domainId: z.string(), // "" = 取消默认域
  }),
  z.object({
    op: z.literal("domain.assign_tables"),
    domainId: z.string(), // "" = 取消显式归类（回退跟随库）
    objectIds: z.array(z.string().min(1)).min(1).max(500),
  }),

  // 2. 表级批量元数据更新（含是否纳入问数、中文名、描述、别名、关键词、时间维度、认证）
  z.object({
    op: z.literal("table.batch_patch"),
    objectIds: z.array(z.string().min(1)).min(1).max(500),
    patch: z.object({
      displayName: z.string().optional(),
      description: z.string().optional(),
      aliases: z.array(z.string()).max(10).optional(),
      keywords: z.array(z.string()).max(20).optional(),
      certified: z.boolean().optional(),
      enabled: z.boolean().optional(),
      timeDimension: z.string().optional(),
    }),
  }),

  // 3. 字段级批量更新（明确 columnIds，含是否纳入问数召回 enabled、中文名、注释、语义、角色、敏感级、召回资产）
  z.object({
    op: z.literal("column.batch_patch"),
    columnIds: z.array(z.string().min(1)).min(1).max(500),
    patch: z.object({
      enabled: z.boolean().optional(),
      displayName: z.string().optional(),
      comment: z.string().optional(),
      semanticType: z.enum(["measure", "dimension", "time", "id", "text", "boolean", "unknown"]).optional(),
      role: z.enum(["measure", "dimension", "none"]).optional(),
      classification: z.enum(["none", "pii", "sensitive", "financial"]).optional(),
      aliases: z.array(z.string()).max(5).optional(),
      keywords: z.array(z.string()).max(10).optional(),
      tags: z.array(z.string()).optional(),
    }),
  }),
]);

export const proposeGovernanceInput = z.object({
  title: z.string().min(1).max(80),
  summary: z.string().min(1).max(500),
  operations: z.array(proposalOpSchema).min(1).max(20),
});
```

#### 工具内部处理流程

1. **权限检查**：校验 `can(ctx.user, "catalog:write")`，否则抛出 `ToolError("没有治理写权限", "forbidden")`。
2. **展开与幂等过滤**：
   - 将所有 `objectIds` / `columnIds` / `domainId` 查库解析为真实实体，校验存在性与可见性；
   - **幂等剔除**：如果目标字段当前值已经等于 `patch` 的值（例如某张表的 `create_time` 本来就是 `enabled = false`），自动将其归入 `preview.skippedAlreadyMatchedCount`，不放进待变更清单，保持 Diff 干净。
   - 若所有项都已是目标状态（有效变更数为 0），直接返回工具结果告知模型「无需修改，所有目标已满足条件」，不生成空提案卡。
3. **业务校验与依赖冲突扫描**：
   - 复用了服务层的别名冲突检查（同表别名唯一）、标签词表校验、`timeDimension` 列存在性校验等；
   - **冲突规则（核心）**：
     - 当 `column.batch_patch` 包含 `enabled: false` 时，检查每一列是否处于以下引用中：
       1. `objects.timeDimension === col.name`
       2. `parseGrainKeys(objects.grain)` 包含 `col.name`
       3. `defaultFilter` 条件树引用了 `col.name`
       4. `business_definition_inputs.fieldId === col.fieldId`
       5. `semantic_relations` 的 `leftColumn` / `rightColumn` / `displayColumns` 引用了 `col.name`
     - 当 `table.batch_patch` 包含 `enabled: false` 时，检查该表是否被 `business_definition_inputs` 或 `enabled = 1` 的 `semantic_relations` 引用。
   - 命中的每一项都会生成结构化告警 `conflict: { level: "warn", reasons: string[] }`，并把该项的 **`defaultSelected` 设为 `false`**（其余无冲突项 `defaultSelected = true`）。
4. **落库与下发**：
   - 写入 `governance_proposals`（`status = "pending"`）；
   - 通过流事件向前端发出 `proposal` 事件；
   - 进入有界等待（参考 `ask-user.ts` 注册按 `conversationId` 索引的 `ProposalBroker`）：
     - 若用户当场点击「确认应用」或「取消」，工具立即返回结构化结果 `{ status: "applied" | "rejected", appliedCount, skippedCount, revertedAvailable }`，模型据此生成最终总结；
     - 若等待超时或连接中断，工具返回 `{ status: "pending_offline", proposalId }`，本轮结束，提案卡仍留在对话记录中随时可点。

---

## 7. API 契约与执行/回滚逻辑

### 7.1 提案操作端点

| 方法与路径 | 权限 | 入参 | 行为 |
| --- | --- | --- | --- |
| `POST /api/govern/proposals/[id]/apply` | `catalog:write` | `{ excludedItemIds?: string[], overrides?: Record<opIndex, PartialPatch> }` | 二次校验权限与规则 → 在 DB 事务内采集 `beforeSnapshotJson` → 调用 `server/govern/*` 应用变更（跳过 `excludedItemIds`）→ 写 `audit_logs` → 更新状态为 `applied` → 若该提案仍在等待流则唤醒 `ProposalBroker` |
| `POST /api/govern/proposals/[id]/reject` | `catalog:write` | `{ reason?: string }` | 校验归属与 `status === "pending"` → 标为 `rejected` → 唤醒 `ProposalBroker` |
| `POST /api/govern/proposals/[id]/revert` | `catalog:write` | — | 校验 `status === "applied"` → 逐项比对目标当前值是否仍等于当时的 `after`（若已被人/其它流程改过，返回 `409 Conflict` 列出冲突项拒绝覆盖）→ 在事务内恢复至 `beforeSnapshotJson` → 标为 `reverted` → 写回滚审计日志 |

> **关键健壮性保证**：
> * 只能操作**本人创建的**或**管理员**可管的提案（校验 `proposal.userId === user.id || user.isAdmin`），且再次校验 `can(user, "catalog:write")`（防止生成提案后权限被收回）。
> * `apply` 操作要求原子幂等：`UPDATE governance_proposals SET status='applying' WHERE id=? AND status='pending'` 抢占，避免双击提交。

### 7.2 卡片内微调（`overrides`）的设计约束

前端 `GovernanceProposalCard` 允许用户在点「确认应用」前调整：
1. **域 / 表文本字段**：修改 `domain.create` / `domain.update` 的 `name`、`description`、`coreEntities`，或 `table.batch_patch` 的 `displayName`、`description`；
2. **批量明细反选**：在 `domain.assign_tables`、`table.batch_patch`、`column.batch_patch` 的明细表里勾选/反选具体某一行（冲突行默认未勾选，用户可手动勾选强行停用，但弹窗二次确认提示）。

服务端收到 `overrides` 后**必须重新过一遍 Zod 校验与业务规则校验**（如 `coreEntities` 限 12 个、同表别名冲突检测），并将最终生效的变更记入 `userEditsJson` 和实际应用的快照中。

---

## 8. 提示词与前端体验设计

### 8.1 治理模式专用 System Prompt（`src/server/agent/system-prompt.ts`）

将 `buildAgentSystemPrompt` 按 `mode: "ask" | "govern"` 分支，`govern` 模式下：
1. **不输出 SQL 与 Chart 约束**：移除 `execute_sql` / `export_data` / `abi://` 与 `chart` 格式要求；最终回答可用简洁 Markdown 或 `{ summary, explanation, warnings }`（不强求 SQL）。
2. **写前必查纪律**：任何修改前必须先用 `govern_inspect` 摸清当前状态（库名 vs Schema 名、现有域描述、已有字段状态）。
3. **语义撰写规范**（内嵌在 prompt 中，确保模型生成的质量对齐平台规范）：
   * 业务域 `description`（≤500 字）须明确写出**正向范围 + `【不含】` 负向边界**（参考 [domain-client.tsx](file:///Users/renyi/code/abi/src/app/%28console%29/domains/domain-client.tsx#L150)）；
   * `coreEntities`（≤12 个）应提炼高频核心业务名词，不堆砌技术列名；
   * 区分「别名（保义等价）」与「关键词（召回线索，不保义）」。
4. **禁止口头承诺**：必须调用 `propose_governance` 生成提案卡；若未调用该工具，绝不允许在回答中声称「已为你修改 / 已提交配置」。
5. **歧义先澄清**：如用户说的「xx 库」同时匹配多个数据源的 `schemaName`，先调用 `ask_user` 给选项让用户确认范围，再生成提案。

### 8.2 前端界面改造

1. **会话模式切换（[chat-workspace.tsx](file:///Users/renyi/code/abi/src/app/%28console%29/chat/chat-workspace.tsx)）**：
   * 当用户具备 `catalog:write`（后续含 `metric:write`）权限时，工作区顶部展示双模式切换器：`[ 智能问数 ]` / `[ 资产治理 ]`；
   * 切换模式时清空当前输入态并按 `mode` 切换左侧会话历史列表，右侧「资产」面板在治理模式下可隐藏或替换为「本次变更提案清单」。
   * **快捷入口联动**：
     * 在 `/domains` 页面（[domain-client.tsx](file:///Users/renyi/code/abi/src/app/%28console%29/domains/domain-client.tsx)）右上角增加「AI 完善业务域」，点击跳转 `/chat?mode=govern&q=帮我检查并完善当前业务域的描述和核心实体`；
     * 在 `/metadata/[datasourceId]` 页面（[config-client.tsx](file:///Users/renyi/code/abi/src/app/%28console%29/metadata/%5BdatasourceId%5D/config-client.tsx)）右上角增加「AI 批量治理」，点击跳转 `/chat?mode=govern&ds=${datasource.id}`。

2. **提案卡片 `GovernanceProposalCard`（参考 [question-card.tsx](file:///Users/renyi/code/abi/src/app/%28console%29/chat/question-card.tsx)）**：
   * **顶部状态栏**：标题 + 状态徽标（`待确认` / `已应用 · N 项` / `已取消` / `已撤销`）。
   * **结构化 Diff 区**：
     * 对于 `domain.*`：展示 `Before / After` 对比，且 `After` 的域描述与核心实体标签提供轻量编辑框 / ChipInput，直接在卡内修改；
     * 对于 `column.batch_patch` / `table.batch_patch`：顶部展示聚合摘要（如「数据源 A · Schema `pd_shanxi` · 命中 38 张表共 72 个待停用字段，另有 4 个字段本已停用、1 个字段存在引用冲突已默认跳过」），下方可折叠展开逐行表格（复选框 + 表名 + 字段名 + 冲突警告标签 + `Before → After`）。
   * **底部操作栏**：
     * `pending` 态：`[ 确认应用（已选 N 项） ]`、`[ 取消 ]`；
     * `applied` 态：展示执行时间与影响数 + `[ 撤销此次变更 ]`（带二次确认）；
     * `reverted` 态：灰色展示「已于 HH:mm 撤销」。

---

## 9. 两个核心场景的端到端推演

### 场景 A：「帮我完善公有数据业务域」

1. 用户切到「资产治理」模式发送指令。
2. Agent 调 `govern_inspect({ view: "domains" })`，发现「公有数据」域 `id = dom_pub`，`description = ""`，`coreEntities = []`，当前关联 14 张表（或暂无关联表）。
3. Agent 调 `govern_inspect({ view: "table_sample_meta", domainId: "dom_pub" })` 读取这些表的表名、注释和核心列（若当前 0 张表，则检查 `unclassifiedOnly: true` 或先调 `ask_user` 请用户指定公有数据对应哪个库/Schema）。
4. Agent 归纳出业务范围、排除边界和 8~10 个核心实体，调用 `propose_governance` 生成 `domain.update` 提案（如有明显应归属该域的未归类表，也可在同提案里附带 `domain.assign_tables`）。
5. 前端渲染提案卡，用户直接在卡内修改了一句边界说明后点击「确认应用」。
6. `POST /api/govern/proposals/[id]/apply` 调 `server/govern/domains.ts` 落库、记录 `beforeSnapshot` 和 `audit_logs`，卡片转为 `已应用`（附带撤销按钮）。

### 场景 B：「帮我将 `pd_shanxi` 库下的所有表的 `create_user` 和 `create_time` 字段取消选中问数时不召回这些字段」

1. Agent 调 `govern_inspect({ view: "domains" })` 拿到数据源列表及其下属 `schemas[]`，发现：
   - 情况 1：唯一数据源下的 `schemaName = "pd_shanxi"` 命中 → 直接推进；
   - 情况 2：多个数据源都有 `pd_shanxi` schema → 先调 `ask_user` 给可选数据源名称让用户勾选范围。
2. Agent 调 `govern_inspect({ view: "columns", datasource: ..., schemaName: "pd_shanxi", columnNames: ["create_user", "create_time"] })`，拿到全部匹配列（共 80 个字段，其中 6 个已是 `enabled = false`，剩余 74 个为 `enabled = true`，且其中 `t_order.create_time` 被表配置设为 `timeDimension`）。
3. Agent 调 `propose_governance` 提交 `column.batch_patch`（传入这 74 个 `columnId`，`patch: { enabled: false }`）。
4. 服务端生成提案时：
   - 自动扫描出 `t_order.create_time` 存在依赖冲突，标记 `conflict: "该列当前被 t_order 设为时间维度（timeDimension）"` 并将该行置顶且 `defaultSelected = false`；
   - 其余 73 个字段 `defaultSelected = true`。
5. 前端卡片清晰呈现：「拟停用 37 张表的 73 个字段（已跳过 6 个本就停用的字段；**1 个冲突字段默认未勾选**）」。用户核对后点击「确认应用（73 项）」。
6. 服务端在事务内通过 `server/govern/catalog-write.ts` 批量将 73 列 `fields.enabled` 置 0，写入 `beforeSnapshotJson` 与 `audit_logs`。如果用户事后后悔，点一次「撤销此次变更」即可全部恢复。

---

## 10. 实施阶段拆分与验收标准

| 阶段 | 工作内容 | 关键产出文件 |
| --- | --- | --- |
| **Stage 0 · 服务层与审计收口** | 将 `domains`、`catalog`、`catalog/[id]`、`semantic` 的写逻辑下沉至 `src/server/govern/`，补全全量写操作 `logAudit`（含 `source` / `proposalId`） | `src/server/govern/domains.ts`、`src/server/govern/catalog-write.ts`、各 API 路由瘦身 |
| **Stage 1 · 持久化与审批引擎** | `conversations.mode` 与 `governance_proposals` 建表迁移；`ProposalBroker` 与 `apply / reject / revert` 服务与 REST 接口；依赖冲突扫描器 | `src/server/db/schema.ts`、`src/server/db/migrate.ts`、`src/server/govern/proposals.ts`、`src/app/api/govern/proposals/[id]/*` |
| **Stage 2 · 工具与治理提示词** | 实现 `govern_inspect` 与 `propose_governance`；在 `pi-tools.ts` 按 `mode === "govern"` 门控注册；扩展 `system-prompt.ts` 与 `run-stream.ts` 事件 | `src/server/tools/govern-inspect.ts`、`src/server/agent/propose-governance.ts`、`src/server/agent/pi-tools.ts`、`src/server/agent/system-prompt.ts` |
| **Stage 3 · 前端双模式与提案卡** | `/chat` 增加问数/治理模式切换与会话隔离；新增 `GovernanceProposalCard`（支持微调、反选、应用、撤销）；`/domains` 与 `/metadata` 增加快捷跳转 | `src/app/(console)/chat/chat-workspace.tsx`、`proposal-card.tsx`、`domain-client.tsx`、`config-client.tsx` |
| **Stage 4 · 端到端验证** | 覆盖单测与集成测试（见下表） | `scripts/test-govern-proposals.ts` |

### 验收标准

1. **权限与协议隔离**：`ALL_TOOLS` / `/api/mcp` 数量与只读性不变；无 `catalog:write` 权限的用户无法在界面看到治理模式，强行调用提案或审批接口返回 `403`。
2. **未确认零副作用**：提案处于 `pending` 或 `rejected` 时，`domains` / `objects` / `fields` 表无任何写入。
3. **冲突保护生效**：停用被 `timeDimension` / `grain` / `defaultFilter` / `business_definition_inputs` / `semantic_relations` 引用的列时，卡片默认不勾该列且展示明确告警。
4. **持久性与回滚**：等待审批期间刷新页面或重启服务，历史对话中的提案卡依然可点「确认应用」；已应用提案支持一键撤销回 `beforeSnapshot`，且目标被后续修改时拒绝覆盖并给出冲突提示。
5. **审计一致**：通过聊天执行的变更与前端表单修改写入同一套 `audit_logs` 格式，且能通过 `source = "ai_proposal"` 精确回溯到对应 `proposalId`。

---

## 11. 实施记录与验收结果

> 本节记录落地时与设计的**实际差异**，以及每一条验收标准的验证方式。
> 测试脚本：`scripts/test-govern-proposals.ts`（24 条断言，已接入 `npm test`）。

### 11.1 落地文件（与 §10 的差异）

| 阶段 | 设计预期 | 实际落地 | 说明 |
| --- | --- | --- | --- |
| Stage 0 | `govern/domains.ts`、`govern/catalog-write.ts` | ✅ 同上，另加 `govern/audit-meta.ts` | 审计来源标记与 `DbHandle` 抽成独立模块：所有写服务共用同一份 `detail` 格式与「事务内外同一套写函数」的约定 |
| Stage 1 | `govern/proposals.ts`、`api/govern/proposals/[id]/*` | ✅ 同上，另加 `govern/proposal-types.ts`、`govern/proposal-broker.ts`、`govern/conflicts.ts`、`govern/proposal-actions.ts` | **契约单独成文件**（工具/服务/前端三方共用）；**冲突扫描独立**（表级与列级、卡片与 `usedBy` 两种出口同一套规则）；`proposal-actions.ts` 是因为 Next.js 路由文件只能导出 HTTP 方法 |
| Stage 2 | `tools/govern-inspect.ts`、`agent/propose-governance.ts` | ✅ 同上 | — |
| Stage 3 | `proposal-card.tsx` | ✅ 同上 | — |
| Stage 4 | `scripts/test-govern-proposals.ts` | ✅ 同上 | — |

### 11.2 实施中发现并修正的问题（设计文档未预见的）

1. **事务内不能读。** libsql 的写事务从第一条写语句开始持有锁，而连接上的普通读走另一条隐式事务，
   在写事务中途插入一条读会直接 `SQLITE_BUSY: database is locked`。
   → 写服务函数统一接受可选句柄 `DbHandle`，apply / revert **先在事务外把要用到的行全部读好**
   （`collectApplyContext` / `collectRevertContext`），事务内只写。`logAudit` 同样接受可选句柄。
2. **「空提案」判定把域级操作漏了。** 初版按「明细行数」判断有没有变更，而 `domain.update`
   这类域级操作没有明细行 —— 于是「完善业务域说明」（§9 场景 A 的主用法）被判成空提案、建不出来。
   → 判据改为「明细行数 + 有 diff 的域级操作数」。
3. **快照必须记「将要写进去的值」，不能用原始提案值。** 用户在卡片里改过描述、或写服务的归一
   （如核心实体去重）让值变样时，两者会不同；用原始值做快照，撤销会把用户改过的版本判成冲突。
   → `itemDesired()` 以 item 的 after 为底叠加卡内微调，快照取自同一份结果。
4. **`GovernError` 需要映射成 HTTP 状态码。** 否则服务层的 403「没有治理写权限」会落进 `handle()`
   的 500 分支，前端把「你没权限」显示成「服务器内部错误」。→ `server/http.ts` 统一处理。
5. **鉴权错误码要忠实。** `requirePermission` 抛的是 403（已登录但无权限），而 turn 路由原先把
   所有鉴权失败一律改写成 401，会让前端误以为会话过期。→ 保留原状态码。
6. **`conversations.mode` 在两条建表路径上都要有。** `db/ddl.ts` 的建表语句与 `db/migrate.ts` 的补列
   各管一批库（全新库 / 老库 / 不走 `migrate()` 的测试脚本），只改一处会有库缺列。

### 11.3 验收标准逐条核对

| # | 标准 | 结果 | 验证方式 |
| --- | --- | --- | --- |
| 1 | 权限与协议隔离：`ALL_TOOLS` / `/api/mcp` 数量与只读性不变；无 `catalog:write` 的用户看不到治理模式，强行调用返回 403 | ✅ | 测试断言 `govern_inspect` / `propose_governance` 不在 `ALL_TOOLS`；只读访客访问 `/chat?mode=govern` 无治理横幅、`POST /api/conversations/turn` 与 apply 均返回 403 |
| 2 | 未确认零副作用：`pending` / `rejected` 时资产表无任何写入 | ✅ | 对 `domains / objects / fields / datasources` 做全表指纹比对，生成与取消提案前后完全一致 |
| 3 | 冲突保护：停用被 `timeDimension` / `grain` / `defaultFilter` / `business_definition_inputs` / `semantic_relations` 引用的列时，默认不勾且告警 | ✅ | 五类引用各造一条夹具，断言全部命中 `conflict` 且排在最前；apply 时冲突项被跳过 |
| 4 | 持久性与回滚：刷新 / 重启后提案卡可点；已应用支持一键撤销；目标被后续修改时拒绝覆盖 | ✅ | 提案住在 `governance_proposals` 表（无内存状态），REST 可独立完成审批；重复 apply 返回 409；`revert` 冲突抛 `RevertConflictError` 且不覆盖 |
| 5 | 审计一致：AI 变更与表单修改写同一套 `audit_logs`，`source = "ai_proposal"` 可回溯 `proposalId` | ✅ | 断言审计 `detail` 含 `via=ai_proposal proposalId=prop_x`；撤销为 `via=ai_revert`；表单路径不带后缀（保持历史格式） |

### 11.4 V1 边界（与 §4.5 一致）

未实现且刻意留到后续：删除资产、权限与数据范围、业务口径的增改、`defaultFilter` / `grain` /
`semantic_relations` 的 AI 写入口。`operations` union 已预留扩展位：新增一种操作 = 在
`proposal-types.ts` 加一个成员 + 在 `proposals.ts` 的 `expandOne` / `applyTargetOperation` /
`applyItems` 各加一个分支，快照与回滚框架无需改动。
