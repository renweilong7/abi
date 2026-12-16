# 电商场景 · 工具能力测试集

一套**可重复执行**的测试集，用来量出现有 ABI 工具在电商库上的真实水平，并把它变成「改动前 / 改动后」可对比的分数。

被测库：[../README.md](../README.md)（`abi_ecom_test`，16 表 + 视图 + 物化视图）。

---

## 一、怎么跑

```bash
# 1. 准备业务库（约 20 秒）
bash db/ecom/reset.sh

# 2. 准备「评测专用的」平台 schema（默认 eval_ecom；同一 PostgreSQL 实例里的独立 schema，不影响平台 public）
ABI_EVAL_SCHEMA=eval_ecom npx tsx db/ecom/eval/setup.ts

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

> `setup.ts` 每次都会重建 `ABI_EVAL_SCHEMA` 指定的 schema（默认 `eval_ecom`，且拒绝使用 `public`），
> 所以你正在用的 ABI 平台库（`ABI_DB_URL` 下的 `public`）不会被污染。

---

## 二、测试集长什么样

| 层 | 条数 | 判什么 | 需要 LLM |
| --- | --- | --- | --- |
| **tool**（L1） | 45 | 工具输出契约：检索命中、业务口径下发、默认筛选、外键关联、脱敏、闸门、分页 | 否 |
| **ability**（L2） | 12 | 工具给的信息够不够写出正确 SQL（检索 + 口径可读 + 权限自洽） | 否 |
| **e2e**（L3） | 12 | Agent 自由调工具后，**数值**是否对得上基准 | 是 |

### 业务口径（business_definitions）在测试集里怎么断言

口径 = `{ key, name, definition(文本), aliases, keywords, tags, status, version, …, inputs[] }`，
平台**不解析、不执行**它（见 `docs/business-definitions-design.md`）：

- `search_assets` 返回 **`businessDefinitions[]`**（不再有 `metrics[]`），每项带 `inputs[]`
  （`alias / fieldName / tableName / datasourceName / dataType`）。断言一律按 **`businessDefinitions[].name`**
  （「客单价」「销售额」），`key`（`aov` / `gmv`）只是迁移用的稳定标识，人和模型都看不到。
- `keywordMatches[]` 只有 `{ keyword, status, matchedTableCount, matchedDefinitionCount, withheldDefinitionCount }`
  —— 没有 `matchedMetricCount`。
- `browse_catalog` **只浏览表**：没有 `assetType: "metric"`，`totals` 只有 `{ tables }`。口径数量无上界、且只有按关键词检索才有意义，所以不提供「浏览口径」。
- `execute_sql` **不做任何名称替换**：`SELECT sum(销售额)` 原样发给数据库，因列不存在而失败。
  这是既定行为，T20b / T20c 用**反向钉子**钉住它 —— 一旦它们「变绿」（查询成功），说明有人把按名称展开加回来了。
  正确写法是照口径定义里的「计算方式」自己写：`sum(pay_amount)`、`sum(pay_amount)/count(distinct order_id)`。

用例全部写在 [tests.json](tests.json)，每条都带 `why`（为什么这条值得测）和 `golden`（基准答案 / 口径）。
基准数值见 [golden.sql](golden.sql)，可单独执行核对。

### 覆盖的「电商特有」难点

- **口径陷阱**：订单表 7,332 行软删除 + 3,066 行已取消 + 1,812 行已退款。不治理时 `sum(pay_amount)` = **5.92 亿**，正确口径 = **2.86 亿**（2025 年），差 107%。
- **业务口径是文本，不是可执行对象**：模型要读懂 `businessDefinitions[].definition`（含 `SUM / COUNT(DISTINCT)` 这类计算方式）与 `inputs[]` 后自己写 SQL；平台不替它替换名称。
- **比率指标**：退货率、客单价、转化率——分母口径不同答案就不同。
- **扇出**：`fact_traffic` 与 `fact_orders` 不能直接 JOIN。
- **层级维度**：`dim_category` 自关联（level 1/2）。
- **脏数据**：库存快照 44 行负库存。
- **权限矩阵**：admin / analyst（无事实表权限 + 脱敏）/ east（行级只含华东）/ viewer（全空）。

---

## 三、当前实测结果（2026-12-09，业务口径迁移后）

```
L1 工具契约    45 条用例：27 条全绿，18 条失败
L2 充分性      12 条用例： 4 条全绿， 8 条失败
合计           97/131 硬断言通过，另有 16 条软失败（△）
```

> 本轮只在**本地 PG（docker `postgres` / 库 `abi_ecom_test`）**复跑，基线数字来自这次运行。
> 失败用例绝大多数与口径迁移无关（下表「环境侧」）：夹具把 `objects.enabled` 收窄成 3 张表，
> 而很多用例仍假设 18 张表可见。口径相关的绿/红见下面两小节。

> 退出码：有「调用未注册工具」的用例时为 1，其余情况为 0（失败用红字列出，不靠退出码判断）。

### 口径迁移相关的用例（本轮重点）

| 用例 | 结果 | 说明 |
| --- | --- | --- |
| T03 search_assets · 业务口径召回 | ✓ | `businessDefinitions[].name` 命中「客单价」；定义里有「计算方式」；`inputs[]` 非空 |
| T04b 多关键词召回 | ✓ | 同一批关键词下 `businessDefinitions[].name` 命中「客单价」「销售额」 |
| T07 口径全貌（原 browse_catalog 指标视图） | ✓ | 4 条口径全部召回；`inputs[]` 都带 `tableName / fieldName / datasourceName` |
| T05 browse_catalog 冷启动 | ✓ | `totals` 只有 `{ tables }`，`totals.metrics` 不存在；`page.total / totals.tables = 18` 两条依赖可见范围，记为软失败 |
| T20b `SELECT sum(销售额)` | ✓ | 反向钉子：执行期报 `UNKNOWN_COLUMN`（`column "销售额" does not exist`），没有结果行 |
| T20c `SELECT order_status, 销售额 … GROUP BY` | ✓ | 同上，报 `UNKNOWN_COLUMN` |
| A03 客单价 | ✓（口径那条） | 口径「客单价」输入落在 `fact_orders`，定义写明 `SUM / COUNT(DISTINCT)`；跨表 JOIN 那条因 `dim_customer` 不在可问范围而失败 |
| A08 不存在的口径 | ✓ | `keywordMatches(复购率).status=unmatched`，没有编造 |
| T20 默认筛选注入 | ✓ | 裸列 `sum(pay_amount)` 不再被误伤（旧 P1 已随按名称展开下线而消失） |

### 环境侧失败（与本轮口径改造无关，但会拉低总分）

| 用例 | 现象 | 原因 |
| --- | --- | --- |
| T02 / T04 / T06 / T07b / T09–T13 / T22 | 检索 / 目录 / 关联 / 中文别名用例看不到 `dim_*`、`fact_traffic` 等表 | 夹具里只有 fact_orders / fact_order_items / fact_returns 被纳入问数（`objects.enabled`），其余 15 张表不可见；这些用例的期望是按 18 张表写的 |
| T05 `page.total=18`、`totals.tables=18` | 实际 3 | 同上（已标 `optional`，只算软失败） |
| A01 / A04 / A05 / A09 / A11 / A12 | `get_table_relations` / `execute_sql` 报「不在访问范围」 | 同上 |
| A07 / A05 | 0 条硬断言 | 这些用例需要的表（`fact_inventory_snapshot` / `dim_product` …）不可见，runner 没有可机械判定的检查项 |
| T10 / T11 | `name=undefined` / `kind=undefined` | 视图 `v_order_summary`、物化视图 `mv_daily_sales` 不可见，`get_table_detail` 直接报错；这两条**与口径无关，是可见范围决策的代价**（视图没法挂标签，已不在问数范围） |
| T04c | `unmatchedTokens == keywordMatches[status=unmatched].keyword` 判错 | `arrays_equal` 左侧取不到 `[]` 路径（空的 `unmatchedTokens` 形状），与口径无关 |
| T24 | 软失败 | 结果工作区未配置 |

### 这一轮发现的真实缺陷（建议按优先级修）

| # | 用例 | 现象 | 影响 | 定位 |
| --- | --- | --- | --- | --- |
| **P0** | T08d / A12 | `dim_customer.phone/email` 的 mask 规则**根本没生效**：`get_table_detail` 返回 `accessLevel=normal` 且带出 `distinct=200 / min / max / samples`；`SELECT phone FROM dim_customer` 直接返回 **明文手机号**，`maskedColumns=[]` | 🔴 数据泄露 | `buildAccessPlan` 已把 3 条列规则算进 `plan.scope.scopes`，但 `getTableDetail` 用到的 `ctx` 里没有生效范围（`scopeKey=user:…`）。**按 eval 环境推断**（未在真实实例复现）：`buildToolContext` 没有把数据源级 grant 上挂的 scope 并进 ctx；若有数据源「默认范围」，grant 上的 mask 规则会被它顶掉 |
| **P1** | T20b / T20c | 已随「指标 = 可执行派生字段」下线一并解决：原先按名称展开会把裸列误伤（`sum(pay_amount) AS SUM(fact_orders."pay_amount")`），`sum(销售额)` 也被静默改写 | `execute_sql` 现在**不改写 SQL**：裸列不会再被误伤（T20），`sum(销售额)` 稳定地报 `UNKNOWN_COLUMN`（T20b / T20c 反向钉住，见上文 §二） | `src/server/tools/execute-sql.ts` §②.5（注释写明「不要加回来」）；`src/server/fields/expand.ts` 已删除 |

### 软失败（△，不判错）

| 用例 | 原因 |
| --- | --- |
| T24（导出） | 评测库未配置结果工作区（PG），execute_sql 不落盘 → 导出正确地回「已过期被清理」。配 `ABI_WORKSPACE_URL` 后重跑即转硬判定 |
| T12e（扇出） | `fact_order_items → dim_product` 实际是直连边，`growsRows=false`；链式多端的扇出仍是已知设计口径问题 |
| T20 数值 | 依赖当前数据快照，重建数据后会自然变软失败 |
| T05 `page.total=18` / `totals.tables=18` | 依赖扫描结果与 `objects.enabled`；`setup.ts` 第 7 步只把 fact_orders / fact_order_items / fact_returns 纳入问数 |

### 通过的（说明这些能力是靠谱的）

- 业务口径：**「客单价」「销售额」「订单数」「销量」都能按名称召回**，带出定义文本（含计算方式）与完整 `inputs[]`（真实表名 / 列名 / 数据源）。
- 目录：冷启动全景（`totals` 只剩 `{ tables }`，口径不在目录里浏览）、业务域推导、`(未分类)` 口径、复合主键、视图无主键、物化视图 `relkind='m'`、分页 `hasMore` 与域计数一致。
- 拒绝编造：库里没有「复购率」这条口径，`keywordMatches(复购率).status=unmatched`，不硬给候选（A08）。
- 口径不参与 SQL：`SELECT sum(销售额)` / `SELECT 维度, 销售额 … GROUP BY` 都稳定报未知列（T20b / T20c）；而照定义写的 `sum(pay_amount)/count(distinct order_id)` 能正常算出客单价。
- 外键：物理外键自动同步成关联关系；多表子图给出 `direct / path / disconnected` 与推荐根表；所有边都是多→一。
- 闸门：DDL / 多语句 / 系统库都被拦；CTE 套 DELETE 也被拦；显式口径不被二次过滤；中文别名自动修补。
- 问数范围与闸门同口径：夹具里只有 fact_orders / fact_order_items / fact_returns 被纳入问数，所以带 `dim_channel` 等维表的 JOIN 会被闸门以「未授权的表」拒绝（T20c 因此改用 fact_orders 自身的维度列）。
- 权限：analyst 看不到任何 `fact_*`；east 的非华东客户行数被行级规则压成 0；viewer 一张表看不到；没授权的用户 `list_datasources` 返回 0 个库。
- 可发现性：`probe_column_values` 下线后，低基数列（`order_status`）的取样值仍能从 `get_table_detail` 的列 stats 拿到。

## 四、文件

| 文件 | 作用 |
| --- | --- |
| `setup.ts` | 把 [registry.json](registry.json) 里的数据源 / 默认筛选 / 字段标签 / 数据范围 / 授权 / 业务口径 / 术语写进**评测专用**平台库，并调真实 `scanDatasource()` 扫描。业务口径用 `createDefinition()` 建：`definition` 是给人 / 给模型读的文本（含「计算方式」），`inputs` 只绑定原生字段。`run.ts` 启动时会先 `migrate()`，库是旧 schema 也不会整轮报错 |
| `check-env.ts` | 环境体检，9 条前提逐条打勾；不通过就不要看后面的分数 |
| `registry.json` | 治理资产定义（数据源连接、默认筛选谓词、打标签的字段、行/列规则、授权、业务口径（`metrics.items[].formula` 是写进定义的「计算方式」文本）、术语） |
| `tests.json` | **测试集本体**：45 条 tool + 12 条 ability + 12 条 e2e，每条带 why 与 golden |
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
2. 期望值写进 `expect`，**不要**在 runner 里写 if 分支——runner 只认 `kind`：`value / gte / topk_contains / hint / pk_exact / all_edges_many_to_one / path_tables / fanout_loads / no_direction_violation / tool_error / sql_error / blocked / blocked_or_error / default_filter_reported / number_close / every_where / every_input_resolved / absent`。
   - `tool_error`：**调用**就被拒（闸门 / 权限 / 未知工具）；`sql_error`：调用成功但 `data.status="error"`（执行期报错，如列不存在）。两者不可混用。
   - 口径断言用 `businessDefinitions[].name`；`every_input_resolved` 检查每条 `inputs[]` 都带齐 `tableName / fieldName / datasourceName`。
3. 依赖当前数据取值的断言标 `"optional": true`，重建数据后自然变成软失败，不会把 CI 搞红。
4. 新写的数值题，先在 `abi_ecom_test` 上把 SQL 跑一遍，把真实结果填进 `golden`，并把 SQL 追加到 `golden.sql`。
