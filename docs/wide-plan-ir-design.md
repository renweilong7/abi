# 拉宽引擎设计（Wide Plan IR）

> 范围：**检索之后、计算之前**。
> 输入是 `RetrievedContext`（检索产出，已冻结，本设计不改）。
> 输出是一张**明细宽表 `w` 及其列清单**，交给计算层。
>
> 一句话定位：**IR 和计算完全分离。IR 只回答「要哪些表的哪些列」，分组聚合是计算层的事。**

---

## 0. 三条不可越界的红线

| # | 红线 | 反例（都要拦住） |
|---|---|---|
| R1 | **IR 不表达计算** | `agg` / `count_distinct` / `toStartOfMonth` / `order by` / `limit` |
| R2 | **IR 不替用户选分组粒度** | 预聚合、按连接键先 group by |
| R3 | **JOIN 路径不由模型决定** | 模型给 `join.on`；引擎在命名上「猜」一条 JOIN |

守住 R1 的代价是：**跨两个事实表的对比问题答不了**，会被显式拒绝（见 §6 `fanout`）。

---

## 1. 职责划分

```
检索 RetrievedContext（已冻结）
   │  候选表 + 全部启用列 + score/matchedBy + confidence
   ▼
┌──────────────── 本文档范围 ────────────────┐
│  模型 → WidePlan (IR)     结构化、可校验     │
│          │                                  │
│          ▼                                  │
│  拉宽引擎（确定性，零模型参与）              │
│     · 全量关联图上寻路（含桥接表）           │
│     · 方向校验（基底表必须是多端）           │
│     · 扇出检测（≥2 多端共享维度 → 拒绝）     │
│          │                                  │
│          ▼                                  │
│  宽表 w + 列清单 + 粒度元信息                │
└────────────────────────────────────────────┘
   │
   ▼
计算层：模型在 w 上写 GROUP BY / 窗口函数 / 比率
```

**关键性质**：同一份 IR + 同一份关联配置 → **永远生成同一条 SQL**，可单测、可复现、可审计。

---

## 2. IR 结构

```ts
/** 拉宽计划：IR 的全部内容 */
export type WidePlan = {
  /** 基底表：必须是「多」端事实表（行数不会因关联放大） */
  base: string; // 指向某个 ref
  refs: Ref[];
};

export type Ref = {
  /** 宽表内的引用名，唯一。同一张物理表可被多个 ref 引用 */
  ref: string;
  /** 物理表名 */
  table: string;
  /** 要拉进宽表的列 —— IR 的唯一产出职责 */
  columns: string[];
  /** 行过滤：挂在源表上，JOIN 之前生效 */
  where?: Condition[];
};

/** 复用 govern/relation-conditions.ts 的枚举，不另造 */
export type Condition = {
  column: string;
  op: "=" | "!=" | ">" | ">=" | "<" | "<=" | "IN" | "NOT IN" | "IS NULL" | "IS NOT NULL";
  values: string[];
};
```

### 2.1 各字段的归属判定

| 字段 | 归属 | 理由 |
|---|---|---|
| `base` | **拉宽** | 决定 JOIN 方向与行数语义，是结构不是计算 |
| `refs[].table` | 拉宽 | |
| `refs[].columns` | 拉宽 | **IR 的核心职责** |
| `refs[].where` | 拉宽 | 「取哪些行」，不是「怎么算」 |
| ~~`agg`~~ | 计算 | 会替用户选分组粒度 |
| ~~`count_distinct`~~ | 计算 | 同上 |
| ~~`expr`~~ | 计算 | 时间截断属于计算 |
| ~~`order` / `limit`~~ | 计算/展示 | |
| ~~`join.on`~~ | 引擎 | 见 R3 |

### 2.2 示例：统计每个用户的下单量

```
问题：统计每个用户的下单量
检索召回：user, order

IR:
{
  "base": "o",
  "refs": [
    { "ref": "u", "table": "user",  "columns": ["user_id", "user_name"] },
    { "ref": "o", "table": "order", "columns": ["order_id", "user_id"] }
  ]
}

引擎产出：
WITH w AS (
  SELECT o."order_id" AS "order_id",
         o."user_id"  AS "user_id",
         u."user_id"  AS "u_user_id",
         u."user_name" AS "user_name"
  FROM "order" o
  LEFT JOIN "user" u ON o."user_id" = u."user_id"
)

列清单：[order_id, user_id, u_user_id, user_name]
粒度：一行 = 一条订单

计算层（不归本设计管）：
GROUP BY user_id, COUNT(order_id)
```

注意：IR 里**没有** `count`、没有 `group by`。引擎只负责把 `order_id` 这一列拉出来。

---

## 3. 列命名与冲突

宽表列名由 `ref + column` 决定，规则：

```
若 ref 与列名已能唯一标识 → 直接用列名
若与其它 ref 的列名冲突  → 加 ref 前缀，如 u_user_id
```

同一物理表被多次引用（如买家/卖家都是 `user`）时**必然冲突**，所以必须有前缀规则。

---

## 4. 寻路算法（替代现有 `planJoins`）

### 4.1 现有实现的缺陷

`wide-plan.ts` 的 `planJoins` 只能在**星型**里工作：它只在「目标表」与「已连通表」之间找直接边，**从不考虑中间桥接表**。实测：

```
B → A，C → A 都配了关联；IR 只给 B、C
planJoins("B", ["C"], edges)
→ steps: []
→ unreachable: ["C"]          ← 判为不可达，直接失败
```

所以 B–A–C 这种结构现有代码根本接不上。

### 4.2 新算法

```
输入：IR 的 refs（表集合）+ 数据源的完整关联图（enabled=1）
      ※ 关联图是治理资产，覆盖整个数据源，不受召回子集限制

① 图构建
   nodes = 所有被引用到的物理表 ∪ 可能作为桥接的表
   edges = semantic_relations（含 conditions / join_type / cardinality）

② 逐表接入
   以 base 为起点，对每个尚未连通的 ref 表 T：
     在图上做最短路径搜索 → path = [base, ..., T]
     把路径上所有不在 IR 里的表标记为「桥接表」（bridge）

③ 路径合法性校验（§4.3）

④ 路径唯一性校验（§4.3）

⑤ 输出 JOIN 序列：按路径顺序，桥接表只进 JOIN，不进 SELECT
```

### 4.3 必须拦住的四种情况

| 情况 | 判定 | 失败码 |
|---|---|---|
| 两表之间无路径 | BFS 未达 | `no_path` |
| 同一对表存在多条可用边（如 `order.buyer_id` / `order.seller_id` 都指向 `user.id`） | 边数 > 1 | `ambiguous_edge` |
| 两表之间存在多条不同路径 | 最短路径不唯一 | `multiple_paths` |
| 路径方向违反「多→一」 | 见 §5 | `direction_violation` |

**为什么歧义要拒绝而不是猜**：挑错一条边生成出来的**仍是一个结构正确的 SQL**，只是关联错了对象。这类错误不报错，只是数字不对，正是本设计要防的。

---

## 5. 方向校验

### 5.1 规则

`base` 由模型给出（模型知道用户问的是"订单量"还是"用户数"），**引擎负责校验**：

```
从 base 出发，路径上每条边必须满足：
   当前已连通侧 = 该边的「多」端
   即将接入侧 = 该边的「一」端
```

即 `cardinality` 必须是 `many_to_one` 或 `one_to_one`（按边的实际朝向判定）。

### 5.2 为什么必须校验

现有 `planJoins` **不检查方向**，实测 `base=一端 → join 多端` 会被放行。而 `cardinality` 字段目前在 SQL 生成路径里**完全没被使用**——它只被写进 prompt 的一句话（`many_to_one: "多对一，不会放大行数"`），「会不会重复计数」的判断被完整外包给了模型。

新引擎要把它用起来：**这是把已存的治理数据变现，不是新增治理负担。**

### 5.3 校验失败的处理

`direction_violation` 是可自愈的——模型换一个 base 重出即可。失败结果里要带上建议：

```
reason: "direction_violation"
detail: "从 order 出发时，order → customer 是「一对多」方向，会放大行数。
        建议改用 customer 作为 base，或确认问题实际想按哪个粒度统计。"
```

---

## 6. 扇出检测

### 6.1 问题结构

```
B → A ← C         A 是一端（维度），B、C 是两个多端（事实表）
```

直接 `B LEFT JOIN A LEFT JOIN C` 会产生**笛卡尔放大**：A 下 3 条 B、2 条 C → 6 行。

### 6.2 处理：拒绝

```
reason: "fanout"
detail: "B 与 C 是两个多端事实表，通过 A 关联后行数会互相放大。
        请拆成两次提问，或由管理员配置预聚合关联。"
```

**为什么不自动预聚合**：分别预聚合再 join 会改变语义（等于替用户选定分组粒度），违反 R2。也不选「直接 join 交给计算层」——那会产出看起来正常、数字却错的宽表。

### 6.3 检测规则

```
路径上所有「多端」表计数 ≥ 2，且它们通过共享的一/多个「一端」表连通
→ fanout
```

单一路径上出现两个多端（如 `order_items → order → customer`，其中 order_items 和 order 都是多端）也算。

---

## 7. 缺失关联关系的处理

平台现有三种关联来源：`foreign_key`（扫描同步，可信度最高）、`manual`（人工配）、无。

**引擎绝不自动推断 JOIN**，按以下流程：

```
① 图中找不到路径
   ↓
② 复用现有命名推断（relations/route.ts 的 `xxx_id → xxx.id`）生成候选
   ├─ 有候选 ──→ 拒绝 + 附带候选，供一键确认成 manual
   └─ 无候选 ──→ 拒绝
```

命名推断只用于**拒绝时的提示**，绝不用于执行期自动 JOIN。原因：`status_id → status.id` 可能只是枚举值；多租户场景还需要复合键；自引用会被误判成两表关联。猜错的结果仍是"形状正常的错数字"。

---

## 8. 失败矩阵

| 失败码 | 触发 | 可自愈方式 |
|---|---|---|
| `no_path` | 表间无关联路径 | 配关系 / 采纳建议候选 |
| `ambiguous_edge` | 同一对表多条可用边 | 指定边 |
| `multiple_paths` | 多条第等长路径 | 人工选路径 |
| `direction_violation` | 边方向为「一→多」 | 换 base |
| `fanout` | 路径上 ≥2 个多端 | 拆问题 |
| `unreachable_table` | 某 ref 无法接入 | 配关系 |
| `column_not_found` | ref 里的列不存在 | 改 IR |
| `base_invalid` | base 指向不存在的 ref | 改 IR |

**核心性质：所有失败都是确定性的、可解释的、可修复的。不存在"生成了一条可能对也可能错的 SQL"这种中间状态。**

---

## 9. 产出契约

```ts
type WideResult =
  | { ok: true;
      sql: string;                 // WITH w AS (...) 的完整 CTE
      columns: { alias: string; ref: string; table: string; column: string }[];
      /** 粒度元信息：给计算层看的事实，不是计算指令 */
      grain: {
        rows: string;              // "一行 = 一条订单"
        fanoutRisk: string[];      // 按哪些列聚合会重复计数
      };
      bridges: string[];           // 补进来的桥接表
    }
  | { ok: false; reason: FailCode; detail: string; suggestions?: unknown[] };
```

`grain` 是**元信息不是计算**：它告诉计算层「按 user 聚合会重复计数」，但不替它决定怎么聚合。这对应现有 `cardinality` 本该发挥作用的位置。

---

## 10. 实施顺序

| 步骤 | 内容 | 验收 |
|---|---|---|
| S1 | IR 类型 + 校验器（表/列存在性、base 合法性） | 纯函数单测 |
| S2 | **图上寻路**（桥接表、多跳、歧义检测） | B–A–C、A→B→C→D 用例 |
| S3 | 方向校验（用上 `cardinality`） | `base=一端` 用例必须失败 |
| S4 | 扇出检测 | B–A–C 用例返回 `fanout` |
| S5 | SQL 生成（where 下推到源表、多 ref 别名、bridge 不进 SELECT） | SQL 快照测试 |
| S6 | 接入计算层（替换现有 `planWide` 阶段 A） | 端到端 |

---

## 11. 与现有实现的关系

| 现有 | 处置 |
|---|---|
| `wide-plan.ts` `planJoins` | **重写**：星型 BFS → 图上寻路 |
| `wide-plan.ts` `deriveBase` | 保留但**降级为建议**，base 以 IR 为准 + 方向校验 |
| `wide-sql.ts` `buildWideSql` | 改造：`whereExtra` 从宽表级改为**源表级下推** |
| `wide-plan-resolve.ts` `resolvePlan` | 简化：去掉 filters 的宽表语义 |
| `prompt.ts` `buildWidePlanPrompt` | 改为产出 IR（去掉 `complexity` 等计算字段） |
| `cardinality` 字段 | **首次真正用于 SQL 生成** |

---

## 12. 待确认

1. **`multiple_paths` 的判定阈值**：等长路径算歧义，还是长度差 1 以内都算？倾向只拦「等长且不同」。
2. **桥接表是否允许出现在 `w` 的输出列里**：当前设计是「桥接表只进 JOIN、不进 SELECT」。若计算层其实需要桥接表的列，模型应当在 IR 里显式声明它。
3. **`grain` 元信息的消费方**：只进计算层 prompt，还是同时进 trace 供人工审计？
