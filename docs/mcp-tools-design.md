# Agent + MCP Tools 架构设计

> **分支**：`refactor/deepseek/agent-mcp`（自 `refactor/agent-mcp` 切出）
> **状态**：Phase 0–5 已实现，见文末「§12 实现记录」
> **日期**：2024-11-30（设计） / 2024-11-30（实现）

---

## §0 动机与定位

### 现状

当前智能问数链路是一条**固定管线**：

```
用户 → route.ts → ask.ts（意图 → 检索 → 澄清 → planWide / 单阶段 → guard → scope → 执行 → 持久化）
```

这条管线的问题：

1. **不可外接**：只能通过 ABI 自己的 `/api/ask` 接口调用，无法给 Claude Code、Codex、Cursor 等外部 Agent 使用
2. **不可组合**：每一步硬编码在 `ask.ts` 2000+ 行的流程里，无法按需跳步、重试或自由编排
3. **检索与执行耦合**：模型不知道自己要什么，链路替它决定（TopN 表、单/多表判定），导致信息不足时只能走澄清旁路
4. **改善靠改管线**：每修一个 edge case 都在已经很长的管线里加 if-else

### 目标

把治理资产暴露为一组**高质量 MCP 工具**：

- 任何支持 MCP 协议的 Agent 均可接入（外部 Agent = Claude Code / Codex / 自研框架均可）
- ABI 自己的 `/ask` UI 也换成**通用 Agent SDK + 同一套工具**
- 工作重点聚焦于**工具质量**（准确、安全、可评测），Agent 层可随时替换

### 与现有架构的关系

本分支与 `feat/ask-pipeline-simplify` **完全互斥**，不修改旧管线。旧管线保留到新架构验证通过后再删。

---

## §1 整体架构

```
┌──────────────────────────────────────────────────────────────┐
│  Agent 层（可替换）                                            │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐        │
│  │ Claude Code  │  │ Codex / GPT  │  │ ABI 内置 SDK │        │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘        │
│         │                 │                 │                │
│         └─────────── MCP Protocol ──────────┘                │
│                           │                                  │
├───────────────────────────┼──────────────────────────────────┤
│  MCP Server（本分支核心）    │                                  │
│                           ▼                                  │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │                   Tool Dispatcher                       │ │
│  │  Bearer Token → SessionUser → 权限上下文解析              │ │
│  └───┬──────┬──────┬──────┬──────┬──────┬──────┬──────┬────┘ │
│      │      │      │      │      │      │      │      │      │
│      ▼      ▼      ▼      ▼      ▼      ▼      ▼      ▼      │
│   ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐  │
│   │ T1 │ │ T2 │ │ T3 │ │ T4 │ │ T5 │ │ T6 │ │ T7 │ │ T8 │  │
│   └────┘ └────┘ └────┘ └────┘ └────┘ └────┘ └────┘ └────┘  │
│                                              ┌────┐          │
│                                              │ T9 │          │
│                                              └────┘          │
├──────────────────────────────────────────────────────────────┤
│  基础设施层（已有）                                             │
│  ┌────────────┐ ┌──────────┐ ┌──────────┐ ┌──────────────┐  │
│  │ SQLite 元库 │ │ Connectors│ │ Policy   │ │ Wide-Plan    │  │
│  │ (db/schema) │ │ (drivers) │ │ (scope)  │ │ (graph/sql)  │  │
│  └────────────┘ └──────────┘ └──────────┘ └──────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

**10 个工具** = 10 个独立函数，每个对应一个**决策意图**或**安全边界**。

> T1–T9 是一期设计；**T2b `browse_catalog`** 是补充的「浏览模态」入口（见下方 §2.1）。

---

## §2 工具总览

| # | 名称 | 决策意图 | 写操作 | 安全边界 |
|---|------|---------|--------|---------|
| T1 | `list_datasources` | "我能问哪些数据源？" | 无 | grant 过滤 |
| T2 | `search_assets` | "这个业务概念在哪里？" | 无 | grant 过滤 |
| T2b | `browse_catalog` | "系统里都有哪些数据？" | 无 | grant 过滤（不可见表只给数量） |
| T3 | `get_table_detail` | "这张表怎么用？" | 无 | column deny/mask |
| T4 | `get_metric_definition` | "这个指标怎么算？" | 无 | 无 |
| T5 | `get_table_relations` | "这张表能关联谁？" | 无 | grant 过滤 |
| T6 | `check_join_path` | "这几张表怎么 JOIN？" | 无 | 路径合法性校验 |
| T7 | `probe_column_values` | "这个字段都有哪些值？" | 只读 SQL | grant + scope |
| T8 | `execute_sql` | "执行这条查询" | 只读 SQL + 审计 | guard + scope + audit |
| T9 | `read_query_result` | "翻页读结果" | 无 | runId 归属校验 |

### 工具 SRP 原则

这里的「单一职责」不是代码级 SRP（一个函数只做一件事），而是**决策意图级**：

> **一个工具 = 一个决策意图 / 一个安全边界**

反例：如果把 `get_table_relations` 和 `check_join_path` 合并成一个工具，Agent 需要在"浏览邻居"和"验证路径"之间做模态切换——这会增加 prompt 复杂度和误调率。

反例：如果把 `search_assets` 按资产类型拆成 `search_tables`、`search_columns`、`search_metrics`、`search_glossary`，Agent 无法预判业务概念落在哪个注册表——需要盲猜调 4 次。

### §2.1 浏览 vs 搜索：为什么 `browse_catalog` 不并进 `search_assets`

`search_assets` 要求 `query` 必填，且**按词表打分召回、score=0 的资产不返回**。这决定了它只能回答
「这个业务概念落在哪」，回答不了「这个库里有什么」：

| 用户问法 | 问题特征 | `search_assets` 的行为 | 结论 |
| --- | --- | --- | --- |
| 「上月各品类退货率」 | 有具体业务概念 | 「退货率」「品类」命中词表，返回带 matchReasons 的候选 | ✅ 搜索模态 |
| 「你们系统里有哪些数据可以查？」 | **没有关键词** | 只能拿「数据」「表」去撞：要么泛词误命中全库，要么返回空 | ❌ |
| 「销售域有哪些核心表？」 | 有**结构化条件**（业务域 + 认证），没有业务概念 | 「销售域」不是资产名，`domain` 过滤无从表达 | ❌ |
| 「库里已经认证了哪些指标？」 | 结构化条件（类型 + 认证状态） | 同上 | ❌ |

所以两者是**模态**的分工，而不是「同一个工具的两种参数」：

- `search_assets`：**给定 query，回答「像什么」**。输出按相关度排序，带 `matchReasons`，`unmatchedTokens` 表达能力缺口。
- `browse_catalog`：**不给 query，回答「有什么」**。输出是某个过滤范围内的**全集视图**（分页），外加各业务域的计数（数据地图）。

这与 `get_table_relations`（浏览邻居）↔ `check_join_path`（验证路径）的拆分是同一个逻辑：
浏览负责**发现**，决策负责**验证**。

不合并的另外两个理由：

1. **输出形状不同**。搜索结果必须带命中原因才能解释「为什么是它」；浏览结果刻意只给极轻的索引（一句话描述 + objectId），
   否则「看看库里有什么」会变成一次 10 万 token 的响应。把两种形状塞进一个工具，模型很难知道该读哪个分支。
2. **提示词语义不同**。`search_assets` 的 `unmatchedTokens` 语义是「库里可能没有这个概念」；
   浏览范式下没有「未命中」这回事，只有「范围内为空」，需要的是分页与过滤建议。

---

## §3 工具详细设计

### T1 · `list_datasources`

**意图**：Agent 感知环境——当前用户被授权访问哪些数据源。

**输入 Schema**：

```typescript
// 无必选参数
type ListDatasourcesInput = {
  /** 可选：只看某种类型 */
  type?: "clickhouse" | "mysql" | "postgresql" | "sqlite";
};
```

**输出 Schema**：

```typescript
type ListDatasourcesOutput = {
  datasources: {
    id: string;
    name: string;
    type: SourceType;
    description: string;
    status: "ok" | "error" | "unknown";
    /** 该用户在此数据源上可访问的表数量 */
    accessibleTableCount: number;
  }[];
};
```

**安全**：
- 只返回 `datasource_grants` 中当前用户（直接 + 角色继承）有 `allow` 且未被 `deny` 覆盖的数据源
- 不返回连接配置、密钥等运维信息

**内部逻辑**：
- 查 `datasources` 表 + `datasource_grants` 做权限过滤
- `accessibleTableCount` = 该数据源下 `objects` 中 `certified=1` 且用户有权限的表数

---

### T2 · `search_assets`

**意图**：统一语义搜索——把用户的业务概念（"退货率"、"客户名"、"GMV"）映射到治理资产。

**输入 Schema**：

```typescript
type SearchAssetsInput = {
  /** 用户的问题或关键词 */
  query: string;
  /** 限定搜索范围 */
  datasourceId?: string;
  /** 返回数量上限，默认 10 */
  topK?: number;
};
```

**输出 Schema**：

```typescript
type SearchAssetsOutput = {
  tables: {
    objectId: string;
    datasourceId: string;
    name: string;              // 物理表名
    displayName: string;       // 中文名
    description: string;
    domain: string;            // 业务域
    certified: boolean;
    /** 该表命中的原因（可解释性） */
    matchReasons: MatchReason[];
    /** 该表下匹配到的字段摘要（前 5 个），帮 Agent 快速判断是否是目标表 */
    matchedColumns: {
      name: string;
      displayName: string;
      semanticType: string;
      matchReasons: MatchReason[];
    }[];
    /** 综合相关性分数（0~1） */
    score: number;
  }[];
  metrics: {
    id: string;
    code: string;
    name: string;
    description: string;
    agg: string;
    /** 绑定到哪张语义表 */
    tableName?: string;
    score: number;
  }[];
  glossary: {
    id: string;
    term: string;
    definition: string;
    synonyms: string[];
    /** 绑定的字段 */
    bindings: { datasourceId: string; object: string; column: string }[];
    score: number;
  }[];
};
```

**安全**：
- 所有返回的 table 必须经过 `datasource_grants` 权限过滤
- `columns` 中 `enabled=0` 的不参与匹配也不返回
- `columnRules` 中 `action=deny` 的列不返回

**内部逻辑**（复用 + 修复）：
- 核心复用 `lexicon.ts`（Gazetteer 词表匹配）和 `retrieve.ts`（评分逻辑）
- **修复 consumed 数组同名列抑制 bug**：同名列跨表时，第一张表命中不应消耗位置导致后续表被跳过
- **扩展**：当前 `retrieveContext` 只返回 tables/columns，不返回 metrics/glossary；本工具需要在词表中加入 metric.name/synonyms 和 glossary.term/synonyms
- **扩展**：为每个返回条目附带 `matchReasons`，让 Agent 能解释"为什么推荐这张表"

---

### T2b · `browse_catalog`

**意图**：无关键词的**冷启动 / 全景浏览**——「你们系统里有哪些数据可以查？」「销售域有哪些核心表？」
「库里已经认证了哪些指标？」只做**结构化过滤 + 分页**，不做语义匹配（语义匹配是 T2 的职责）。

**输入 Schema**（除 `assetType` 外全部可选——冷启动时 Agent 可能什么都不传）：

```typescript
type BrowseCatalogInput = {
  /** 资产类型，默认 "table" */
  assetType?: "table" | "metric" | "glossary";
  /** 限定数据源；省略则浏览全部可访问的数据源 */
  datasourceId?: string;
  /** 业务域过滤；"(未分类)" 表示只看没有业务域的表；省略则不过滤 */
  domain?: string;
  /** 只看已认证（表：certified；指标：status=certified；术语：status=approved） */
  certifiedOnly?: boolean;
  offset?: number;
  limit?: number;       // 默认 50，最大 200
  /** 是否附带各业务域的资产计数（数据地图），默认 true */
  includeDomains?: boolean;
};
```

**输出 Schema**（刻意极轻：只给定位下一步所需的最小摘要）：

```typescript
type BrowseCatalogOutput = {
  /** 一句话结论：范围 / 数量 / 主要业务域 / 未分类提示 */
  hint: string;
  assetType: "table" | "metric" | "glossary";
  filters: { datasourceId?: string; domain?: string; certifiedOnly: boolean };
  items: {
    /** 下一步调 get_table_detail / get_metric_definition 用 */
    objectId: string;
    name: string;          // 物理表名 / 指标 code / 术语本身
    displayName: string;
    domain: string;        // 空字符串 = 未分类
    certified: boolean;
    description: string;   // 截断到 80 字
    schemaName?: string;   // table
    tableNames?: string[]; // metric：涉及的表
  }[];
  page: { offset: number; limit: number; total: number; hasMore: boolean };
  /** 数据地图（按数量降序，含 (未分类)）；一张表属于多个域时逐域计入 */
  domains?: { domain: string; count: number; certifiedCount: number }[];
  /** 三类资产的可见总数，不受本次过滤影响：省掉「这里有没有指标」的二次调用 */
  totals: { tables: number; metrics: number; glossary: number };
  /** 命中数据源但不在访问范围内的表**数量**（不泄露表名） */
  inaccessibleTableCount?: number;
  /** 结果为空时的下一步建议 */
  nextStep?: string;
};
```

**安全**：
- 只返回当前账号可访问且未删除（`missing=0`）的对象；不可见的表只计入 `inaccessibleTableCount`
- `datasourceId` 不存在返回 `not_found`（不静默返回空——否则 Agent 以为「这个库没数据」而去猜别的库）
- 指标按其**输入字段所在的表**判权：涉及的表都不可见，则该指标不出现

**内部逻辑**：
- 可见范围（可见对象 + 访问计划）与业务域推导抽到 `tools/access-scope.ts`，与 T2 **共用同一份实现**，
  避免「搜索说能看、浏览说不能看」
- **业务域口径与目录页 `/api/catalog` 一致**：`tableDomains()` 由**启用列的标签**单向推导；
  `objects.domain` 已关闭写入口、仅作历史值，**不参与**过滤（否则 Agent 会按一个只在库里残留的旧值去过滤）
- **指标（派生字段）不归属单张表**：它在哪个业务域 / 数据源，由「输入字段所在的表」决定；
  跨表指标归入其涉及各表的业务域并集。涉及的表用 `loadFieldsOfTables` 的展开逻辑得出
- 排序统一「已认证优先，其次按名称」，保证分页稳定（同一页不重复、不漏项）

**已知限制**：
- 指标「涉及哪些表」按**输入直接指向的字段**求（与 `createDerivedField` 记录 `involvedTables` 同口径）。
  父子指标（派生字段输入指向另一个派生字段）时，`resolveNativeInputs` 存在展开不到底的问题，
  此处不做递归，宁可少算一张表也不误报

---

### T3 · `get_table_detail`

**意图**：获取某张表的完整"使用契约"——Agent 拿到这个输出就能写 SQL。

**输入 Schema**：

```typescript
type GetTableDetailInput = {
  /** 表的 objectId（从 search_assets 拿到）或 schema.tableName */
  tableId: string;
  datasourceId: string;
};
```

**输出 Schema**：

```typescript
type GetTableDetailOutput = {
  objectId: string;
  datasourceId: string;
  name: string;                 // 物理表名
  schemaName: string;           // 所属 schema
  displayName: string;
  description: string;
  kind: "table" | "view" | "materialized_view";
  domain: string;
  certified: boolean;
  timeDimension: string;        // 时间维度字段名
  /** 表级默认筛选（所有查询必须带上） */
  defaultFilter: {
    column: string;
    op: string;
    values: string[];
    /** 渲染好的 SQL 片段，可直接拼入 WHERE */
    sql: string;
  }[];
  /** 数据源方言 */
  dialect: Dialect;
  /** 方言相关的 SQL 编写提示 */
  dialectHints: string;
  columns: {
    name: string;
    displayName: string;
    dataType: string;
    semanticType: string;       // measure | time | id | text | boolean | unknown
    role: string;               // metric | dimension | none
    comment: string;
    isPk: boolean;
    isNullable: boolean;
    aliases: string[];
    /** 被 mask 策略影响的列标注 "masked" */
    accessLevel: "normal" | "masked";
    /** 数据分类 */
    classification: string;
    /** 统计信息（null_ratio, distinct, min, max, samples） */
    stats: ColumnStats | null;
  }[];
  /** 该表的行数与大小（如有） */
  rowCount: number | null;
  sizeBytes: number | null;
};
```

**安全**：
- `columnRules.action = "deny"` 的列**不返回**（Agent 完全不知道它的存在）
- `columnRules.action = "mask"` 的列返回但 `accessLevel = "masked"`，`stats` 置 null
- `enabled = 0` 的列**不返回**
- 表级权限由调用方的 grant 链路保障（调不到就是没权限）

**内部逻辑**：
- 查 `objects` + `columns`（`enabled=1`）+ `fieldTags` + `scopes`（当前用户的 columnRules）
- `defaultFilter` 从 `objects.default_filter` JSON 解析，调用 `conditionTreeSql()` 渲染
- `dialectHints` 从 `prompt.ts` 中的 `dialectHints()` 函数复用

---

### T4 · `get_metric_definition`

**意图**：获取指标的完整口径定义——Agent 写出的 SQL 需要与指标口径一致。

**输入 Schema**：

```typescript
type GetMetricDefinitionInput = {
  /** 指标 ID 或 code（从 search_assets 拿到） */
  metricId: string;
};
```

**输出 Schema**：

```typescript
type GetMetricDefinitionOutput = {
  id: string;
  code: string;
  name: string;
  description: string;
  synonyms: string[];
  /** 聚合方式 */
  agg: "sum" | "count" | "count_distinct" | "avg" | "max" | "min" | "ratio" | "raw";
  /** ratio 类指标的表达式，如 sum(amount)/count(distinct user_id) */
  expression: string;
  /** 指标绑定的度量列 */
  metricColumn: string;
  /** 指标额外过滤（SQL WHERE 片段） */
  extraFilter: string;
  /** 格式化方式 */
  format: "number" | "currency" | "percent" | "integer";
  unit: string;
  /** 绑定的物理表信息 */
  boundTable: {
    objectId: string;
    datasourceId: string;
    name: string;
    displayName: string;
  } | null;
  /** 相关的业务术语 */
  relatedGlossary: {
    term: string;
    definition: string;
  }[];
  status: "draft" | "certified" | "deprecated";
};
```

**安全**：
- 只返回绑定表在用户权限范围内的指标
- `extraFilter` 透明返回（给 Agent 拼 WHERE 用）

**内部逻辑**：
- 查 `metrics` + `semantic_tables` → `objects`（取表信息）
- 通过 `glossary.bindings` 匹配同表同列的术语条目
- 保留独立工具而不合并到 `get_table_detail`，因为：
  - 一张表上可能有 N 个指标，全塞进表详情会 token 爆炸
  - Agent 有时只需要看指标不需要全表结构
  - 指标可以跨表（ratio 类）

---

### T5 · `get_table_relations`

**意图**：事实查询——某张表能关联到哪些表？（1-2 跳邻居）

**输入 Schema**：

```typescript
type GetTableRelationsInput = {
  /** 表的 objectId 或物理表名 */
  tableId: string;
  datasourceId: string;
  /** 跳数上限，默认 2，最大 3 */
  maxHops?: number;
};
```

**输出 Schema**：

```typescript
type GetTableRelationsOutput = {
  /** 中心表 */
  center: { objectId: string; name: string; displayName: string };
  edges: {
    relationId: string;
    /** 多端（左表） */
    leftTable: { objectId: string; name: string; displayName: string };
    leftColumns: string[];
    /** 一端（右表） */
    rightTable: { objectId: string; name: string; displayName: string };
    rightColumns: string[];
    cardinality: "many_to_one" | "one_to_one" | "one_to_many" | "many_to_many";
    joinType: "left" | "inner";
    role: "join" | "lookup";
    /** lookup 时自动带出的展示列 */
    displayColumns: string[];
    /** 附加条件的可读描述 */
    conditionsDesc: string;
    /** 渲染好的 ON 子句 SQL 片段 */
    onSql: string;
    /** 该边距中心表的跳数 */
    hops: number;
    description: string;
  }[];
};
```

**安全**：
- 只返回两端表都在用户权限范围内的边
- 只返回 `enabled=1` 的关联

**内部逻辑**：
- 以 `tableId` 为起点，BFS 遍历 `semantic_relations`（限 maxHops 层）
- 每条边调用 `onCondition()` + `parseCols()` 生成 `onSql`
- 不做路径规划、不做 fanout 判定（那是 `check_join_path` 的职责）

**设计要点**：
- 与 `check_join_path` 分离 = **浏览 vs 决策**的分工
- Agent 先调 T5 看邻居、决定要哪些表，再调 T6 验证完整路径

---

### T6 · `check_join_path`

**意图**：验证性工具——给定一组表，计算确定性 JOIN 路径并检测 fanout 风险。

**输入 Schema**：

```typescript
type CheckJoinPathInput = {
  datasourceId: string;
  /** 基底表（事实表，多端） */
  baseTable: string;
  /** 要接入的其他表 */
  targetTables: string[];
  /** 可选：消歧提示（同一对表间有多条边时） */
  joinHints?: {
    fromTable: string;
    toTable: string;
    fromColumns: string[];
    toColumns: string[];
  }[];
};
```

**输出 Schema**：

```typescript
type CheckJoinPathOutput = {
  /** 路径是否可行 */
  feasible: boolean;
  /** 不可行时的失败码与建议 */
  error?: {
    code: WideFailCode;
    detail: string;
    suggestions: string[];
  };
  /** 可行时：排好序的 JOIN 步骤 */
  joinSteps?: {
    step: number;
    fromTable: string;
    fromAlias: string;
    toTable: string;
    toAlias: string;
    joinType: "LEFT JOIN" | "INNER JOIN";
    onClause: string;
    cardinality: string;
    /** lookup 自动展开的列 */
    autoExpandedColumns?: string[];
  }[];
  /** fanout 警告（非阻断但需要 Agent 注意） */
  warnings: string[];
};
```

**安全**：
- 所有涉及的表必须在用户权限内
- 不执行任何 SQL，纯图算法

**内部逻辑**（复用 wide-plan 引擎）：
- 复用 `wide-plan/graph.ts` 的 `assemble()`：最短路径路由、桥接表发现、方向校验
- 复用 `wide-plan/graph.ts` 的 `detectFanout()`：多事实表 fanout 检测
- 复用 `wide-plan/lookup.ts` 的 `expandLookups()`：lookup 边自动展开
- 包装成独立函数，不依赖 WidePlan IR（直接接受表名列表）

**失败码映射**（复用 `WideFailCode`）：

| 失败码 | 含义 | Agent 应该怎么办 |
|--------|------|-----------------|
| `multiple_paths` | 两表间存在多条等长路径 | 提供 `joinHints` 消歧 |
| `direction_violation` | base 不在多端，会放大行数 | 换 baseTable |
| `fanout` | ≥2 个多端事实表互相放大 | 拆成两次查询 |
| `unreachable_table` | 某表无法通过关联图到达 | 确认关联配置或拆查询 |

---

### T7 · `probe_column_values`

**意图**：受控的值探测——Agent 需要知道某个字段的候选值来写 WHERE 条件。

**输入 Schema**：

```typescript
type ProbeColumnValuesInput = {
  datasourceId: string;
  /** 物理表名 */
  tableName: string;
  /** 列名 */
  columnName: string;
  /** 可选：模糊筛选 */
  filter?: string;
  /** 返回数量上限，默认 50，最大 200 */
  limit?: number;
};
```

**输出 Schema**：

```typescript
type ProbeColumnValuesOutput = {
  tableName: string;
  columnName: string;
  values: {
    value: string | number | null;
    count: number;
  }[];
  /** 该列的总 distinct 数（如果超过 limit 则标记截断） */
  totalDistinct: number | null;
  truncated: boolean;
};
```

**安全**：
- **权限三重检查**：
  1. `datasource_grants`：表级访问权限
  2. `columns.enabled`：列是否启用
  3. `columnRules`：deny → 拒绝；mask → 拒绝（mask 列不允许看原值）
- **SQL 注入防护**：表名、列名用标识符引用（方言感知），`filter` 用参数化查询
- **defaultFilter 自动注入**：生成的 `SELECT DISTINCT` 自动带上表级默认筛选
- **审计**：写入 `audit_logs`

**内部逻辑**：
- 生成 `SELECT "col", COUNT(*) AS cnt FROM "table" [WHERE defaultFilter AND col LIKE ?] GROUP BY 1 ORDER BY cnt DESC LIMIT ?`
- 通过对应数据源的 Connector `execute()` 执行

---

### T8 · `execute_sql`

**意图**：**唯一的 SQL 执行网关**——所有查询必须经过此工具。

**输入 Schema**：

```typescript
type ExecuteSqlInput = {
  datasourceId: string;
  /** Agent 生成的 SQL */
  sql: string;
  /** 最大返回行数，默认 1000，上限 5000 */
  maxRows?: number;
};
```

**输出 Schema**：

```typescript
type ExecuteSqlOutput = {
  /** 执行结果 ID，用于 read_query_result 翻页 */
  runId: string;
  /** 执行状态 */
  status: "success" | "error";
  /** 错误信息 */
  error?: {
    message: string;
    /** 错误可修复性判定 */
    verdict: "FIXABLE" | "UNFIXABLE";
    /** 修复建议 */
    hints: string[];
  };
  /** 成功时 */
  columns?: { name: string; type: string }[];
  /** 前 N 行数据（嵌入在响应中，避免小结果集还要再调 T9） */
  rows?: Record<string, unknown>[];
  /** 总行数 */
  totalRows?: number;
  /** 是否有更多行需要用 read_query_result 翻页 */
  hasMore?: boolean;
  /** 执行耗时 */
  durationMs?: number;
  /** 安全闸门应用的改写信息 */
  appliedRewrites: {
    /** 行级过滤 */
    rowFilters: AppliedFilters[];
    /** 列级遮蔽 */
    columnMasks: AppliedMasks[];
    /** 默认筛选注入 */
    defaultFilters: AppliedFilters[];
    /** 自动追加的 LIMIT */
    limitAppended: boolean;
  };
  /** 实际执行的 SQL（改写后） */
  executedSql: string;
  /** 警告信息 */
  warnings: string[];
};
```

**安全**（执行前管线，**不可绕过**）：

```
Agent SQL
  ↓
① sql-fixup：中文标识符引号修复（方言感知）
  ↓
② schema 限定：裸表名 → schema.table（ClickHouse/PG）
  ↓
③ guard：DDL/DML 拦截 + 表级权限 + blockedColumns + 系统库 + 自动 LIMIT
  ↓
④ scope rewrite（行级）：rowRules → WHERE 注入（源表子查询下推）
  ↓
⑤ scope rewrite（列级）：mask → 替换为 '******'
  ↓
⑥ default filter 注入：enforceDefaultFilters → 最内层查询块注入
  ↓
⑦ 执行 → 结果缓存 → 审计日志
```

**错误处理**：
- 复用 `sql-retry.ts` 的 `classifyError()`：FIXABLE（语法错、列名拼写）→ 返回修复建议 / UNFIXABLE（权限不足、表不存在）→ 直接拒绝
- FIXABLE 时 Agent 可以修正 SQL 重新调用，不需要特殊重试协议

**审计**：
- 写入 `audit_logs`：用户 ID、原始 SQL、改写后 SQL、影响行数、耗时
- 写入 `query_runs`：持久化结果供 `read_query_result` 读取

---

### T9 · `read_query_result`

**意图**：分页读取已执行查询的结果——避免大结果集反复执行。

**输入 Schema**：

```typescript
type ReadQueryResultInput = {
  /** 从 execute_sql 拿到的 runId */
  runId: string;
  /** 分页偏移，默认 0 */
  offset?: number;
  /** 每页行数，默认 100，最大 500 */
  limit?: number;
};
```

**输出 Schema**：

```typescript
type ReadQueryResultOutput = {
  runId: string;
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  totalRows: number;
  offset: number;
  hasMore: boolean;
};
```

**安全**：
- `runId` 必须属于当前用户的 `query_runs`（防止越权读别人的结果）
- 结果已经是 scope/mask 改写后的，不需要二次过滤

**内部逻辑**：
- 从 `query_runs` 读取缓存的结果（JSON 存储或临时表，取决于实现选择）
- 结果保留 TTL（如 1h），过期后返回 expired 错误提示 Agent 重新执行

---

## §4 安全体系

### 4.1 权限模型

```
SessionUser
  ├── 直接 grants (datasource_grants WHERE subject_type='user')
  ├── 角色继承 grants (user_roles → roles → datasource_grants WHERE subject_type='role')
  └── 合并后的 EffectiveScope
        ├── allowedDatasources: Set<datasourceId>
        ├── allowedTables: Map<datasourceId, Set<tableName>>
        ├── rowRules: RowRule[]       → 注入 WHERE
        └── columnRules: ColumnRule[] → deny(不可见) / mask(脱敏)
```

### 4.2 安全前置修复（实现前必须完成）

| 编号 | 问题 | 位置 | 修复方案 |
|------|------|------|---------|
| S1 | `rowRules` 注入在最外层 WHERE，对 CTE 内别名引用错误 | `scope.ts` L561-634 | 改为源表子查询下推，对齐 `enforceDefaultFilters` 的模式 |
| S2 | `quoteFor(dialect)` 对所有方言返回反引号 | `sql-fixup.ts` L18-20 | PG/SQLite 返回双引号 |
| S3 | `blockedColumns` 全局匹配列名，跨表误杀 | `guard.ts` L56-61 | 改为 `tableName.columnName` 二元组匹配 |
| S4 | `consumed` 数组同名列跨表抑制 | `lexicon.ts` matchLexicon | consumed 改为按 `targetId` 隔离，不互相消耗 |

### 4.3 审计

所有工具调用写入 `audit_logs`：

```typescript
type AuditEntry = {
  userId: string;
  toolName: string;
  input: Record<string, unknown>;  // 脱敏后
  output: { status: "ok" | "error"; summary: string };
  durationMs: number;
  timestamp: number;
};
```

`execute_sql` 和 `probe_column_values` 额外记录实际执行的 SQL。

---

## §5 MCP Server 端点

### 5.1 传输

```
POST /api/mcp
Content-Type: application/json
Authorization: Bearer <token>
```

实现标准 MCP JSON-RPC 协议（`tools/list`、`tools/call`），Bearer token 解析为 SessionUser。

### 5.2 工具注册

```typescript
// src/server/tools/registry.ts
import { z } from "zod";

type ToolDef<I, O> = {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  handler: (input: I, ctx: ToolContext) => Promise<O>;
};

type ToolContext = {
  user: SessionUser;
  effectiveScope: EffectiveScope;
  datasourceConnector: (dsId: string) => Promise<Driver>;
  auditLog: (entry: Partial<AuditEntry>) => void;
};
```

### 5.3 ABI 内部集成

ABI 自己的 `/ask` UI 不再调用旧的 `ask()` 管线，而是：

```
用户消息 → Agent SDK（通用 chat-with-tools 循环）
                ↓
          同一套 ToolDef[] 注册
                ↓
          工具调用 → handler → 返回
                ↓
          Agent 组装最终回答
                ↓
          前端渲染（通过 prompt 约定的 JSON 结构化输出：SQL + 图表建议 + 口径溯源）
```

Agent SDK 只负责：消息循环、tool_calls 解析分发、历史管理。
UI 渲染约定（如结果卡片格式）通过 system prompt 中的输出格式说明实现，不是工具。

---

## §6 目录结构

```
src/server/tools/
├── registry.ts           # 工具注册器 + ToolContext 类型
├── types.ts              # 所有工具的 Input/Output TypeScript 类型
├── schemas.ts            # Zod schema 定义（与 types.ts 对应）
├── list-datasources.ts   # T1
├── search-assets.ts      # T2
├── browse-catalog.ts     # T2b
├── access-scope.ts       # T2 / T2b 共用：可见对象 + 业务域推导（必须同一口径）
├── get-table-detail.ts   # T3
├── get-metric-def.ts     # T4
├── get-table-relations.ts# T5
├── check-join-path.ts    # T6
├── probe-column-values.ts# T7
├── execute-sql.ts        # T8
└── read-query-result.ts  # T9

src/server/mcp/
├── server.ts             # MCP JSON-RPC 服务器
├── auth.ts               # Bearer token → SessionUser 解析
└── transport.ts          # HTTP SSE / Streamable HTTP 传输适配

src/server/agent/
├── sdk.ts                # 通用 Agent SDK（chat-with-tools 循环）
└── system-prompt.ts      # ABI 内部 Agent 的系统提示词
```

---

## §7 Agent 调用典型流程

### 7.1 单表简单查询

```
用户：本月各门店的退货金额是多少？

Agent 思考 → 调 search_assets("退货金额 门店")
Agent 思考 → 确认命中 fact_returns 表
Agent 思考 → 调 get_table_detail(fact_returns)
Agent 思考 → 拿到列定义 + defaultFilter + dialectHints
Agent 思考 → 写 SQL + 调 execute_sql
Agent 思考 → 组装结果回答用户
```

工具调用 3 次，完全由 Agent 自主决策。

### 7.2 多表关联查询

```
用户：各品类上月的退货率

Agent 思考 → 调 search_assets("品类 退货率")
Agent 思考 → 命中 fact_returns + dim_product，可能还有 metric "退货率"
Agent 思考 → 调 get_metric_definition("退货率") 确认口径
Agent 思考 → 调 get_table_relations(fact_returns) 看邻居
Agent 思考 → 确认 fact_returns → dim_product 有 many_to_one 关联
Agent 思考 → 调 check_join_path(base=fact_returns, targets=[dim_product])
Agent 思考 → 拿到 JOIN 步骤，确认无 fanout
Agent 思考 → 写 SQL + 调 execute_sql
```

工具调用 5 次。如果第一次 SQL 报错（FIXABLE），Agent 会根据 error.hints 修正后重新 execute_sql，共 6 次。

### 7.3 值探测 + 条件查询

```
用户：华东地区 A 类客户的订单量

Agent 思考 → 调 search_assets("华东 地区 A类 客户 订单")
Agent 思考 → 命中 fact_orders + dim_customer
Agent 思考 → 不确定"A 类"对应什么值
Agent 思考 → 调 probe_column_values(dim_customer, "customer_level", filter="A")
Agent 思考 → 确认 customer_level = 'A'
Agent 思考 → 调 probe_column_values(dim_customer, "region", filter="华东")
Agent 思考 → 确认 region = '华东'
Agent 思考 → 写 SQL + execute
```

### 7.4 冷启动：不知道有什么可问

```
用户：你们系统里有哪些数据可以查？

Agent 思考 → 问题里没有业务概念，「数据」「表」这类词拿去 search_assets 只会撞空
Agent 思考 → 调 browse_catalog({})                     # 什么条件都不给
Agent 思考 → 拿到 domains 数据地图：销售交易 42、能源能耗 31、(未分类) 155 …
Agent 思考 → 调 browse_catalog({ domain: "销售交易", certifiedOnly: true })
Agent 思考 → 按「已认证优先」列出核心表，向用户说明
Agent 思考 → 用户追问某张表 → 继续走 7.1（get_table_detail → execute_sql）
```

工具调用 2 次。**对比**：若只有 `search_assets`，模型只能反复换词去撞，且无法表达「销售域」「已认证」这类**结构化条件**。

---

## §8 评测框架

工具质量是本架构的**核心竞争力**。三级评测体系：

### L1 · 单元评测（每个工具独立）

- **search_assets**：给定 query，检查 recall@K 和 precision@K
  - 测试集：`{ query: "退货金额", expectedTables: ["fact_returns"], expectedColumns: ["return_amount"] }`
  - 核心指标：期望表出现在 TopK 中的比例（recall）
- **get_table_detail**：给定 objectId，验证 columns 完整性、defaultFilter 正确性、deny 列不泄露
- **check_join_path**：给定表组合，验证 JOIN 步骤正确性、fanout 检测准确性
- **execute_sql**：给定 SQL，验证 guard 拦截正确性、scope 注入正确性、改写后 SQL 语法合法

### L2 · 充分性评测（工具输出是否足够让 Agent 写对 SQL）

- 给定一个 NL2SQL 问题 + search_assets 的输出
- 检查：Agent 凭这些工具输出是否能**无歧义**地确定唯一正确的 SQL
- 不涉及 Agent 本身，纯粹评估工具输出的信息密度

### L3 · 端到端评测（Agent + 工具组合）

- 给定 NL 问题，Agent 自由调用工具，最终对比 SQL 执行结果与标准答案
- 记录：工具调用次数、总 token 消耗、准确率
- 对比基线：旧 `ask.ts` 管线在同一测试集上的表现

### 评测脚本位置

```
scripts/
├── test-tool-search.ts        # T2 search_assets recall/precision
├── test-tool-detail.ts        # T3 get_table_detail 完整性
├── test-tool-join-path.ts     # T6 check_join_path 正确性
├── test-tool-execute.ts       # T8 execute_sql 安全性
├── test-tool-sufficiency.ts   # L2 充分性评测
└── test-tool-e2e.ts           # L3 端到端评测
```

---

## §9 实现优先级

### Phase 0 · 安全前置修复

1. `scope.ts`：rowRules 改为源表子查询下推
2. `sql-fixup.ts`：方言引号修复
3. `guard.ts`：blockedColumns 改为二元组匹配
4. `lexicon.ts`：consumed 数组隔离修复

### Phase 1 · 基础骨架

5. `src/server/tools/registry.ts`：工具注册器 + ToolContext
6. `src/server/tools/types.ts` + `schemas.ts`：类型 + Zod schema
7. T1 `list_datasources`（最简单，用来验证骨架）

### Phase 2 · 资产查询工具

8. T2 `search_assets`（扩展 lexicon + retrieve）
9. T3 `get_table_detail`
10. T4 `get_metric_definition`
11. T5 `get_table_relations`

### Phase 3 · 路径与执行工具

12. T6 `check_join_path`（包装 wide-plan 引擎）
13. T7 `probe_column_values`
14. T8 `execute_sql`（组合 fixup → qualify → guard → scope → execute → audit）
15. T9 `read_query_result`

### Phase 4 · MCP Server + Agent SDK

16. MCP JSON-RPC 服务器（`/api/mcp`）
17. LLM client 扩展（tool_calls + streaming）
18. 通用 Agent SDK（chat-with-tools 循环）
19. ABI 内部 `/ask` 重构为 Agent SDK 调用

### Phase 5 · 评测

20. L1 单元评测
21. L2 充分性评测
22. L3 端到端评测 + 对比旧管线

---

## §10 已知遗留问题

> **2026-12-01 更新**：旧管线（`src/server/semantic/ask.ts` 及其配套模块）已整体删除，
> 下表 L1–L4 涉及的 `retrieve.ts` / `prompt.ts` / `wide-plan/{index,sql}.ts` 均已不存在。
> 仍在用的原语已迁到 `src/server/{sql,graph,search}/`（搬迁时只改 import，未改逻辑）。

| 编号 | 问题 | 现状 | 结论 |
|------|------|------|------|
| L1 | `retrieve.ts` 中 metrics/glossary 被查出但未包含在 `RetrievedContext` 输出中 | 文件已删除；召回职责由 `tools/search-assets.ts` 承担，它自己构建词表并同时检索表/列/指标/术语 | **已消解**（由 T2 取代，不是修复） |
| L2 | `ask.ts` L747 `buildSchemaIndex` 只收到 TopN 表而非全部可见表 | 文件已删除；`execute_sql` 用的是全部可见表 | **已消解** |
| L3 | `graph.ts` 同物理表多 ref（非自关联）第二个被扔进 unreachable | `assemble()` 本体已支持多 ref（仅在有自关联边时）；但 `check_join_path` 自己构造的 `table_2` ref 没有任何边，仍会 unreachable | **仍存在**，见 `mcp-branch-roadmap.md` §4.6：应在 T6 显式拒绝重复表，而不是返回 unreachable |
| L4 | `wide-plan/sql.ts` L285 defaultFilter 和 IR where 互斥短路 | 文件已删除；新架构不生成宽表 SQL | **已消解** |
| L5 | 前端结构化卡片渲染需要与 Agent 输出格式对齐 | `agent/system-prompt.ts` 的 `structuredOutput` 约定 + `task-runner.ts` 的 `parseAnswer()` 已实现 | **已完成** |
| L6 | `check_join_path` 的 `autoExpandedColumns` 恒为空 | T6 构造 refs 时把 `columns` 写死为 `[]`，`planLookups` 的 `usedCols` 永远为空，展开永不触发 | **新增待修**，见 roadmap §4.6 |

---

## §11 开放问题

> 以下问题在实现过程中按需决策，不阻塞 Phase 0-1。

1. **`validate_sql` 工具是否需要？** — 外部 Agent 可能希望在 execute 之前 dry-run 检查 SQL 合法性。如需要，可从 `execute_sql` 的 guard 链路中抽取为独立工具
2. **`execute_sql` 的 maxRows 硬上限** — 当前设定 5000。是否需要管理员可配？
3. **结果缓存 TTL** — `read_query_result` 依赖缓存，TTL 设多长？默认 1h 是否合理？
4. **MCP 传输选择** — HTTP + SSE（MCP 标准 streamable HTTP）还是 stdio（命令行集成）？可能两者都要支持
5. **多轮上下文** — Agent SDK 的消息历史存在哪里？复用现有 `conversations` + `messages` 表，还是新建？

---

## §12 实现记录

> 本节记录实现与设计不一致的地方、以及实现中发现的**新问题**。设计与代码冲突时以本节为准。

### 12.1 已完成范围

| 阶段 | 内容 | 验证方式 |
|------|------|---------|
| Phase 0 | 安全前置修复 S1–S4 + 新发现 S5 | `scripts/test.ts` / `scripts/test-default-filter.ts` |
| Phase 1 | `tools/registry.ts`、`context.ts`、T1 | `scripts/test-tools.ts` |
| Phase 2 | T2–T5 | 同上 + 真实 ClickHouse 冒烟 |
| Phase 3 | T6–T9 | 同上 |
| Phase 4 | MCP Server `/api/mcp` + stdio、Pi SDK Agent、`/api/agent` | HTTP/stdio 实测 + L3 |
| Phase 5 | L1 工具评测、L3 端到端 | `npm test` / `npm run test:agent` |
| Phase 6 | **T2b `browse_catalog`**（浏览模态）+ `access-scope.ts`（T2/T2b 共用可见范围） | `scripts/test-tools.ts`（真实库 + 临时库夹具 `scripts/fixtures/browse-catalog-tempdb.ts`） |

### 12.2 安全前置修复（§4.2）

| 编号 | 问题 | 实际修复 |
|------|------|---------|
| S1 | rowRules 注入在最外层 WHERE | `applyRowRules` 改为**按表引用下推**：命中的表改写成 `(SELECT * FROM t WHERE …) t`，并把查询块原有 WHERE 一并并入子查询后摘除。顺带修掉三个隐藏缺陷：子查询里的表完全没被过滤、同别名错绑到外层、聚合先算后滤 |
| S2 | `quoteFor` 对所有方言返回反引号 | PG / SQLite / ClickHouse 返回双引号，仅 MySQL 用反引号 |
| S3 | `blockedColumns` 全局匹配列名 | 改为 `表.列` 二元组（`guard.ts` 识别别名与表名两种限定符；裸列名仅在单表查询时生效） |
| S4 | `consumed` 数组同名列跨表抑制 | 改为**按 targetId 隔离**的消费表：同表内仍按位置去重，跨表互不消耗 |
| **S5（新发现）** | `guardSql` 的 `allowed.size > 0` 条件使「没有任何授权」时不校验表权限 —— **未获授权的账号反而能查任意表** | 无论白名单是否为空都校验；空名单时拒绝一切涉及物理表的查询（纯常量查询仍放行）。已加回归测试 |

### 12.3 与设计的偏差

1. **`tests/customTools` 的位置**：Pi SDK 不通过 `createAgentSession` 的选项注册自定义工具，而是走**扩展 API**（`pi.registerTool()`）。因此 `agent/pi-tools.ts` 把 `ToolDef` 适配成扩展工具，`agent/sdk.ts` 通过 `DefaultResourceLoader.extensionFactories` 挂载。
2. **Agent 的工具白名单**：`createAgentSession({ tools: [] })` 会**连自定义工具一起关掉**（`tools` 是启用白名单），导致模型看不到工具、把调用写成伪文本。实现改用 `excludeTools` 排除内置编码工具（read/bash/edit/write/grep/find/ls/powershell），自定义工具保持启用。
3. **模型注入方式**：Pi 会按本机 `models.json` 挑默认模型，拿不到平台配置里的 key。实现对 `ModelRuntime` 直接 `registerProvider("abi", …)` 注册平台模型，并在建会话时显式传 `model`。
4. **结果缓存**：`read_query_result` 用**进程内缓存**（TTL 1h、最多 30 个结果集、单集上限 5 万行），不落库。多实例部署时需要换成共享存储——`result-cache.ts` 顶部已注明。
5. **`search_assets` 分数**：`score` 按本次结果最高分**归一化到 0~1**，另给 `rawScore` 供 Agent 判断强弱差异（设计的 0~1 语义保留）。
6. **`browse_catalog` 的业务域口径**：`objects.domain` 已关闭写入口（业务域改为由列标签推导），
   所以浏览/搜索的业务域都按 `tableDomains()` 推导，与目录页 `/api/catalog` 一致。
   这带来一个现实后果：**没给字段打标签的库，所有表都会落在 `(未分类)`**——
   `hint` 会明确提示这一点，让模型知道不是「没数据」，而是「没治理」，而不是让它在空结果里反复试。
7. **`access-scope.ts`**：T2 与 T2b 的可见范围必须同一口径，抽成共享函数；
   `search_assets` 原有的可见性过滤随之改为调用它（行为不变，`test-tools.ts` 的 self-recall 用例覆盖）。

### 12.4 §11 开放问题的决策

| 问题 | 决策 |
|------|------|
| `validate_sql` 是否需要 | 暂不提供。`execute_sql` 的 guard 拦截已经是确定性拒绝（返回 `isError` + 建议），提前 dry-run 只是把同样的判断提前一次 |
| maxRows 上限是否可配 | 固定 5000。需要时再抽到 `app_settings`，当前不值得引入配置面 |
| 结果缓存 TTL | 1 小时（`RESULT_TTL_MS`），过期返回可操作提示 |
| MCP 传输 | **两者都支持**：`POST /api/mcp`（Streamable HTTP，无服务端推送）+ `scripts/mcp-stdio.ts`（stdio），共用 `handleRpc` |
| Agent SDK 消息历史 | 暂用 Pi 进程内 `SessionManager.inMemory()`；ABI 自己的多轮历史仍在 `conversations` / `messages`。Pi 的持久化 session 文件未启用（避免与平台库形成两套历史） |

### 12.5 ABI 内置问数 UI：会话式问数

旧的 `/ask` 聊天式页面（`AskResult` 结果卡片）**已整体删除**，重建为会话式界面。

**数据模型：会话是最外层，轮次挂在其下。**

```
conversations (会话)  ──1:N──▶  turns (轮次)
  id / title / datasource_id      id / conversation_id / seq
  updated_at（列表排序）           question / steps / phases / outcome / status
```

- 一次会话里可以连续追问任意多轮；左栏是**扁平会话列表**，按「今天 / 昨天 / 过去 7 天 / 更早」分组，不分项目。
- 每一轮记下问题、执行步骤快照、结构化成果与终态，会话据此可完整回放。
- 早期的「任务台」把一次执行当最外层，导致每次提问都孤立成一条记录、追问接不上上下文——
  这次改回「会话 → 轮次」正是为此。

**界面：三栏伴随式**

```
┌ 会话列表 ┐┌──────── 对话流 ────────┐┌ 结果面板 ┐
│ 今天     ││ 提问（右对齐）          ││ 数据表   │
│  · 会话1 ││ ▸ 4 个步骤 · 6.6s · 2 张表││ 图表     │
│ 昨天     ││ 结论 + 提醒 [查看结果]   ││ SQL/依据 │
└──────────┘└────────────────────────┘└──────────┘
```

| 设计决策 | 原因 |
|---------|------|
| 执行过程**折叠成一行摘要**（步骤数 · 耗时 · 候选表数 · 用表数），默认收起 | 对话的阅读节奏是「问题 → 答案」；把时间线全摊开会把答案挤出视野 |
| 结果放**右侧伴随面板**，点某轮的「查看结果」切换 | 数据表 / SQL / 依据比正文宽，但不该打断对话流 |
| 右栏**不含文字结论** | 结论已在对话流里，重复一遍让人分不清主次 |
| 右栏只在**本轮结束后**出现 | 执行中成果分批到达，中途打开只看到半截依据，用户会以为结论丢了 |
| 轮次状态未知时不渲染右栏 | 空面板占 400px 却写着「还没有结果」，既浪费空间又像出错 |

**多轮上下文**：Agent 侧每次运行都是新会话，追问靠 `loadConversationHistory` 把
「问题 + 结论 + 执行过的 SQL + 用到的表」重新喂回去；运行中的轮次不进历史（半截结论不当上下文）。

**旧数据兼容**：没有 `turns` 的会话（内容在旧 `messages` 表）在读取时**重建**成轮次，
列表的轮次数与摘要也回落到 `messages`——历史会话不会因为换了模型而消失。

**踩到的坑（都已加注释）**：
1. drizzle 在子查询里把 `${conversations.id}` 渲染成**裸列名** `"id"`，于是 `t.conversation_id = "id"`
   被解析成 `turns.id`，计数恒 0。必须写全限定名 `conversations.id`。
2. `UNION ALL` 合计轮次数在 drizzle 的类型映射下被当成单值返回，旧会话恒 0；改用 `CASE WHEN`。
3. SSE 的 `done` 先于服务端 `finishTurn` 落库到达，立刻刷新列表会读到「0 轮」的快照，需延后刷新。

#### 执行过程的实时反馈

旧版执行期间只显示「执行中」三个字，用户无法判断 Agent 在推进还是卡死。现在：

- **秒表**：本地走表（不依赖服务端再发事件），显示本轮已运行多久
- **当前动作**：正在跑的工具名 + 参数摘要（「正在执行 search_assets · 检索「退货率」」）；
  没有工具在跑时显示「模型思考中（第 N 次调用）」
- **进度**：已完成步数 + 轨迹条数
- **最近轨迹**：滚动展示最近 3 条已完成的调用与耗时

展示的都是**已发生的事实**，不做「预计剩余时间」这类猜测（设计系统 §7 反模式）。

为此 `step` / `phase` 事件补了 `elapsedMs`（相对任务开始），前端不必自己猜时间基准。

#### 轨迹面板（参考 DSH 轨迹页）

**放在中间区域**，与对话用标签页切换（不在右栏）：

```
┌ 对话 │ 轨迹 12 ┐            ← 主区顶部标签
├ 概览：模型 4 · 工具 4 · 耗时 6.1s
├ 列表（模型调用、工具调用、助手消息逐条，可按类型过滤） │ 详情（参数 / 结果 / 计时）
```

| 设计决策 | 原因 |
|---------|------|
| 主区标签页，**不放右栏** | 轨迹是列表 + 详情的双栏结构，440px 的右栏放不下；放中间才有横向空间 |
| **不用泳道时间轴** | 泳道信息密度低（每条只显示成一个小色块），而且已有耗时与调用顺序，泳道带来的额外信息有限 |
| 轨迹**全量**，不折叠辅助工具 | 步骤是给用户看的主线（会折叠），轨迹是给排查用的记录（一次不落） |
| 整条快照下发而不是增量 | 一轮几十条，重发全量最可靠，前端不必维护合并逻辑 |
| 默认选中最后一条 | 打开轨迹通常是想看「刚才发生了什么」 |
| 助手输出的外层包装被**平铺** | output 形如 `{text: "{\"summary\": ...}", toolCalls: [...]}`，直接展示是满屏转义；解开后把 text 的字段与 toolCalls 铺到同一层 |

#### 工具返回格式：紧凑 JSON

工具结果发给模型时用 `JSON.stringify(data)`（**不缩进**）。

此前用 `null, 2`，缩进在结构化数据上纯属浪费：
- 一个 6.2KB 的 `search_assets` 结果被撑到 10.7KB（+72%），这些空白是模型**真实付费**的 token
- 对理解没有帮助——实测两种格式的模型回答**完全一致**

| 格式 | prompt tokens | 答案正确 |
|------|--------------|---------|
| 缩进（`null, 2`） | 3213 | ✓ |
| 紧凑 | **2141（-33%）** | ✓ |

只影响发给模型的文本；`details.data`、轨迹落库、UI 展示都基于原始对象。
`scripts/test-task-stream.ts` 有回归用例，防止被改回缩进。

#### 轨迹详情的「截断」是显示限制，不是数据丢失

轨迹详情单块超过 8000 字符时只显示前 8000：

- 文案明确写成「界面仅显示前 8,000 字符（共 28,818）」，与结果集的「已截断」（LIMIT 截断）区分开
- 提供 **「复制完整内容」** 按钮，取全文（实测复制到 28,818 字符、28 张表全在）
- 工具发给模型的文本、落库的轨迹都是完整的——**模型从未被截断**

**SDK 侧新增的事件**（原先模型调用完全不可见）：
- `llm_start` / `llm_end`：以 `message_start(assistant)` 与 `message_end(assistant)` 为准，
  给出每次模型调用的真实耗时、token 用量、这一轮发起哪些工具
- `assistant_message`：助手消息的完整文本与工具调用列表
- `tool_start` / `tool_end` 补上 `args` 与 `toolCallId`，让轨迹能把入参与返回配对展示

轨迹随轮次落库（`turns.trace`），回放会话时同样可见。

#### 外部接入：个人访问令牌（PAT）

MCP 端点此前只能接受会话 Cookie，而 Cookie 只能在浏览器里，外部 Agent（Claude Code / Codex / Cursor）
实际上无法配置。现在补了 PAT。

**表结构 `personal_tokens`**

| 字段 | 说明 |
|------|------|
| `token_hash` | sha256，**明文永不落库**；用 sha256 而非 scrypt：PAT 是 240 bit 随机串，无字典空间，而鉴权每请求都走 |
| `last4` | 末 4 位，仅用于列表与审计分辨是哪个令牌 |
| `expires_at` | 默认 90 天，`null` 表示永久 |
| `revoked_at` | 吊销保留记录，不回删（保留审计线索） |

**鉴权链路**：`/api/mcp` 同时接受 `abi_pat_…`（PAT）与会话 token，最终都落到 `loadUserById`，
保证「同一身份无论用哪种凭证，权限完全一致」。

**关键设计决策**：PAT **严格继承用户权限**，不做额外收窄。
要更小范围就建一个权限更小的账号 —— 避免「两套权限取交集」的复杂度与「token 权限 > 用户权限」的越权面。

**失败原因要可区分**：`invalid` / `expired` / `revoked` / `user_inactive` 返回不同的提示，
用户才知道该续期还是该重新生成，而不是笼统的「无效」。

**审计**：`mcp.*` 审计里带 `credential: { kind, patName, patLast4 }`，能定位到具体令牌；
`token.create` / `token.revoke` 单独记录（只记名称与末 4 位，绝不记明文）。

**UI**：`/settings/tokens`（用户自助，不需要管理员权限）。生成后明文**只显示这一次**，
并直接给出两种开箱即用的配置片段（远程 HTTP / 本地 stdio），令牌已填好、可一键复制。

**接入方式**（给使用者的最小信息 = 服务地址 + 令牌）：

```json
{ "mcpServers": { "abi": {
  "type": "http",
  "url": "https://your-abi-host/api/mcp",
  "headers": { "Authorization": "Bearer abi_pat_..." }
} } }
```

**随之下线**：`(console)/ask/*`、`(console)/tasks/*`、`/api/ask`、`/api/tasks`、
`agent/chat-result.ts`（`AskResult` 映射层）、`agent/tasks.ts`、
`scripts/test-chat-result.ts`、`scripts/test-timeline.ts`。
`trace-types.ts` 从客户端目录搬到 `server/semantic/`（它本就是服务端契约）。

> **2026-12-01 更正**：这里原先写的「任务台走 `/api/tasks`」不准确——仓库里从来没有 `/api/tasks` 路由，
> 任务台的入口是 `POST /api/conversations/turn`（SSE）→ `runTask`。上表「随之下线」的清单在清理时已全部删除。

### 12.6 已知未完成

> **2026-12-01 更新**：旧管线已删除（`semantic/ask.ts` 2382 行及其 8 个配套模块，共约 6,150 行），
> 连带删除 `/api/agent`、`/api/history`、`/api/lookup/metrics` 三个零调用路由与 5 个旧测试脚本。
> 清理明细见 `mcp-branch-roadmap.md` §3。

- **L2 充分性评测仍未做**：`scripts/test-tools.ts` 覆盖 L1 与安全管线；
  `scripts/test-task-stream.ts` 覆盖任务事件折叠与成果合成；L2（工具输出能否让 Agent 无歧义地写出 SQL）
  需要人工标注的标准答案集，待补。这是当前最大的质量缺口。
- **`check_join_path` 的 lookup 展开实际不生效**：不是「只给提示」，而是 `autoExpandedColumns` 恒为空
  （refs 的 `columns: []` 使 `planLookups` 的 `usedCols` 为空）。见 §10 L6 与 roadmap §4.6。
- **MCP 协议层无任何测试**：`handleRpc` 的版本协商、通知、错误码、`isError` 分支全部零覆盖。
- **会话列表只显示当前用户的会话**，没有管理员视角的跨用户视图。
