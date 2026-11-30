# Agent + MCP Tools 架构设计

> **分支**：`refactor/agent-mcp`
> **状态**：设计阶段，尚未实现
> **日期**：2024-11-30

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

**9 个工具** = 9 个独立函数，每个对应一个**决策意图**或**安全边界**。

---

## §2 工具总览

| # | 名称 | 决策意图 | 写操作 | 安全边界 |
|---|------|---------|--------|---------|
| T1 | `list_datasources` | "我能问哪些数据源？" | 无 | grant 过滤 |
| T2 | `search_assets` | "这个业务概念在哪里？" | 无 | grant 过滤 |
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

| 编号 | 问题 | 影响 | 建议 |
|------|------|------|------|
| L1 | `retrieve.ts` 中 metrics/glossary 被查出但未包含在 `RetrievedContext` 输出中 | search_assets 的 metrics/glossary 召回为空 | Phase 2 修复 |
| L2 | `ask.ts` L747 `buildSchemaIndex` 只收到 TopN 表而非全部可见表 | 新架构不再需要 schemaIndex，可忽略 | — |
| L3 | `graph.ts` 同物理表多 ref（非自关联）第二个被扔进 unreachable | check_join_path 需要修复多 ref 路由 | Phase 3 修复 |
| L4 | `wide-plan/sql.ts` L285 defaultFilter 和 IR where 互斥短路 | 新架构不再生成 wide SQL，不影响；但 check_join_path 若复用需注意 | — |
| L5 | 前端结构化卡片渲染（SQL 卡片、图表建议卡片）需要与 Agent 输出格式对齐 | Phase 4 时设计 system prompt 的输出格式约定 | Phase 4 |

---

## §11 开放问题

> 以下问题在实现过程中按需决策，不阻塞 Phase 0-1。

1. **`validate_sql` 工具是否需要？** — 外部 Agent 可能希望在 execute 之前 dry-run 检查 SQL 合法性。如需要，可从 `execute_sql` 的 guard 链路中抽取为独立工具
2. **`execute_sql` 的 maxRows 硬上限** — 当前设定 5000。是否需要管理员可配？
3. **结果缓存 TTL** — `read_query_result` 依赖缓存，TTL 设多长？默认 1h 是否合理？
4. **MCP 传输选择** — HTTP + SSE（MCP 标准 streamable HTTP）还是 stdio（命令行集成）？可能两者都要支持
5. **多轮上下文** — Agent SDK 的消息历史存在哪里？复用现有 `conversations` + `messages` 表，还是新建？
