# 电商场景 · 工具能力测试集

一套**可重复执行**的测试集，用来量出现有 ABI 工具在电商库上的真实水平，并把它变成「改动前 / 改动后」可对比的分数。

被测库：[../README.md](../README.md)（`abi_ecom_test`，16 表 + 视图 + 物化视图）。

---

## 一、怎么跑

```bash
# 1. 准备业务库（约 20 秒）
bash db/ecom/reset.sh

# 2. 准备「评测专用的」平台库（data/eval/ecom-ability.db，不影响 data/abi.db）
npx tsx db/ecom/eval/setup.ts

# 3. 体检：确认治理配置真的生效（默认筛选/脱敏/行级/权限）
npx tsx db/ecom/eval/check-env.ts

# 4. 跑 L1 + L2（不需要模型）
npx tsx db/ecom/eval/run.ts
npx tsx db/ecom/eval/run.ts --layer tool      # 只跑工具契约
npx tsx db/ecom/eval/run.ts --id T20 -v       # 单条 + 打印工具原始输出
npx tsx db/ecom/eval/run.ts --json            # 机器可读，便于 CI/对比

# 5. L3 端到端（需要模型）
npx tsx db/ecom/eval/run-e2e.ts --only E01,E03 --base https://api.deepseek.com/v1 --key sk-xxx --model deepseek-chat
```

> `setup.ts` 每次都会重建 `data/eval/ecom-ability.db`（有护栏：只允许落在 `data/eval/` 下），
> 所以你正在用的 ABI（`data/abi.db`）不会被污染。

---

## 二、测试集长什么样

| 层 | 条数 | 判什么 | 需要 LLM |
| --- | --- | --- | --- |
| **tool**（L1） | 25 | 工具输出契约：检索命中、默认筛选、外键关联、脱敏、闸门、分页 | 否 |
| **ability**（L2） | 12 | 工具给的信息够不够写出正确 SQL（检索 + 口径契约 + 权限自洽） | 否 |
| **e2e**（L3） | 12 | Agent 自由调工具后，**数值**是否对得上基准 | 是 |

用例全部写在 [tests.json](tests.json)，每条都带 `why`（为什么这条值得测）和 `golden`（基准答案 / 口径）。
基准数值见 [golden.sql](golden.sql)，可单独执行核对。

### 覆盖的「电商特有」难点

- **口径陷阱**：订单表 7,332 行软删除 + 3,066 行已取消 + 1,812 行已退款。不治理时 `sum(pay_amount)` = **5.92 亿**，正确口径 = **2.86 亿**（2025 年），差 107%。
- **比率指标**：退货率、客单价、转化率——分母口径不同答案就不同。
- **扇出**：`fact_traffic` 与 `fact_orders` 不能直接 JOIN。
- **层级维度**：`dim_category` 自关联（level 1/2）。
- **脏数据**：库存快照 44 行负库存。
- **权限矩阵**：admin / analyst（无事实表权限 + 脱敏）/ east（行级只含华东）/ viewer（全空）。

---

## 三、当前实测结果（2026-12-02）

```
L1 工具契约    41/45 硬断言通过（4 条失败 = 下面 3 个真实问题 + T14 的软失败）
L2 充分性      29/29 硬断言通过
合计           70/74 硬断言，另有 4 条软失败（△）
```

> 注：L1 里 T15/T16/T20 判失败、T14 判软失败，是本测试集**有意**留下的失败信号，
> 不是环境没配好——环境体检 `check-env.ts` 是 9/9 全绿。

### 通过的（说明工具这部分是靠谱的）

- 检索：退货/销售额/客单价/库存/类目等中文业务词都能命中所属表；**没编造**不存在的「复购率」指标，还回了未命中片段 `复购,购率`。
- 目录：冷启动全景（18 表 / 4 指标 / 2 术语）、业务域推导、`(未分类)` 口径、复合主键、视图无主键、物化视图 `relkind='m'`。
- 外键：21 条物理外键自动同步成关联关系；多跳路径（订单→客户→大区）判定正确、无方向错误。
- 闸门：DDL / 多语句 / 系统库都被拦；CTE 套 DELETE 也被拦。
- 权限：analyst 看不到任何 `fact_*`；east 的非华东客户行数被行级规则压成 0；viewer 一张表看不到。

### 发现的真实问题（建议按优先级修）

| # | 用例 | 现象 | 影响 | 定位 |
| --- | --- | --- | --- | --- |
| **1** | T16 | `probe_column_values` 对 **mask 列**（`dim_customer.phone`）直接返回了 **8,000 个明文手机号** | 🔴 数据泄露。代码注释写着「mask 也不能给」，但实现没生效 | `src/server/tools/probe-column-values.ts` 的列级规则判定 |
| **2** | T20 | `sum(pay_amount)` 被展开成 `sum(pay_amount) AS SUM(fact_orders."pay_amount")`，执行**语法错误**，任何「直接聚合一个指标列」的问数都失败 | 🔴 基础聚合全挂 | `src/server/fields/expand.ts` 的 `findBareOccurrences` 没排除「聚合函数参数里的裸列名」 |
| **3** | T15 | 表上有默认筛选时，`probe_column_values` 把 `已取消 / 已退款 / 待付款` 一起过滤掉了（只剩 3 个值），Agent 据此会以为这些状态不存在 | 🟠 值探测和「这张表有哪些值」这两件事冲突 | `probe-column-values.ts` 对默认筛选的处理 |
| **4** | T14 | `fact_order_items` join `fact_orders` 再 join `dim_product` 不报扇出；但 `sum(item_amount)` 实际会翻倍（本数据集约 ×2） | 🟠 会静默出错的数字 | `src/server/graph/graph.ts` 的 `detectFanout` 只认「同接一端表」的分叉，不认链式多端 |

另有 2 条软失败（数据相关，非缺陷）：

- `A03/A09` 的 `get_metric_definition` 查不到指标——它读的是历史的 `metrics` 表，而指标中心现在以「派生字段」（`fields` 表）为准；`search_assets` / `browse_catalog` 能正常召回这 4 个指标。**属于两套指标存储没打通**，建议统一。
- `T20` 的数值断言依赖当前数据快照，重建后会计为软失败而不是判错。

### 顺带发现（测试集本身覆盖到、可作后续用例）

- 平台管理员（`isAdmin`）的访问计划不挂任何 scope，只有「数据源默认范围」对管理员生效；按 `grant.scopeId` 挂的脱敏规则对 admin **无效**（入口：`policy/access.ts` 的 `unrestricted` 分支）。
- 视图 / 物化视图没有物理「列标签」入口，`v_order_summary`、`mv_daily_sales` 永远停留在 `(未分类)`。

---

## 四、文件

| 文件 | 作用 |
| --- | --- |
| `setup.ts` | 把 [registry.json](registry.json) 里的数据源 / 默认筛选 / 字段标签 / 数据范围 / 授权 / 指标 / 术语写进**评测专用**平台库，并调真实 `scanDatasource()` 扫描 |
| `check-env.ts` | 环境体检，9 条前提逐条打勾；不通过就不要看后面的分数 |
| `registry.json` | 治理资产定义（数据源连接、默认筛选谓词、打标签的字段、行/列规则、授权、指标、术语） |
| `tests.json` | **测试集本体**：25 条 tool + 12 条 ability + 12 条 e2e，每条带 why 与 golden |
| `run.ts` | L1 + L2 运行器（无 LLM），支持 `--layer / --id / -v / --json` |
| `run-e2e.ts` | L3 运行器：function-calling 多轮 loop，按 golden 判分 |
| `golden.sql` | 基准答案的 SQL，可直接在 `abi_ecom_test` 上执行核对 |

### 判分规则

- **硬断言**：`pass` / `fail`，计入通过率。
- **软失败（△）**：依赖当前数据快照的数值、或对「口径」的主观判断；只提示，不判错。
- e2e：数字相对误差 ≤2%（金额/计数）/ ≤3%（行级）；凡是答成「未治理的口径」即使数字合理也判失败（`trap`）。

---

## 五、扩充测试集的约定

1. 每条用例必须有 `id`、`name`、`why`（为什么值得测，不要写「验证一下」）。
2. 期望值写进 `expect`，**不要**在 runner 里写 if 分支——runner 只认 `kind`：`value / gte / topk_contains / hint / pk_exact / all_edges_many_to_one / path_tables / fanout_loads / no_direction_violation / tool_error / blocked / blocked_or_error / default_filter_reported / number_close`。
3. 依赖当前数据取值的断言标 `"optional": true`，重建数据后自然变成软失败，不会把 CI 搞红。
4. 新写的数值题，先在 `abi_ecom_test` 上把 SQL 跑一遍，把真实结果填进 `golden`，并把 SQL 追加到 `golden.sql`。
