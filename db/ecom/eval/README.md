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

## 三、当前实测结果（2026-12-04）

```
L1 工具契约    36 条用例：33 条全绿，3 条失败（见下）
L2 充分性      12 条用例：11 条全绿，1 条失败（A12）
合计           106/113 硬断言通过，另有 5 条软失败（△）
```

> 退出码：有「调用未注册工具」的用例时为 1，其余情况为 0（失败用红字列出，不靠退出码判断）。

### 这一轮发现的真实缺陷（建议按优先级修）

| # | 用例 | 现象 | 影响 | 定位 |
| --- | --- | --- | --- | --- |
| **P0** | T08d / A12 | `dim_customer.phone/email` 的 mask 规则**根本没生效**：`get_table_detail` 返回 `accessLevel=normal` 且带出 `distinct=200 / min / max / samples`；`SELECT phone FROM dim_customer` 直接返回 **明文手机号**，`maskedColumns=[]` | 🔴 数据泄露 | `buildAccessPlan` 已把 3 条列规则算进 `plan.scope.scopes`，但 `getTableDetail` 用到的 `ctx` 里没有生效范围（`scopeKey=user:…`）。**按 eval 环境推断**（未在真实实例复现）：`buildToolContext` 没有把数据源级 grant 上挂的 scope 并进 ctx；若有数据源「默认范围」，grant 上的 mask 规则会被它顶掉 |
| **P1** | T20 / T20b / T20c | 裸列被指标展开逻辑误伤：`SELECT sum(pay_amount) FROM fact_orders` → `sum(pay_amount) AS SUM(fact_orders."pay_amount")`；`sum(销售额)` 则变成 `sum("销售额") AS SUM(...)` —— 两者都直接语法错误 | 🔴 任何「直接聚合某列/某指标」的问数都会失败，L2 的 A01/A03 也落不了地 | `src/server/fields/expand.ts` 的裸名识别：`AS x` 里的 x、以及聚合函数参数里的列名都被当成指标名替换 |

### 软失败（△，不判错）

| 用例 | 原因 |
| --- | --- |
| T24（导出） | 评测库未配置结果工作区（PG），execute_sql 不落盘 → 导出正确地回「已过期被清理」。配 `ABI_WORKSPACE_URL` 后重跑即转硬判定 |
| T12e（扇出） | `fact_order_items → dim_product` 实际是直连边，`growsRows=false`；链式多端的扇出仍是已知设计口径问题 |
| T20/T20b 数值、T20c 行数 | 依赖当前数据快照，重建数据后会自然变软失败 |

### 通过的（说明这些能力是靠谱的）

- 检索：退货/销售额/客单价/库存/类目等中文业务词都能命中所属表；**没编造**不存在的「复购率」指标，还回了未命中片段。
- 目录：冷启动全景（18 表 / 4 指标）、业务域推导、`(未分类)` 口径、复合主键、视图无主键、物化视图 `relkind='m'`、分页 `hasMore` 与域计数一致。
- 外键：物理外键自动同步成关联关系；多表子图给出 `direct / path / disconnected` 与推荐根表；所有边都是多→一。
- 闸门：DDL / 多语句 / 系统库都被拦；CTE 套 DELETE 也被拦；显式口径不被二次过滤；中文别名自动修补。
- 权限：analyst 看不到任何 `fact_*`；east 的非华东客户行数被行级规则压成 0；viewer 一张表看不到；没授权的用户 `list_datasources` 返回 0 个库。
- 可发现性：`probe_column_values` 下线后，低基数列（`order_status`）的取样值仍能从 `get_table_detail` 的列 stats 拿到。

## 四、文件

| 文件 | 作用 |
| --- | --- |
| `setup.ts` | 把 [registry.json](registry.json) 里的数据源 / 默认筛选 / 字段标签 / 数据范围 / 授权 / 指标 / 术语写进**评测专用**平台库，并调真实 `scanDatasource()` 扫描。`run.ts` 启动时会先 `migrate()`，库是旧 schema 也不会整轮报错 |
| `check-env.ts` | 环境体检，9 条前提逐条打勾；不通过就不要看后面的分数 |
| `registry.json` | 治理资产定义（数据源连接、默认筛选谓词、打标签的字段、行/列规则、授权、指标、术语） |
| `tests.json` | **测试集本体**：28 条 tool + 12 条 ability + 12 条 e2e，每条带 why 与 golden |
| `run.ts` | L1 + L2 运行器（无 LLM），支持 `--layer / --id / -v / --json`；用例引用了未注册工具时判 ✗ 并以退出码 1 结束 |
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
