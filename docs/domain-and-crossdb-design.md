# 业务域与跨库问数 · 设计与落地

> **状态**：第一阶段、第三阶段已实现（2026-12-08）；第二阶段（按域检索）未实施。
> 本文描述**当前代码**，未实施的部分在对应小节里显式标出。
> 涉及代码：`govern/field-assets.ts`、`db/schema.ts`（`domains` / `objects` / `semantic_relations`）、
> `tools/list-datasources.ts`、`tools/execute-sql.ts`、`govern/join-check.ts`、`api/domains/route.ts`、
> `(console)/domains/`。

---

## 0. 要解决的问题

Agent 拿到「有哪些数据源」之后，下一句往往是「这些库里哪些跟我要问的业务有关」。
没有域这一层时，它只能拿业务关键词去撞检索，命中率取决于词表覆盖度。

设计是一条**渐进漏斗**：

```
定域定库    list_datasources（含域地图）
    ↓
按域召回    search_assets(domains=[...], query="子问题")     ← 未实施
    ↓
取契约      get_table_detail / get_table_relations
    ↓
各自下推    execute_sql(datasource_A) → run_1、execute_sql(datasource_B) → run_2
    ↓
联邦合并    execute_sql(datasourceId="workspace") JOIN run_1、run_2
```

每一层都只回答一个问题，且**下一层需要的信息恰好是上一层给出的**。

---

## 1. 第一阶段：域地图

### 1.1 域是什么

**域是表级的检索导航单元**，回答「这张表属于哪个业务领域」。

| 维度 | 业务域 |
| --- | --- |
| 作用对象 | **表**（`objects.domainId`） |
| 基数 | 一张表**至多一个**（覆盖见 §1.4） |
| 存储 | `domains` 表；`objects.domain_id` 指向它 |
| 给谁用 | 域地图（`list_datasources.domains[]`）、`browse_catalog` 的域计数 |

与**字段标签**（`field_tags`）是两件正交的事：

| | 字段标签 | 业务域 |
| --- | --- | --- |
| 对象 | 字段 | 表 |
| 回答 | 这个字段是什么业务含义（如「边界信息」） | 这张表属于哪个业务领域 |
| 基数 | 多对多 | 一表一域 |
| 用于 | 检索打分 | 导航 |

两者**没有任何引用关系**。

### 1.2 为什么域要独立成实体（而不是寄生在标签上）

历史上域经历了两代，都失败了，记在这里避免再犯：

**① `objects.domain` 存字符串**
扫描期自动写（`guessDomain`）。写入入口关闭后只剩残留值，而 `search_assets` /
`browse_catalog` 仍在直读它，于是同一个问题下**召回工具说「能源能耗」、浏览工具说「公有数据」**。
已被删除（`dropObjectsDomain`）。

**② 「字段标签的 domain 并集」（`field_tags.domain`）**
域寄生在标签上、由字段反推。实测数据里 **8/9 的标签 domain 就等于自己的名字**
（`domain:trade` / 销售交易 / 销售交易），纯冗余；而且推导出的是**多值**：

- 「这个域有哪些表」答不出来，只能反过来说「这张表在哪些域里」
- 域地图里同一张表被数多次，各域计数之和大于表总数

**现在的做法**：域独立成 `domains` 表，承载 `name` / `description` / `coreEntities`；
表级**直接指定**（`objects.domainId`）。`field_tags.domain` 已删除。

### 1.3 `description` 要写边界

`domains.description` 是域地图里对模型最有价值的一段文字，应当写清**边界**：

> 负责退款、退货申请、质检与逆向物流；**【不含】**正向支付下单与广告投放明细

负向定义和正向定义同等重要——模型最容易犯的错是把相邻域的数据算进来。
没有说明的域对模型几乎无用（它只看到一个名字），所以管理页会把「未写说明的域」标黄。
AI ��据此判断「这个问题是否落在本域」，再决定要不要在这个域里检索。

### 1.4 一张表只能有一个域吗

**是**。表级单值（`objects.domainId`，空串 = 未归类 / 跟随库，见 §1.5）。

跨域的表（如订单表同时服务“交易”与“财务”）的处理方式：

1. **库级默认域**覆盖大多数情况（§1.5）——大表群按库归到主域，一次配置
2. 个别跨域的表单独覆盖成主域
3. 另一侧仍需被检索到时，靠 `search_assets` 的关键词兜底（域只是导航，不是硬隔离）

> **为什么不做多值**：多值会让「这个域有哪些表」再次答不出来，且域地图计数重叠
> ——这正是 ② 那一代失败的原因。真要表达「同时相关」，应该用关键词 / 别名，
> 而不是让归属变成多值。

### 1.5 库级默认域与动态继承

给数据源设一个默认域（`datasources.defaultDomainId`），库里没单独指定域的表自动跟随。

```
objects.domainId 非空  →  用它（显式覆盖，库改了也不动）
objects.domainId 为空  →  跟随 datasources.defaultDomainId
```

**继承是动态的，不是快照**——这一点是刻意的：

- 若给库设域时把值**批量写进** `objects.domainId`，「跟随」就变成「此刻的快照」：
  之后新扫描进来的表不会自动归；改库的默认域也不会带着已继承的表一起变
- 现在只改数据源上的一个字段、读取时回退：**新表自动归、改库即全变、覆盖的不受影响**

读取统一走 `govern/field-assets.ts` 的 `domainByObject()`（唯一的域读取入口，内部已处理继承）。
需要区分「自己指定」还是「跟随库」时用 `resolveObjectDomain()`，它返回
`source: "explicit" | "inherited" | "none"`。

实测（eval 库）：

| 操作 | 域地图 |
| --- | --- |
| 库无默认域 | 3 张全部未归类 |
| 库设「销售交易」 | 销售交易 3（全部继承） |
| `fact_returns` 单独改「财务结算」 | 销售交易 2 + 财务结算 1 |
| **库改「客户主数据」** | 客户主数据 2（跟随变了）+ **财务结算 1（覆盖没变）** |

### 1.6 工具输出

`list_datasources` 在物理数据源之外返回域地图：

```jsonc
{
  "datasources": [ /* 物理库，见 mcp-tools-design.md §T1 */ ],
  "domains": [
    {
      "domainId": "dom_trade",
      "key": "trade",
      "name": "销售交易",
      "description": "订单、成交、售后等交易类数据；【不含】商品主数据与客户主数据",
      "coreEntities": ["订单", "订单明细", "退货单"],
      "datasources": [
        { "datasourceId": "ds_xxx", "datasourceName": "电商库(PostgreSQL)", "accessibleTableCount": 3 }
      ]
    }
  ],
  "unclassifiedTableCount": 0
}
```

**口径约束（重要）**：地图只统计**能问**的表（有授权 ∩ 纳入问数），
与 `datasources[].askableTableCount` 完全一致。地图里出现的域都必须能直接往下查——
否则模型会按地图去找一个实际查不到的域，白跑一轮。

只列「有表可问」的域：空域对导航没有价值，只占上下文。

管理页的表数则按**全部表**统计（治理视角：这个域治理到什么程度）。
两者刻意不同，不要混用。

### 1.7 管理界面

| 位置 | 作用 |
| --- | --- |
| `/domains`（导航「数据治理 → 业务域」） | 建域、写说明与核心实体、**设置每个库的默认域** |
| 元数据页 → 表级配置 → 业务域 | 单表指定域；下拉的空值是「跟随库（当前：xxx）」 |
| `/tags`（标签管理） | 字段标签；**已完全不涉及域** |

API：`/api/domains`

```
GET  域列表（带每域表数、未归类计数、各库默认域）
POST { action: "create" | "update" | "delete" | "assign" | "assign_bulk" | "set_datasource_default" }
```

删除域时会把该域下的表**清成未归类**（不给 `domainId` 留悬空值）。

### 1.8 迁移

- `CREATE TABLE domains` + 写入 8 个基线域（`DOMAIN_SEEDS`，说明为空，待补全）
- `ALTER TABLE objects ADD COLUMN domain_id`
- `ALTER TABLE datasources ADD COLUMN default_domain_id`
- `DROP INDEX field_tags_domain_idx` + `ALTER TABLE field_tags DROP COLUMN domain`
- `dropLegacyDomainTags()`：删除 `key LIKE 'domain:%'` 的遗留标签，
  **但先检查是否有字段在用**（被挂过的跳过，删标签等于抹掉字段的业务标注）
- 旧域**数据不迁移**：旧值只是基线词表的回响，不是真实治理结论

---

## 2. 第二阶段：按域检索（❌ 未实施）

> 当前 `search_assets` 只支持单值 `datasourceId`，**不支持按域过滤**。
> 也就是说域地图给了导航，但导航完还用不上——这是当前最大的功能缺口。

### 2.1 入参升级

```typescript
{
  query: string;
  domains?: string[];        // 新增：按域过滤（域 id 或 key）
  datasourceIds?: string[];  // 由单值 datasourceId 升级为数组，保留单值兼容
  topK?: number;
}
```

### 2.2 技巧 A：引导模型按域拆子查询并发调用

问题：「上月抖音投放带来的订单里，各品类退货率是多少？」涉及 3 个域。

与其用一句长 query 混合搜 3 个域，更好的方式是**同一轮并发调用 3 次**：

```
search_assets(domains=["mkt_ads"],    query="抖音 投放")
search_assets(domains=["trade_order"], query="订单 品类")
search_assets(domains=["aftersales"],  query="退货率")
```

每个域只匹配自己的高频核心词，信噪比更高。

> **落地方式**：这条应当写进**系统提示词 / 工具描述**，而不是靠工具实现。

### 2.3 技巧 B：分域保底配额（有保留意见）

若模型确实一次传了多个 `domains` 且 `topK=10`，服务端不直接混排取全局 Top 10，
而是按域均分保底配额后再按总分排序。

> **保留意见**：配额会破坏「相关度」的唯一性。假设域 A 有 9 张高相关表、
> 域 B 只有 1 张无关表，保底 3~4 条会让 B 的无关表挤进结果，反而成为噪音。
>
> **更稳的做法**：不截断到 topK，而是在结果里标注域归属让模型自己判断；
> 或保留全局排序、但保证**每个域至少 1 条**（避免整个域消失），而不是保底 3~4 条。

### 2.4 未归类 / 跨域兜底

真实治理总有长尾表没归域。工具提示里要留退路：

> 在指定 `domains` 下检索后若 `unmatchedTokens` 很多或核心实体没搜到，
> 去掉 `domains` 限制全局兜底搜一次。

`list_datasources.unclassifiedTableCount` 就是给模型判断「要不要兜底」的信号。

---

## 3. 第三阶段：跨库闭环（✅ 已实施）

跨库 JOIN 物理上不存在（PG 连不到 MySQL），只能在结果工作区里「分别查询 + 合并」。
但**关联键是治理事实**，不能交给模型自己猜——否则 `order_no` 连到 `order_id`
这类语义错误既不会被发现，还会得到一份「看起来合理」的错误答案。

三件事共同构成闭包，缺一不可。

### 3.1 结果血统 `query_runs.sourceTables`

记录每条结果**实际读到的物理源表**。

- 物理数据源：SQL 里抽出的 FROM 表 ∩ 本次可见清单（只记真实存在的物理表）
- 工作区：**继承上游 run 的 `sourceTables` 取并集（传递闭包）**，
  多层合并也不会丢最初的物理表

`query_runs.source_tables` **只落库、不通过 `list_query_runs` 回传给模型**：
它服务于平台内部（工作区 JOIN 治理校验把 `run_cache.<runId>` 翻译回物理表），
而模型侧血统由后台自动继承——模型只要写 `abi://<run_x>`，不需要、也搬不动这层信息。
工作区 SQL 里只有 `abi://run_x` 不影响模型：要重算就按 `inputSql` 重跑，
要追数据来源就沿 `sourceRunIds` 往回看。

### 3.2 工作区 JOIN 也有治理校验

改造前的不对称（危险来源）：

```
同库   orders JOIN refunds → 查治理关系 → 键不一致会 warning  ✅
工作区 run_1 JOIN run_2   → byName 里没有 run_1 → 静默跳过    ⚠️
                            warnings 是空数组，模型以为「已通过」
```

而跨库 / 多步 JOIN 恰恰**只能在工作区做**——最需要校验的场景反而全裸。

现在 `JoinGovernance` 提供可选的 `resolve(raw) → 表名[]`：
工作区用它把 `run_cache.<runId>` 翻译回血统里的物理表，再查关联图。

- 一个 runId 可能对应多张表：取第一张作「别名→表名」的代表（键提取靠单值映射），
  其余表仍参与成对校验——不漏表，也不伪造结论
- 血统缺失时（升级前的老结果）**明说「未做治理校验」**，不静默通过

实测：同库/工作区 × 正确键/错误键 四种组合全部符合预期。

### 3.3 跨库关联双端数据源

`semantic_relations` 的 `datasourceId` 拆成对称的
`leftDatasourceId` / `rightDatasourceId`，跨库关系成为合法配置。

**为什么是对称双端而不是「归属库 + 可选另一端」**：
一条边天然有两个端点。只记归属库时，跨库关系会出现「挂在左库上、从右库看进去看不见」
的不对称，查询必须区分主端/从端。两端各记一个后，查询条件统一为「任一端命中」。

配套约束：

- **跨库关系必须显式传 `cardinality`**：没有物理约束兜底，1:N 当成 1:1 就是静默翻倍
- 跨库关系**禁止 `declare_lookup`**（维度退化要在同一条 SQL 里 JOIN，跨库做不到）

迁移：`RENAME COLUMN datasource_id → left_datasource_id`（保留数据与索引），
回填 `right = left`（老数据全是同库），再 DROP 旧列。

多库场景的两个缺陷也一并修了：

- **同名表冲突**：两个库都有 `orders` 时，裸表名会合并成同一节点，
  跨库边被误判为自关联而跳过。改为多库时用「库.表」限定名（单库仍用裸表名，
  否则 `keysBetween` 的前缀匹配会失效）
- **列名提取**：`toOrderedPairs` 用 `split(".")[1]`，在限定名下取到的是表名而非列名，
  导致**正确键也报 `key_mismatch`**。改为取最后一段

### 3.4 为什么域里不需要 `commonJoinKeys`（重要决策）

最初的方案在域上放了 `commonJoinKeys`（如 `["order_no", "user_id"]`）。

**决定不做**，理由：

1. 工作区合并**不需要预判关联键**——模型在第 ③ 步写 SQL 时可以自己决定按什么键 JOIN
2. 真正的**校验**靠 3.3 的跨库关联配置，那是显式的治理事实
3. 域再放一份关联键，就成了第二个真相（`objects.domain` 被删的同类问题）

如果确实想给模型方向提示，应当写在域的 `description` 里（自然语言），
而不是结构化字段——避免它被误以为是校验依据。

---

## 4. 剩余待办

| 项 | 说明 |
| --- | --- |
| `search_assets` 支持 `domains[]` / `datasourceIds[]` | 第二阶段，见 §2.1 |
| 系统提示词加入「按域拆子查询」的引导 | §2.2 |
| 未归类兜底提示 | §2.4 |
| 域说明的补全 | 8 个基线域目前 `description` 为空，需治理人员按业务填写 |
| `normalizeError` 透传原始异常 | 与本设计无关，但仍在（会把 SQL 泄漏给模型） |
