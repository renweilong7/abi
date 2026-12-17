# 总览 → 个人看板：AI 建图设计（草案）

> 状态：方案稿，待确认
> 范围：总览页改造、图表定义、筛选、Agent 建图。不含团队共享 / 订阅 / 告警。
> 相关实现：`src/server/tools/execute-sql.ts`（唯一 SQL 网关）、`src/server/agent/run-stream.ts`（模式与工具集）、`src/app/(console)/page.tsx`（现总览）。
>
> 已定（2026-12-17）：口径更新采用「锁定建图时的口径版本」，不自动跟随；口径变了只标 stale，用户确认后再重建（§2.5）。

---

## 0. 一句话结论

**图表不是一张图，而是一份可重复执行的契约。**

用户和 Agent 只负责产出「图表定义」：一条带受控筛选占位的 SQL、筛选器声明、图表编码，
外加建图当时所依据的业务口径版本（§2.5）。
每次打开看板，平台拿这份定义 + 当前筛选值 + **当前查看者的权限** 重新执行，
再由前端用 Recharts 渲染。Agent 只写定义，不拥有执行特权；不保存截图，也不保存结果。

这样日期/条件筛选、数据新鲜度、行级权限、列级脱敏、默认筛选这五件事才能同时成立。

---

## 1. 需求拆解与边界

| 需求 | 设计落点 |
| --- | --- |
| 总览可自定义展示 | 总览 = 图表卡网格；卡片可固定/取消固定、改尺寸、排序 |
| 支持条件筛选 | 每张图表声明自己的筛选器；值在**聚合前**注入 SQL |
| 支持日期筛选 | 日期是一等筛选器：绑定明确的时间字段，相对预设 + 时区解析 |
| 用户描述，Agent 直接建出来 | 专用 Agent 模式 + 建图工具；工具内先执行校验再保存 |
| 图表固定到总览 | 图表定义（库）与「固定关系」分离，取消固定不删图 |
| 数据可信、不越权 | 每次加载都走现有问数 SQL 管线，按**查看者**权限重算 |

**本期不做**

- 不把代码沙箱产出的 HTML/PNG 报告当图表卡（见 §9）。沙箱报告继续是独立产物。
- 不做自由 BI（透视表、自定义公式、任意 JOIN 面板）。Agent 建的图是固定形状。
- 不做跨数据源单图（现有查询引擎一次只打一个源）。
- 不做共享看板、定时快照、订阅与告警（模型可预留，UI 不做）。

---

## 2. 核心抽象：ChartDefinition

```ts
type ChartDefinition = {
  id: string;
  title: string;
  description?: string;

  /** 单数据源；不允许 workspace / abi:// 中间结果 */
  datasourceId: string;

  query: {
    /** 带筛选占位的 SQL 模板（见 §2.2） */
    sqlTemplate: string;
    filters: FilterDef[];
    /** 可选：时间桶表达式按粒度切换（P2） */
    buckets?: { day: string; week: string; month: string };
  };

  chart: ChartSpec;

  /** 保存时的默认筛选值；相对日期存 token，不存绝对时间 */
  defaultFilters: Record<string, FilterValue>;

  /** 谁把它建出来的、依据什么假设 */
  meta: {
    createdBy: string;
    source: "agent" | "chat" | "manual";
    prompt?: string;
    conversationId?: string;
    /** 建图时用到的业务口径，连同当时的版本与内容指纹一起锁定（§2.5）；可为空数组 */
    definitionRefs: DefinitionRef[];
    assumptions?: string[];       // 例如「金额取已支付订单的实付金额」
  };
};
```

图表定义有版本：语义（SQL / 筛选器 / 图表编码 / 默认值）变化就产生新版本，布局变化不产生版本。
版本用于撤销、审计，以及 Agent 修改前的对照。

`filter` 和 `chart` 都由结构化 schema 校验，**不存自由字符串 HTML**。

### 2.1 FilterDef

```ts
type FilterDef = {
  key: string;                 // SQL 里 {{f:key}}，看板内唯一
  label: string;               // 「大区」「支付日期」
  kind: "date_range" | "enum" | "number" | "text";
  /** 被筛选的表达式，必须由 Agent 写全限定（如 o.paid_at、SUM(o.amount)） */
  expression: string;
  operator?: "eq" | "in" | "contains" | "between"; // enum 可用 eq/in；数值/文本 P1
  required?: boolean;
  defaultValue: FilterValue;   // 空数组/空串表示「全部」，仅条件筛选允许
  /** 枚举值的来源：静态列表或一条受治理的 distinct 查询 */
  options?: { values: { value: string; label?: string }[] }
           | { sql: string; valueColumn: string; labelColumn?: string };
  /** 日期筛选 */
  timeZone?: string;           // 缺省跟随浏览器 IANA 时区
};
```

几条硬规则：

1. **每个筛选器在 SQL 模板里必须恰好出现一次**，并且 SQL 里所有占位都必须在 `filters` 中有声明。
   多写、少写、写了不用都拒绝保存——否则用户看到筛选器却不生效。
2. 筛选器不是「变量替换」，而是**谓词片段**：`{{f:key}}` 由服务端展开成完整条件。取值永远不会拼进 SQL。
3. 筛选表达式在聚合前生效（写在 `WHERE` / `HAVING` 由 Agent 决定）。**不在结果集上过滤**——
   均值、去重计数、分位数在聚合后过滤都是错的。
4. 日期筛选绑定的是**明确的事件时间字段**（下单/支付/创建），不是 ETL 分区列，也不是图上的时间桶。
   用户改时间范围时，必须过滤事实行，而不是过滤已经按天聚合的结果。

### 2.2 SQL 模板与筛选占位

示例（趋势图，按天）：

```sql
SELECT {{b:time}} AS day,
       o.region,
       SUM(o.paid_amount) AS gmv
FROM "order" o
WHERE {{f:date}}
  AND {{f:region}}
GROUP BY 1, 2
ORDER BY 1
```

对应筛选器：

```ts
filters: [
  { key: "date", kind: "date_range", label: "支付日期",
    expression: "o.paid_at", required: true, defaultValue: { preset: "last_30d" } },
  { key: "region", kind: "enum", label: "大区", expression: "o.region",
    operator: "in", defaultValue: [], options: { sql: "..." } },
]
```

服务端展开：

```sql
-- {{f:date}}，用户选 2026-11-18 ～ 2026-12-17（Asia/Shanghai），半开区间
o.paid_at >= '2026-11-18 00:00:00' AND o.paid_at < '2026-12-18 00:00:00'

-- {{f:region}}，值为空 = 不筛
(1 = 1)
-- 或
o.region IN ('华东', '华南')
```

关键字面量按字段类型和方言转义（复用现有 `literalSql` 一类实现）；日期/数字只接受合法类型值；
枚举值只接受声明选项（或 options 查询的结果）。**请求体里不存在任何 SQL 片段。**

`{{b:time}}` 是 P2 的粒度切换：`buckets.day/week/month` 是 Agent 保存的三段**白名单表达式**，
用户只能在其中选，服务端不接收任意表达式。MVP 先用固定的 `{{b:time}}` 表达式（如 `DATE_TRUNC('day', o.paid_at)`），
选择较长日期范围时若点数超限，明确提示并建议换粒度，不静默抽样。

### 2.3 ChartSpec

```ts
type ChartSpec = {
  type: "line" | "bar" | "area" | "kpi" | "table";
  x?: { field: string; label: string; kind: "time" | "category" };
  series: { field: string; label: string; format?: "number" | "currency" | "percent" }[];
  stacked?: boolean;
  sort?: { field: string; direction: "asc" | "desc" };
  /** 表格类型使用 */
  columns?: { field: string; label: string }[];
  maxPoints?: number;
};
```

- 字段名来自结果集列名；保存前校验编码字段都存在于实际返回列，类型匹配（时间轴必须是时间/日期列）。
- 饼图本期不做（类别数一多就不可读）；KPI 要求结果能收敛为单值，否则拒绝。
- 图表类型和编码都可查看；允许用户在兼容类型间切换（如 line ↔ area ↔ bar），不改变 SQL。
- 渲染层统一用 Recharts；数值格式在服务端以声明式配置给出，不在前端写计算逻辑。

### 2.4 生命周期与状态

- `draft`：Agent 正在校验/用户还没确认（只在构建器里可见）。
- `active`：校验通过，可固定。
- `invalid`：上次执行失败/被权限拦截/表或字段已变化。卡上给出原因和「让 AI 修复」，**不自动删除**。
- `stale`：查询仍能执行，但建图时引用的业务口径已变化/停用（§2.5）。数据继续按旧语义计算并展示，同时给出明确提示。
  `stale` 与 `invalid` 独立；查询本身失败时是 `invalid`。
- 0 行 ≠ 错误：显示「当前条件下无数据」，并提示放宽时间范围。
- 超过点数上限 ≠ 可以截断画：可能造成误导。**不画截断数据**，返回明确错误（见 §4.3）。

### 2.5 口径版本锁定（已定）

业务口径是自然语言定义，平台不解析、不执行。因此图表在创建时把 Agent 实际用到的口径按**当时的内容**锁定：

```ts
type DefinitionRef = {
  definitionId: string;
  key: string;
  name: string;
  /** 建图当时的规则版本（人工维护的文本，可能是空串） */
  version: string;
  /** 语义内容指纹：定义文本 + version + effectiveFrom + 输入绑定 */
  semanticHash: string;
  statusAtBuild: "draft" | "certified" | "deprecated";
  enabledAtBuild: boolean;
  /** 快照，用于口径变化时展示 old / new 差异 */
  snapshot: {
    definition: string;
    effectiveFrom: number;
    inputs: { alias: string; fieldId: string }[];
  };
};
```

- 指纹只包含影响语义的字段：定义文本、规则版本、生效时间、输入绑定。
  名称、别名、标签/关键词、owner 等展示或召回字段变化不算口径变更。
- **输入绑定必须进指纹**：绑定换了字段，即使定义文本没改，语义也变了。
  名称变了不算；`status` / `enabled` 作为可用性单独检查（认证→废弃、停用都要提示）。
- **口径变化不自动改图**。存下的 SQL 继续按旧语义执行 —— 注意这是每次按旧逻辑重新查当前数据，
  不是冻结旧结果。卡片上明确提示：「当前按 2026-Q3 口径计算；最新口径为 2026-Q4（已变更）」。
- 加载时把当前口径重新算出的指纹/状态与快照比对，给每张图返回：
  `ok | changed | binding_changed | disabled | deprecated | deleted`。
  数据照常显示，只做标注；涉及多个口径时全部列出，卡片摘要取最严重的一级。
- 用户点「更新图表」→ chart 模式拿到旧定义 + 当前口径及差异，生成新版本、真实执行校验、
  展示预览/差异；**用户确认后才切换**。旧版本保留，可回滚。
- 图表可以显式不引用任何业务口径（探索性图）；此时 UI 要显示「未引用业务口径」，
  不能假装有治理背书。
- 口径引用由 Agent 在 `create_chart` / `update_chart` 里显式声明，服务端校验 id 存在并保存快照。
  **局限**：Agent 漏报就检测不到变更；这是「SQL 模板 + 声明式引用」的固有代价，
  彻底解决需要把口径做成可执行语义层。
- 构建期校验、口径比对、`stale` 计算都不改 SQL、不写回业务口径，也不触发自动重建。

---

## 3. 固定（pin）与看板

「图表库」和「总览」分开：

- **ChartDefinition**：用户拥有的图，有 title、SQL、筛选器等。
- **DashboardItem**：某张图在某个看板上的摆放：位置、尺寸、固定时间。

因此：

- 固定 = 为某张图创建/恢复一条 DashboardItem。
- 取消固定 = 删除 DashboardItem，**不删图**；之后还能从「我的图表」里再固定。
- 总览默认只有一块个人看板；数据模型支持未来多块看板。
- 看板排序/尺寸以 DashboardItem 持久化；不用图表定义里的字段表达布局。

现有总览里的平台统计（数据源数、已认证口径、最近问数等）**不作为业务 SQL 图表**：
它们来自平台元数据库，没有受治理的业务源。保留为**内置卡片**（固定组件）放进默认模板即可，
AI 不生成也不修改它们，用户可隐藏。这样不会为了改造总览而丢掉上线引导和平台状态。

---

## 4. Agent 建图

### 4.1 入口与流程

入口：

1. 总览的空状态 / 顶部「描述你想要的图表」。
2. 某张已经有图的卡上「用 AI 修改」。
3. 问数会话里成功查出一条物理表上的结果后「固定到总览」——走同一个构建器（见 §4.4）。

流程：

```
用户描述
  ↓
Agent（chart 模式）读治理资产：search_assets → get_table_detail → relations
  ↓
确定指标/口径、事件时间字段、维度、默认时间范围与筛选器
  ↓
写 SQL 模板 + ChartSpec + FilterDef
  ↓
调用 create_chart（服务端校验 = 真实执行，不通过就把结构化错误还给模型）
  ↓
Agent 修正，直到通过；保存版本；按意图固定（pin）
  ↓
用户看到预览；可撤销、可继续对话修改
```

新增一个 Agent 模式 `chart`（现有 `ask` / `govern` 的扩展），复用现有轮次、SSE、步骤时间线。
它不进「问数记录」的主列表（可按 `mode` 过滤掉），但保留会话用于修改图表。
模型只在这一模式下拿到建图工具，避免把普通问数的工具与提示词继续膨胀。

### 4.2 工具

建图工具（只给 chart 模式）：

| 工具 | 语义 |
| --- | --- |
| `list_charts` / `get_chart` | 找已有图、读完整定义（用于修改） |
| `create_chart` | 提交完整定义 + 口径引用（`definitionRefs`）；服务端快照口径、校验、执行、保存版本；可选 pin |
| `update_chart` | 整份替换（SQL/筛选/图表/标题/口径引用）；写新版本；同样先校验 |
| `pin_chart` | 固定/取消固定到个人看板 |
| `delete_chart` | 删除（必须用户明确要求；保留版本供审计/恢复） |

读工具复用现有 `search_assets` / `get_table_detail` / `get_table_relations` / `execute_sql` / `ask_user`。
`execute_sql` 用于探索形状；**最终保存前必须由 `create_chart` / `update_chart` 自己再执行一次模板**，
不能只相信模型说「我试过了」。

关键点：`create_chart` 不是一个「写 JSON」的工具，它是**执行 + 校验 + 落库**一体：
校验通过才有 chart id。模型拿不到 id 就无法让一张坏图出现在总览上。

### 4.3 服务端校验（不通过就不保存）

必须拒绝：

1. SQL 不是单条只读查询；引用 `workspace` / `abi://` 中间结果；使用系统库。
2. SQL 模板占位与筛选器声明不一致（见 §2.1）；筛选表达式/选项查询不可执行。
3. 结果列与图表编码不匹配；时间轴字段不是时间类型；KPI 结果不唯一。
4. 结果被 `LIMIT` 截断或超过点数上限。看板图必须**完整**；需要更多点就请模型聚合/换粒度。
5. 没有日期筛选且不是显式的静态维度图（如小字典表）。Agent 必须说明原因或补上日期筛选；
   默认必须有默认日期范围（`last_30d` 一类），允许用户改，不允许静默全量。
6. 超过单卡返回上限（建议 500～1000 行）或超出最长可查时间范围（建议默认 366 天，可配置）。
7. 引用了查看者被禁止/遮蔽的字段。保存时按创建者权限校验；运行时按查看者权限再判一次。

模型收到的错误要是可操作的：`{ code, field, message, hint, example }`，
例如「`SELECT` 少了 `{{f:date}}`：请在你的 WHERE 中加入 `{{f:date}}`，并声明 key=date 的 date_range 筛选器」。

保存时必须记录（看板/详情里展示）：

- 用到的业务口径 id **+ 版本 + 语义指纹 + 快照**（§2.5）；未引用时明确记为空数组；
- 用到的表、字段、事件时间字段；
- Agent 的假设与默认值；
- prompt 与模型信息（"由 AI 创建"要有出处）。

这些是信任的基础：用户能看到「GMV 到底按哪个时间、哪个状态算的」，而不是只看到一张漂亮的线。

### 4.4 从问数结果固定

会话语义里已有的「这条查询」不是图表契约：日期条件已写死、可能来自 `abi://` 中间结果、
SQL 里可能带着当时的权限改写结果。因此**不能直接把已执行 SQL 存成模板**：

- 必须用未经权限改写的原始 `sqlText`，不能存 `guardedSql`；
- 引用了中间结果（`workspace`）的查询必须先由 Agent 展开为基于物理表的完整查询；
- 固定的正确做法：把「问题 + SQL + 见过的结果列」交给 chart 模式，
  Agent 重新提炼出带日期/条件占位的定义，经 §4.3 校验后再 pin。
- 手动固定只允许单条基于物理表的查询，且同样必须补日期筛选器；否则只有静态表卡，不提供日期筛选。

这看起来多了一步，但少了这一步就会出现「筛选标签在，数据却不变」或「共享后带着创建者的行级过滤」的坏结果。

### 4.5 修改、修复与撤销

- 修改由 Agent 生成完整新版本，旧版本保留；UI 提供「撤回上一版」。
- 运行时失败（表删除/字段停用/权限变化）→ 卡片置 `invalid`。
  「让 AI 修复」把旧定义 + 最近错误 + 新资产上下文交给 Agent，产出新版本。
- 所引用的业务口径变化/停用 → 卡片置 `stale`（§2.5），**不自动重建**。
  「更新图表」把旧定义 + 当前口径（含 old/new 差异）交给 Agent；生成新版本、校验、预览，
  用户确认后切换。旧版本与旧口径快照继续可用于对照/回滚。
- 数据库扫描发现表 missing、字段停用时，可以用血缘定位受影响卡片并标记，而不是等用户点开才发现。
  （可先做懒校验，再做主动标记。）

---

## 5. 执行、权限与缓存

### 5.1 复用同一个 SQL 网关

不能另写一条「看板执行通道」。把 `execute_sql` 内部的管线抽成共享服务：

```
模板 + 筛选值
  → 展开谓词（§2.2）
  → sql-fixup → schema 限定
  → guard（只读/表白名单/禁列/系统库/补 LIMIT）
  → 行级过滤注入
  → 列级遮蔽
  → 表级默认筛选注入
  → 执行（超时/行数上限）
```

问数工具和看板数据接口都调用它。看板只在持久化行为上不同：
`persistRun=false`（不写入 `query_runs`、不物化到结果工作区、不提供 `abi://`）。

**权限主体永远是查看者。** 创建时按创建者校验只说明它当时可执行；运行时必须按当前查看者重算。
个人看板时两者一致，但这条从第一天就要立住——以后共享看板、管理员改授权、用户角色变化都靠它兜底。

数据库访问层已经能做的行级/列级/默认筛选都要继续走；图表的日期条件与用户条件不能绕过它们。
若筛选列在当前查看者处被遮蔽，应返回「该字段对你已脱敏」，不要画一串 `******`。

### 5.2 缓存与新鲜度

看板一屏可能有十几张卡，不能每次打开都打满源库：

- 每张卡独立取数（服务端按卡返回），前端懒加载（进入视口才请求）；互不阻塞。
- 服务端短 TTL 缓存（建议默认 60s，可配置）+ **单飞**（同 key 并发只打一次库）。
- 缓存 key 必须包含：图表定义版本 + 规范化筛选值（含时区与相对日期的时间锚点）+ 查看者 id + **权限指纹**。
  不允许不同用户共享查询结果缓存。
- 「刷新」绕过缓存；页面显示「数据时间」与是否命中缓存，不暗示实时。
- TTL 缓存先放进程内（与当前轮次状态的部署假设一致）；接口抽象好，后续换 Redis/PG。
  多实例部署时每实例各自缓存，需在文档中写清。
- 每次执行写独立的 `chart_runs`（图表、用户、筛选值、耗时、错误、SQL），不进问数记录、
  不占 `abi://` 保留期；建图/改图/固定写审计。

### 5.3 时间语义

日期是所有筛选里最容易悄悄出错的：

- 区间统一用半开区间 `[start, end)`；UI 选「12月17日」包含当天整天。
- 浏览器把 IANA 时区带给服务端；服务端按卡片声明的时区把日历日期解析成边界。
  `preset` 相对默认值（如 yesterday、last_30d）在请求时解析，不把"上周"存成绝对日期。
- 事件时间字段的类型决定字面量：DATE 用日期，timestamp 用边界时间。
- UI 上卡片详情明确展示「时间字段：支付时间」；图上时间桶也按同一时区显示。

时区、日期列类型、事件时间字段的选择要在 Agent 创建时校验；这些错误在业务上比 SQL 语法错更隐蔽。

---

## 6. 前端形态

总览页（`/`）改成：

```
欢迎语 + 问数入口（保留）
[看板：我的看板]  日期范围（今天/近7天/近30天/本月/自定义）  [+ AI 新建图表] [编辑]
┌────────────────────┬──────────────────────┐
│ 折线图卡：近30天GMV趋势   │ KPI 卡：本月GMV      │
│ 标题、时间字段、数据时间   │ 比较值、来源口径       │
├────────────────────┴──────────────────────┤
│ 表格卡：各渠道明细（可切表/图）              │
└───────────────────────────────────────────┘
我的图表（未固定） / 内置平台状态卡
```

- 卡片独立加载：骨架 → 图 / 空态 / 错误 / 无权限；卡上有刷新和更多菜单（让 AI 修改、筛选、固定/取消、复制、删除）。
- `stale` 卡片在图上持续显示口径提示条（当前口径 vs 最新口径）与「更新图表」；
  提示的是**语义版本**，不是「数据过期」——两者不能混为一谈。
- 日期筛选放看板顶栏，对声明了日期筛选的卡生效（顶部统一选，卡片内显示各卡的时间字段）。
  条件筛选先放卡片自己的筛选条（P1 再支持提升为看板级，显式绑定到具体卡片，不做"同名就自动生效"）。
- 编辑态：调整尺寸（1/3、2/3、整行）、拖拽/上下移动、隐藏；只有一个看板时也不做多标签页。
- 每张卡必须能打开「口径与明细」抽屉：定义、筛选器、SQL、使用的业务口径（含锁定版本/当前版本）、
  默认筛选、数据时间。口径变化时能看到建图快照与当前口径的差异。
- AI 构建器：侧边抽屉，复用问数已有的步骤时间线和实时活动条；看到逐步探索，最后显示预览；
  完成后卡片直接出现在看板（用户说「固定到总览」时 pin；否则进「我的图表」）。
- 空状态给 3～4 个可点示例：「近30天各渠道销售额趋势」「本月订单量按大区分布」等。
- 可访问性：图不能是唯一载体，悬停/表格视图/坐标含义要可读；颜色不单独承载信息。
- 响应式：窄屏单列堆叠，卡片高度自适应。

交互中的状态要诚实：加载中、无数据、数据不完整、无权限、数据源离线、口径已变更、口径已停用
是不同的状态，不能都显示成空图或同一条错误。

---

## 7. 数据模型（abi 库）

沿用 Drizzle / 启动时自动建表。新增（字段名暂定）：

| 表 | 关键列 | 用途 |
| --- | --- | --- |
| `charts` | id, user_id, title, description, datasource_id, query_json, chart_json, meta_json, default_filters_json, current_version, created_at, updated_at | 图表定义 |
| `chart_versions` | id, chart_id, version, spec_json, actor_id, reason, created_at | 修改历史、撤销、审计（含口径引用快照） |
| `chart_definition_refs` | id, chart_id, chart_version, definition_id, definition_key, definition_name, definition_version, semantic_hash, snapshot_json, created_at | 当前版本引用的业务口径，支撑变更检测/影响面查询 |
| `dashboards` | id, user_id, name, is_default, created_at, updated_at | 个人看板（MVP 每人一块默认） |
| `dashboard_items` | id, dashboard_id, chart_id, x, y, w, h, visible, pinned_at | 固定关系与布局 |
| `chart_runs` | id, chart_id, user_id, filters_json, status, duration_ms, row_count, error_code, executed_sql, created_at | 执行轨迹与排障 |

约束：

- `dashboard_items` 对 `(dashboard_id, chart_id)` 唯一；删除图表/看板时级联清理固定关系（历史版本保留）。
- `query_json` / `chart_json` 只存结构化 spec，不存 HTML；加 `schema_version` 便于后续迁移。
- 布局不进 `charts`，否则同一张图固定到两个看板时会互相覆盖。
- 权限上：`charts.user_id` 是所有者；MVP 只有所有者可读写。未来共享时数据接口仍按查看者执行。
- `chart_definition_refs` 只存图表**当前版本**的引用，`(chart_id, definition_id)` 唯一；历史引用随
  `chart_versions.spec_json` 保留。在 `definition_id` 上建索引，用于「这个口径变了，哪些图受影响」。
- 更新图表版本、重构引用要在同一事务里完成；不能出现「SQL 是新版、口径引用还是旧版」的中间态。
- 口径内容指纹由独立纯函数计算（定义文本 + version + effectiveFrom + 输入绑定），
  创建/更新/加载都调用同一函数，避免两处算法不一致。

---

## 8. 接口与代码落点（建议）

| 位置 | 内容 |
| --- | --- |
| `src/server/dashboard/spec.ts` | ChartDefinition / FilterDef / ChartSpec 的 Zod schema 与校验 |
| `src/server/dashboard/compile.ts` | 模板占位解析、筛选谓词展开、类型化字面量 |
| `src/server/query/execute-governed.ts` | 从 `execute-sql.ts` 抽出的共享执行管线（看板/问数共用） |
| `src/server/dashboard/service.ts` | 图表 CRUD、版本、pin、布局 |
| `src/server/dashboard/data.ts` | 单卡取数、校验、缓存、`chart_runs` |
| `src/server/dashboard/definition-refs.ts` | 口径指纹、快照、变更比对（shared 纯函数，创建/加载共用） |
| `src/server/agent/chart-tools.ts` | create/update/pin/list 等 Agent 工具 |
| `src/app/api/dashboards/**` | 图表定义读取、单卡数据、筛选选项、布局保存 |
| `src/app/api/conversations/turn` + `run-stream.ts` | `mode: "chart"`、图表工具、SSE 事件 |
| `src/app/(console)/page.tsx` + `src/components/dashboard/*` | 看板壳、网格、图表卡、筛选条、AI 构建器 |

接口（示意）：

- `GET /api/dashboards/default`：看板 + 卡片定义 + 布局（不含数据）。
- `POST /api/dashboards/cards/[chartId]/data`：传入筛选值，返回列、行、警告、数据时间、
  **口径检查结果**（`ok/changed/disabled/deprecated/deleted` 及 old/new 版本）。
  筛选值校验在服务端；不走 GET 是为了避免把大参数/中文塞进 URL，也便于统一审计。
- `GET /api/dashboards/cards/[chartId]/options?filter=region`：动态枚举值（保留受治理执行）。
- `PATCH /api/dashboards/items`：固定/取消/布局（仅所有者）。
- `POST /api/charts` / `PATCH /api/charts/[id]` / `DELETE`：MVP 可只经 Agent 创建，接口留作直接编辑。

不要把卡片渲染失败导致整页失败：数据接口独立，页面元数据不依赖源库。

---

## 9. 备选方案与否决理由

| 方案 | 为什么不作核心方案 |
| --- | --- |
| Agent 用沙箱生成 PNG/HTML，固定成卡片 | 无法按日期/条件重跑，只能显示旧数据；不经过 SQL 权限管线；样式不可控。可作为未来独立的「静态报告卡」，先不做 |
| 保存查询结果快照，筛选只在前端做 | 聚合后的结果过滤是错的（均值/去重计数/分位数）；大结果和不完整结果更不可控；筛选范围变了就要重查 |
| 每次筛选变化让模型重新生成 SQL | 慢、贵、结果随机；同样的筛选每次不同；无法作为看板稳定契约 |
| 保存一次 SQL 后原样执行 | 会绕过行级/默认筛选/权限变化；必须每次重新经过守卫与改写 |
| 完整的语义查询 IR / 指标层 | 更安全但工程量大；现有 Wide Plan IR 只表达拉宽、不表达聚合。先用「SQL 模板 + 受控筛选」这个中间层，未来可迁移成 IR |
| 页面服务端一次跑完所有卡片 | 首屏被最慢的一张卡拖死；慢查询放大；缓存与单飞难做。每卡独立请求更好 |

---

## 10. 分期建议

**P0 · 地基（先证明契约成立）**
图表定义 schema、模板筛选编译、共享执行管线、单卡数据接口、Recharts 图表卡、
顶部日期筛选、固定/取消固定、布局保存、错误/空/无权限状态、缓存与 `chart_runs`、
`chart_definition_refs` 与口径指纹纯函数。用一张种子卡完成端到端。

**P1 · Agent 真正可用**
`chart` 模式 + 建图工具（create/update/pin/list）、真实执行校验与结构化错误、
构建器 UI/预览/撤销、条件筛选（枚举 + 动态选项）、每卡独立加载、
**口径引用快照 + 变更检测 + `stale` 提示**（§2.5）；
保留现有平台统计为内置卡片。

**P2 · 体验与边界**
chat 结果固定（带模板化改写）、图表库、兼容图表类型切换、
粒度切换 `{{b:time}}`、数值/文本筛选器、看板级条件筛选、版本历史与「让 AI 修复」、
「更新图表」的口径差异预览、扫描后主动标记坏卡。

**P3 · 规模与协作**
共享看板（查看者权限执行、隐藏不可见 SQL 元数据）、定时快照/预热、
订阅与告警、跨数据源需另设计（不在本方案）。

---

## 11. 需要拍板的点

已定（2026-12-17）：**口径更新策略**采用「锁定建图时的口径版本」：不自动跟随，口径变更只标 `stale`，
用户确认后再让 Agent 重建（§2.5）。

1. **共享**：V1 是否严格个人？建议是。共享会把「查看者权限 + 隐藏 SQL/元数据」的设计压力提前，等契约稳定后再做。
2. **Agent 自动固定**：建议按意图——「做个图」= 建到图表库，「固定到总览」= 建并固定；
   没明确说时先建不固定，二者都支持一键撤销。不建议每次都弹确认框，也不建议模型自行扩大范围。
3. **首屏平台统计**：建议保留为内置卡片，不迁移成 SQL 图表；也可以选择纯粹的自定义看板（删掉平台统计），
   但需接受新用户失去上线引导。
4. **默认日期范围与最长范围**：建议默认近 30 天、最长 366 天；具体上限可能按数据源/表规模配置。
5. **点数上限与超限行为**：建议 500～1000 点；超限明确报错并建议粗粒度，不截断作图。
