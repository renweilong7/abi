# 指标：作为「派生字段」统一进字段实体

> **分支**：`cleanup/agent-mcp-legacy`
> **状态**：方案稿，待确认后实施
> **日期**：2026-12-01
> **前序**：`docs/semantic-assets-concept.md`（术语收窄为知识层、取值约束进元数据）

---

## 0. 核心思路

**指标不是「另一个概念」，而是字段的一个子类。**

现有智能问数链路是 `检索召回 → 列 → SQL`，召回完全建立在**列**上。指标若成为「派生列」，
就能复用列已有的全部能力（别名、关键词、标签、类型、权限、召回打分），而不是另起一套。

```
字段（Field）
├── 原生字段（Native）  = 数据库里真实存在的列
└── 派生字段（Derived） = 指标，由原生字段计算得出
```

两者**同构**：都能被检索、都有别名/关键词/标签、都有确定性类型、都能出现在 SELECT。
差别只有一处：原生字段是**存的**，派生字段是**算的**。

---

## 1. 为什么这个设计成立

### 1.1 它消除了现有的三处分裂

| 分裂点 | 现状 | 统一后 |
| --- | --- | --- |
| **召回逻辑两套** | 列走 `colHits`，指标走 `metricHits`，权重各自维护（列 1.0/0.9/0.85/0.5/0.4，指标 1.3/1.1/0.9） | 一套 `colHits`，指标是其中一种字段 |
| **表级加分失效** | 指标命中不参与表排序（上一轮已确认的缺口） | 指标挂在表上，命中即走现有 `columnScore → 表级打分` |
| **表详情看不到指标** | `get_table_detail` 只返回物理列，指标要另调 `get_metric_definition` | 表详情返回字段清单时自动含指标 |

### 1.2 它与「时间口径交给模型」不冲突

指标是函数：`(时间范围, 分组维度) → 数值`。时间与分组是**入参**，不是定义的一部分。
这与已确认的决策一致（见 §7）。

### 1.3 它让指标之间的引用变得自然

派生字段的输入是「其他字段」，自然包括「其他派生字段」：

```
销售额 = sum(amount)          [native: amount]
订单量 = count(*)             [native: order_id]
客单价 = 销售额 / 订单量        [derived: 销售额, 订单量]
```

改「销售额」的口径，客单价自动跟着变——口径漂移在结构上被消除。

---

## 2. 数据模型

### 2.1 `fields`（基表）

存放两种字段**共有**的属性：

| 字段 | 说明 |
| --- | --- |
| `id` | 字段 id |
| `objectId` | 所属表 |
| `key` | 字段在表内的唯一标识（原生列 = 列名；派生字段 = 用户指定的标识） |
| `kind` | `native` \| `derived` |
| `displayName` | 中文名 |
| `comment` | 描述/说明 |
| `aliases` | 别名（保义，与字段名可互换） |
| `keywords` | 关键词（不保义，只提召回） |
| `tags` | 标签（业务域，field_tags 的 key） |
| `dataType` | **确定性类型**（见 §2.4） |
| `semanticType` | measure \| dimension \| time \| id \| text \| boolean |
| `role` | dimension \| measure \| none |
| `classification` | none \| pii \| sensitive \| financial |
| `enabled` | 是否参与下游 |
| `position` | 展示顺序 |

### 2.2 `native_fields`（原生字段特有）

| 字段 | 说明 |
| --- | --- |
| `fieldId` | → fields.id |
| `name` | 物理列名 |
| `isPk` / `isNullable` | 约束 |
| `stats` | 采样统计（null 率、基数、样例） |
| `syncedComment` | 源库同步来的注释 |

### 2.3 `derived_fields`（派生字段特有）—— 三项配置

按你的设计，派生字段需要三样：

#### ① 输入（引用的字段）

```json
[
  { "alias": "price", "fieldId": "col_unit_price" },
  { "alias": "qty",   "fieldId": "col_quantity" }
]
```

- **必须在现有字段中选取**，不能填不存在的列（外键约束 + 写入时校验）
- **带别名**：公式里用 `price * qty`，而不是物理列名。这样列改名不影响公式
- 允许引用**其他派生字段**（父子指标），但必须检测循环依赖

#### ② 计算逻辑（公式结构化 + 描述自由文本）

**公式与描述分开**，这是与现有 `expression` 自由文本的关键差别：

- `formula`：**结构化、可解析**的表达式树（只允许：输入别名、字段引用、四则运算、聚合函数、括号）
- `description`：自然语言说明，**不参与执行**

```json
{
  "op": "divide",
  "left":  { "agg": "sum", "ref": "price" },
  "right": { "op": "multiply", "left": { "ref": "price" }, "right": { "ref": "qty" } }
}
```

**明确限制**：公式里**不出现**自由 SQL 片段、子查询、JOIN、函数调用以外的任意语法。

#### ③ 期望输出格式

因为字段有确定性类型，格式可以**推导**而非手填：

| 公式形态 | 推导类型 | 推导格式 |
| --- | --- | --- |
| `sum(decimal)` | decimal | number |
| `count(*)` | integer | integer |
| `a / b` | decimal | number |
| `a / b * 100` | percentage | percent |
| `sum(money)` | decimal | currency（需标注单位） |

用户仍可覆盖（如强制 percent），但**默认值来自推导**，减少录入负担。

### 2.4 类型系统

原生字段的类型来自数据库（`data_type`）。派生字段的类型由公式**自底向上推导**：

```
输入字段类型 → 逐层推导 → 输出类型
```

这解决了一个现有问题：现在 `agg` 让用户手选 8 种，选错就出错；有了类型推导，
`agg` 可以从「输入类型 + 用途」推断，至少能做**一致性校验**（如 `sum` 只能作用于数值列）。

---

## 3. 与现有概念的映射

| 现在 | 之后 |
| --- | --- |
| `columns` 表 | 拆成 `fields` + `native_fields`（46 个文件需改引用） |
| `metrics` 表 | 变成 `fields(kind=derived)` + `derived_fields` |
| `columns.role = "metric"` | **改名**（见 §4），避免与「指标」混淆 |
| `metrics.metricColumn` | → `derived_fields.inputs` |
| `metrics.agg` | 由类型推导 + 公式表达，不再手选 |
| `metrics.expression` | → `derived_fields.formula`（结构化） |
| `metrics.extraFilter` | 应引用字段取值约束，不重写自由文本 |
| `get_metric_definition` 工具 | 可**删除**：表详情返回字段清单时已含派生字段的公式与描述 |

---

## 4. 必须先解决的命名冲突

`columns` 表里已有一个 `role` 字段：

```ts
/** 业务角色：metric（指标）| dimension（维度）| none */
role: text("role").notNull().default("none"),
```

这里的 `metric` 实际含义是「**这一列可以作为度量被聚合**」，与用户说的「指标」（派生字段）完全是两回事。

建议统一术语：

| 概念 | 建议叫法 | 不要叫 |
| --- | --- | --- |
| 数据库里的真实列 | **原生字段** / 原生列 | — |
| 可被聚合的数值列 | **度量列** | metric |
| 可作分组依据的列 | **维度列** | dimension |
| 由字段计算得出的数 | **派生字段** / 指标 | — |

`role` 的取值改为 `measure | dimension | none`，`metric` 一词**专指派生字段**。

---

## 5. 改造范围（46 个文件）

`columns` 表被 46 个文件引用，按模块分布：

| 模块 | 文件数 | 改动性质 |
| --- | --- | --- |
| `app/(console)` | 10 | 页面与组件读字段列表，改为读统一字段 |
| `app/api` | 8 | 接口返回结构 |
| `server/tools` | 7 | 召回与工具输出（**核心**） |
| `components/govern` | 6 | 字段配置组件 |
| `server/agent` | 4 | 证据收集 |
| `server/govern` | 3 | 扫描与画像**写入** |
| `server/db` | 3 | schema / ddl / 迁移 |
| `server/graph` | 2 | 关联寻路（用到列） |
| `server/sql`、`server/connectors`、`instrumentation` | 3 | 少量 |

**写入入口只有两处**：`govern/scan.ts:139` 与 `scripts/seed.ts:441`。这是好消息——写入集中，改造主要在读取侧。

---

## 6. 分阶段实施（每阶段可独立验收）

| 阶段 | 内容 | 风险 | 验收 |
| --- | --- | --- | --- |
| **P1 建模型** | 新建 `fields` / `native_fields` / `derived_fields`，写迁移脚本把 `columns` 与 `metrics` 数据搬过去。**双写或只读双表**，不动业务代码 | 低 | 迁移后行数对得上；旧代码仍跑 |
| **P2 切读取** | `server/tools`（召回、表详情、执行）改为读新表；删除 `get_metric_definition` 或改为薄封装 | **中**（核心链路） | 9 组测试全绿 + 真实数据源跑通 |
| **P3 切写入** | 扫描与 seed 改为写新表；`columns` 表标记废弃 | 中 | 扫描后数据一致 |
| **P4 切 UI** | 页面与组件读新表；指标录入界面改为「输入 + 公式 + 输出」三段式 | 中 | 人工走查 |
| **P5 清理** | 删除 `columns` / `metrics` 旧表与旧代码路径 | 低 | 全仓零引用 |

---

## 7. 已确认的边界（来自前序讨论）

| 决策 | 结论 |
| --- | --- |
| 时间口径 | **不进指标定义**，交给模型（指标是函数，时间与分组是入参） |
| 父子指标 | **允许**引用其他指标（本方案 §1.3 已支持） |
| 指标实体 | **物理统一**：新建 `fields` 基表，两种子类型分表 |
| 公式表达 | **公式与描述分开**：公式结构化可解析 + 描述自由文本 |
| 术语 | 已收窄为知识层预留（见 `semantic-assets-concept.md`） |

---

## 8. 待确认

1. **命名**：`role` 的 `metric` 改名为 `measure`，`metric` 专指派生字段——是否同意？
2. **聚合的归属**：聚合写在公式里（`sum(price)`），还是作为字段属性单列？本方案默认写在公式里。
3. **跨表指标**：指标能否引用其他表的字段？（上一轮未确认，本方案暂按「不跨表」设计）
4. **实施顺序**：是否按 P1→P5 逐阶段推进，每阶段单独提交？
