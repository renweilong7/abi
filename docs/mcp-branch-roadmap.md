# MCP 分支迭代方案：先清理，再逐工具强化

> **分支**：`refactor/deepseek/agent-mcp`（HEAD `0c7deed`）
> **状态**：方案稿，待确认后实施
> **日期**：2026-12-01
> **定位**：本文是 `docs/mcp-tools-design.md` 的**续篇**——那份文档定义「工具长什么样」，
> 本文定义「接下来按什么顺序把它做干净、做强」。
> **约束**：本方案**不改动** `feat/ask-pipeline-simplify` 已合入的内容，所有改动都发生在当前分支。
> **分工**：本文只处理**正确性 / 安全 / 协议**；「工具输出的信噪比」「检索、上下文、记忆、AI 治理」
> 在 [agent-intelligence-roadmap.md](agent-intelligence-roadmap.md)，两者并行不冲突。

---

## 0. 基线与审计方法

| 项 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 0 错误 |
| `npm test`（13 个脚本串行） | 全部通过：95 / 45 / 55 / 24 / 14 / 7 / 23 / 8 / 43 / 16 / 37 / 11 / 15 |
| 工作区 | 干净，无未提交改动 |
| `main..HEAD` | 23 个提交，145 个文件，+32,348 / −5,174 |
| `feat/ask-pipeline-simplify` 与 HEAD | **线性祖先**（feat 的 21 个提交已全部在本分支内，没有分叉） |

本方案基于三份并行只读审计（工具实现 / 技术债与死代码 / MCP 协议合规）+ 一次人工复核。
**凡是审计结论与代码不符的地方，本文以复核结果为准**，并在文末 §7 列出被推翻或修正的结论。

---

## 1. 总体判断

一句话：**工具层设计是对的，执行力也不差；问题集中在「旧管线残留」「结果集语义」「协议细节」三件事上，而不是要重新设计工具。**

具体来说：

1. **设计可以保留。** 9 个工具按「决策意图 / 安全边界」拆分（`mcp-tools-design.md` §2 的 SRP 原则）是成立的，
   与生态实践一致，**不建议再拆或合并**。接下来的工作是「打磨」而不是「重做」。
2. **最大的债务是旧管线。** `src/server/semantic/` 下约 6,150 行代码已经没有生产调用方，
   连带 7 个测试脚本、2 份文档、1 个 VS Code 调试配置和 README 的 API 表都还停在旧架构上。
   这部分不清理，后面每改一次工具都要绕开一堆死代码，而且「测试全绿」是**假绿灯**。
3. **最影响体验的缺陷在结果链路，不在生成链路。** 三个驱动里只有 ClickHouse 真正遵守 `maxRows`，
   MySQL / PostgreSQL / SQLite 会把结果全量读进内存；`hasMore` 的判定逻辑让「100 行之外的数据」翻不到；
   `guard` 的 `LIMIT` 检测会被子查询里的 LIMIT 骗过。大数据源上这是**真实的稳定性风险**。
4. **MCP 协议层是「能用但不规范」**：版本协商回落值、GET 先鉴权、缺 `annotations` 三处，
   任意一条都会让「一键接入外部 Agent」这件事出现意外行为。
5. **没有一件事需要停下来做大重构。** 清理和强化可以并行推进，且每一步都能独立验收。

---

## 2. 阶段规划

四个阶段，顺序不可调换（后面的阶段依赖前面的产物）：

```
阶段 A · 清理（不改变行为）      →  一步到位把"死代码 + 假绿灯 + 文档漂移"删干净
阶段 B · 工具强化（改变行为）    →  逐工具补正确性 / 安全 / 语义
阶段 C · 协议与接入（对外能力）  →  MCP 合规、annotations、stdio、一键接入
阶段 D · 质量闸门（防止回潮）    →  协议层测试、L2 评测、knip、CI
```

每阶段的完成以 §6 的验收门槛为准。**阶段 A 与 C 的前三条（C1/C2/C3）互不依赖，可以并行。**

---

## 3. 阶段 A · 清理：先把现状处理干净

> 目标：删除约 **6,150 行**死代码，让 `npm test` 只测活着的代码，让文档与代码一致。
> 原则：**先搬后删**——生产代码用到的那部分逻辑必须先搬到新位置，再删旧文件。

### A-1 搬迁（必须第一步做）

当前有 10 个文件被生产代码引用，但它们住在「旧管线目录」里，会和死代码一起被误删：

| 现在的位置 | 依赖方 | 建议新位置 |
| --- | --- | --- |
| `semantic/guard.ts` | `tools/execute-sql.ts`、`api/catalog/[id]/route.ts` | `src/server/sql/guard.ts` |
| `semantic/sql-fixup.ts` | `tools/execute-sql.ts` | `src/server/sql/fixup.ts` |
| `semantic/sql-retry.ts` | `tools/execute-sql.ts` | `src/server/sql/retry.ts` |
| `semantic/qualify-tables.ts` | `tools/execute-sql.ts` | `src/server/sql/qualify.ts` |
| `semantic/lexicon.ts` | `tools/search-assets.ts` | `src/server/search/lexicon.ts` |
| `semantic/wide-plan/graph.ts` | `tools/check-join-path.ts` | `src/server/graph/graph.ts` |
| `semantic/wide-plan/ir.ts` | `tools/check-join-path.ts` | `src/server/graph/ir.ts` |
| `semantic/wide-plan/lookup.ts` | `tools/check-join-path.ts` | `src/server/graph/lookup.ts` |

搬迁方式：**只改 import 路径，不改代码内容**（保持 `git blame` 可读），单独一个提交，`npm test` 必须仍全绿。

### A-2 删除清单

| # | 内容 | 行数 | 依据 |
| --- | --- | --- | --- |
| A2-1 | `semantic/ask.ts` | 2,382 | 生产零引用；`/api/ask` 已在 `0c7deed` 删除 |
| A2-2 | `semantic/{clarify,intent,prompt,retrieve,stage2,trace,trace-types}.ts` | 1,901 | 仅被 `ask.ts` 及其测试引用 |
| A2-3 | `semantic/wide-plan/{index,sql}.ts` | 705 | 仅被 `ask.ts` / 宽表 SQL 生成引用，新架构不再生成宽表 SQL |
| A2-4 | `semantic/samples.ts` | 21 | 全仓零引用（示例问题已内联到 `chat/page.tsx`） |
| A2-5 | `llm/tasks.ts` | 103 | 仅被 `ask.ts`、`intent.ts` 引用；新链路走 Pi SDK |
| A2-6 | `catalog/schemas.ts` | 92 | `listLibraries` / `listTables` 全仓零引用 |
| A2-7 | `app/api/agent/route.ts` | 117 | 前端零调用（UI 走 `/api/conversations/turn`） |
| A2-8 | `app/api/history/route.ts`、`app/api/lookup/metrics/route.ts` | 76 | 前端零调用 |
| A2-9 | `scripts/debug-ask.ts` + `.vscode/launch.json` 对应 config | ~130 | 调试链路末端已死 |
| A2-10 | `scripts/test-{clarify,wide-plan,wide-cases,tasks,timeline}.ts` | ~2,500 | 随对应模块删除；`test-timeline.ts` 已崩溃且不在 `test` 链路里 |
| A2-11 | 约 40 个零引用导出（见审计明细） | ~150 | `getTurn`、`ok()`、`ApiError`、`listModels`、`withDriver` 等 |
| **合计** | | **≈ 6,150** | 单文件最大 `ask.ts`（2,382 行） |

> **A2-10 的例外**：`test-wide-plan.ts` / `test-wide-cases.ts` 里关于
> `assemble()` / `detectFanout()` 的用例是纯函数测试，**删除前先把与 `check_join_path` 相关的断言移植到 `scripts/test-check-join-path.ts`**，
> 否则 `check_join_path` 会变成零覆盖。这是本阶段唯一不能"直接删"的部分。

### A-3 安全与配置清理

| # | 问题 | 处理 |
| --- | --- | --- |
| A3-1 | `public/__boot.html` 是一个被 git 跟踪的页面，内容为**用演示管理员口令自动登录**（`admin@abi.local/admin123`），任何人访问 `/__boot.html` 都能获得管理员会话 | **立即删除**，并在提交信息里说明原因 |
| A3-2 | `crypto.ts` 的 `ABI_SECRET` 缺失时回落到硬编码默认值 | 改为 fail-fast：生产环境（`NODE_ENV=production`）缺失直接启动失败 |
| A3-3 | `.env.example` 缺 `ABI_MCP_TOKEN`、`ABI_LLM_MAX_TOKENS`、`OPENAI_*` | 补齐并注明用途 |
| A3-4 | `data/`、`.gitignore` | 已经正确，不动 |

### A-4 测试链路重建

`npm test` 目前串 13 个脚本，其中 5 个随本阶段删除。重建后的 `test` 脚本应只包含：

```
test.ts（裁掉旧管线断言后）· test-tools.ts · test-default-filter.ts（裁掉 prompt/宽表断言）
test-conversations.ts · test-tokens.ts · test-task-stream.ts · test-qualify.ts
test-retry.ts · test-settings.ts + 新增 test-mcp-server.ts / test-check-join-path.ts
```

同时修掉审计发现的**假绿灯**：`test.ts` 里 tag 加分的那条断言用的是与实现相同的常量表达式，永远为真——
改为引用 `tools/search-assets.ts` 的真实常量。

### A-5 文档与 README 校正

| 位置 | 现状 | 修正 |
| --- | --- | --- |
| `README.md:234` | 把 `POST /api/ask` 列为问数主入口 | 改为 `/api/conversations/turn` + `/api/mcp` |
| `README.md:189,209,218` | 仍写 `ask/` 目录与旧问数主流程 | 按新目录重写第 3 节 |
| `mcp-tools-design.md:1163` | 「任务台走 `/api/tasks`」 | 实际是 `/api/conversations/turn`，且**没有** `/api/tasks` 路由 |
| `docs/ask-data-flow.md`、`docs/ask-flow-current.md` | 描述已删除的 `/api/ask` | 已移入 `docs/archive/`（不随仓库公开） |
| `mcp-tools-design.md` §10 | L1/L3/L4 状态过期 | 按 §7 复核结果重写 |

---

## 4. 阶段 B · 逐工具强化

> 目标：每个工具达到「输出足以让 Agent 无歧义地写对下一步」。
> 按 **P0 必修 / P1 建议 / P2 可选** 分为三档，每档内按工具顺序。

### 4.0 跨工具的共性问题（先修，收益最大）

| 编号 | 问题 | 影响 | 修法 |
| --- | --- | --- | --- |
| **X1** | **驱动不遵守 `maxRows`**：只有 ClickHouse 设了 `max_result_rows`，MySQL（`connectors/index.ts:374-381`）、PostgreSQL（`:526-537`）、SQLite（`:629`）都是无上限 `query()` | 千万行表上一次问数就可能把进程内存打满；MySQL/PG 上 `maxRows` 是摆设 | 驱动层统一施加行数上界（见 B-8-1） |
| **X2** | **`guard` 的 LIMIT 检测可被绕过**：`guard.ts:157` 用 `/\blimit\s+\d+/i.test(bare)`，子查询里的 LIMIT 也会命中 | `SELECT ... WHERE id IN (SELECT id FROM t LIMIT 10)` 外层不加 LIMIT，MySQL/PG 上无兜底 | 改为只在**顶层查询块**判断 |
| **X3** | **数据源不存在时报 `internal`**：`get_table_detail` 等工具先 `ctx.driver()`，抛裸 `Error` 被注册器归一为内部错误 | Agent 无法区分「环境错」与「参数错」，会盲目重试 | 抽 `assertDatasource(ctx, id)`，统一返回 `not_found` |
| **X4** | **`missing` 表与「表名打错」不可区分**：所有工具都 `eq(objects.missing, 0)` 过滤 | Agent 反复猜表名 | 查不到时再无条件查一次，命中则明确提示「源端已删除」 |
| **X5** | **审计动作恒为 `mcp.*`**：`context-builder.ts:68` 不区分来源 | 内置 Agent 与外部 MCP 混在一起，无法做用量与越权分析 | 改为 `mcp.*` / `agent.*` |

### 4.1 T1 `list_datasources`

| 优先级 | 问题 | 修法 | 状态 |
| --- | --- | --- | --- |
| P0 | 每个数据源串行查一次 `objects` + 一次 `semantic_tables`，N 个数据源 = 3N 次往返 | 全部数据源各查一次后在内存按 `datasourceId` 分组 | ✅ 已修（`refactor/list-datasources-upgrade`） |
| P1 | `accessibleTableCount` 的文档口径写「certified=1」，实现是「missing=0 且有授权」 | 保留实现口径并修正文档：认证是资产质量等级，与能否访问无关 | ✅ 已修 |
| P1 | **`semanticTableCount` 与 `askableTableCount` 赋的是同一个表达式，值恒等**；且 `visible` 不含 recall 过滤，注释与实现相反 | 删除 `semanticTableCount`，只保留 `askableTableCount` 作为「能问」的唯一口径 | ✅ 已修 |
| P1 | **零可问表的库仍然返回**（如 18 张表全未纳入问数），Agent 会去问然后被拒 | 只列 `askableTableCount ≥ 1` 的库；例外仅为「管理员 + 库里一张表都没有」 | ✅ 已修 |
| P1 | ~~`status` 字段无写入方，恒为 `unknown`~~ | **判断有误**：实际有三个写入方（扫描成功/失败、连接测试），真实数据都是 `ok`。真正的问题是 `ok` **不表示元数据新鲜**（连接测试成功也会写回 ok） | ✅ 已改为返回 `lastScanAt` / `lastTestedAt`，让模型自己判断新鲜度 |
| P2 | ~~`dialectOf` 对未知类型默认返回 `sqlite`~~ | `type` 已并入 `dialect`（二者 3/4 相同，纯冗余），`dialectOf` 改为穷举并抛错，不再静默兜底 | ✅ 已修 |
| — | `type` 与 `dialect` 重复 | 合并为单个 `dialect`（含入参） | ✅ 已修 |
| — | **缺域地图**：只回答「有哪些库」，没回答「这些库跟我问的业务是什么关系」 | `list_datasources` 返回 `domains[]` + `unclassifiedTableCount` | ✅ 已做，见 [domain-and-crossdb-design.md](domain-and-crossdb-design.md) |

### 4.2 T2 `search_assets`

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| P0 | `semanticTerms`（`search-assets.ts:192`）与 `fieldTags`（`:121`）**全表无 where 查询** | 加 `datasourceId` 过滤，字段标签加 `enabled=1` |
| P1 | `t.targetRef.split(".")[0]`（`:202`）假定两段式 `objectId.column`，治理侧若存三段式就永远匹配不上 | 改为前缀匹配，同时兼容 `objectId.col` 与 `schema.table.col` |
| P1 | `freeFragments` 只把 `exact` 命中标记为已用（`:424`），部分命中被误报为「未命中」 | `partial` 命中也要标记，降低 `unmatchedTokens` 噪声 |
| P2 | 匹配到的列固定返回 5 条，与内部 `TOP_FIELD_HITS=4` 不一致 | 统一为常量 |
| P2 | `tableRefByTerm`（`:193/207`）疑似死变量 | 确认后删除 |

### 4.2b T2b `browse_catalog`（新增 · 浏览模态）

> 定位见 `mcp-tools-design.md` §2.1：**浏览 vs 搜索**。解决「无关键词冷启动 / 全景浏览」，
> 即「系统里有哪些数据可查」「销售域有哪些核心表」「已认证的指标有哪些」。

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| P1 | 指标「涉及哪些表」用输入字段**直接**解析（`browse-catalog.ts` 的 `metricAssets`），父子指标（派生字段输入指向派生字段）时少算表 → 跨表指标可能漏掉业务域 | 与 T2 一起改：给 `resolveNativeInputs` 补派生→派生的递归，之后两边都改用它 |
| P1 | T2 与 T2b 的可见范围已收敛到 `access-scope.ts`，但 **T6/T7 仍各自算一次**（T5 已改调） | 全部改调 `loadVisibleScope`，保证「能看哪些表」全库一个答案 |
| P1 | `search_assets` 改为走 `loadVisibleScope` 后**不再返回 `missing=1` 的表**（此前会返回，Agent 据此写 SQL 会在源库报「表不存在」）。这是更正，但属于行为变化：若下游依赖「搜得到但查不到」，需要在 `search_assets` 里显式提示「N 张表已在源端删除」 | 与 X4 一起做：查不到时明确提示「源端已删除」，而不是静默消失 |
| ✅ | ~~浏览结果里 `domain` 只给并集的第一个（`domains[0]`），Agent 看不到该表的其它业务域~~ | **已不适用**：域已改为表级单值（`objects.domainId`），一张表至多一个域，不存在「其它业务域」。见 [domain-and-crossdb-design.md](domain-and-crossdb-design.md) |
| P2 | `assetType="metric"` 只列派生字段，不含旧 `metrics` 表（零行） | 旧指标模型整体下线（`get_metric_definition` 已移除）时一并删除旧表读取 |
| P2 | `(未分类)` 是魔法字符串 | 若外部 Agent 需要，改成 `domain: null` 表示未分类 |

### 4.3 T3 `get_table_detail`

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| **P0** | **`defaultFilter` 来源分裂**：T3 只读 `objects.default_filter`（`:132`），T7 优先读 `semanticTables.config.defaultFilters`（`probe-column-values.ts:106-114`）——**同一张表，两个工具给 Agent 不同的默认筛选**，而执行期改写只认其中一份 | 统一为一个 `resolveDefaultFilter()` 共用函数，输出加 `defaultFilterSource` 字段 |
| P1 | 数据源不存在时抛裸 `Error` → `internal` | 见 X3 |
| P1 | 表被标记 missing 时只返回 not_found，不解释原因 | 见 X4 |
| P2 | masked 列仍返回 `comment` / `displayName` / `aliases`，PII 列的注释可能含敏感信息 | mask 列同时置空 `comment`，并加 `maskReason` |
| P2 | `kind` 字段没有枚举校验；`dialectHints` 对 mysql / sqlite 提示不完整 | 补 Zod enum 与方言要点 |

### 4.4 T4 `get_metric_definition`（已移除）

工具已下线，本节问题随之关闭：口径改由 `search_assets` 的 `metrics[]` 下发（见 `docs/mcp-tools-design.md` §T4）。
遗留需跟进的是**下游引用**：

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| P1 | ~~`db/ecom/eval/run.ts` 的 L2 用例仍在调 `get_metric_definition`，注册表里没有 → 整个 L2 层直接抛 `未知工具` 崩溃~~ | ✅ 已改用 `search_assets` 校验口径（归属表 + 聚合方式 vs `registry.json`） |
| P2 | `docs/semantic-assets-concept.md`、`docs/field-entity-design.md` 里仍按「保留该工具」描述 | 下一次文档整理时统一（历史设计记录，保留决策上下文） |

### 4.5 T5 `get_table_relations`

> **已重构（关联子图版）**：入参从「单表 + 中心表 BFS」改为 `tables: []`，输出改为
> `tables / components / edges / pairs / bridgeTables / hiddenNeighbors`。下面三条已随重构修掉，保留记录。

| 优先级 | 问题 | 状态 |
| --- | --- | --- |
| P1 | `onSql` 恒以左表为 `l`，但返回的 `other` 可能是任一端——Agent 直接拼会**把表挂反** | ✅ 已修：占位符改为 `m`（多端）/ `o`（一端），并删掉会混淆的 `other` / `hops` |
| P2 | 解析结果在循环内重复 parse，无缓存 | ✅ 已修：构图阶段一次性解析 |
| P2 | `cardinality` 无枚举校验 | ✅ 已修：脏值归为 `many_to_one` |
| — | 可见范围各自算一次（第 4.2 节 P1） | ✅ T5 已改调 `loadVisibleScope`；T6/T7 仍待办 |

| 优先级 | 新问题 | 修法 |
| --- | --- | --- |
| P2 | 关联表按数据源全量取回后在内存构图（与旧版一致） | 图规模上千时按 `left_table_id IN (...)` 收窄，但那样会丢掉「经中转表」的路径，需配合多轮查询 |

### 4.6 T6 `check_join_path`

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| **P0** | **`forbidden` 错误直接列出被拒表名**（`check-join-path.ts:104-108`），与 T5「只给数量不泄露表名」的策略自相矛盾 | 改为「有 N 张表不在访问范围内」，指向 `list_datasources` |
| P1 | refs 的 `columns: []`（`:150-151`）使 `planLookups` 的 `usedCols` 恒空，**`autoExpandedColumns` 永远为空**（`:256-258`） | 用该表的 enabled 列名填充 refs |
| P1 | 同一物理表出现两次时，`refFor` 造出的 `table_2` 没有任何边，必然 unreachable（`:140-144` → `:171-183`） | 显式拒绝重复表并给出可执行建议（「同一张表出现两次请拆成两次查询」），而不是让 Agent 反复试 |
| P2 | `aliasFor` 用小写表名做 key（`:236`），同 schema 重名表会冲突 | key 改为 `objectId` |
| P2 | `multiple_paths` 的 suggestions 是英文路径串，未走中文建议表 | 统一 |

### 4.7 T7 `probe_column_values`

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| **P0** | `filter` 用字符串拼接，**只转义单引号**（`:121-122`）；MySQL 默认配置下反斜杠可逃逸 | 优先改为参数化；短期先双重转义反斜杠 |
| P1 | mask 判定在行级规则之前（`:86-88`），同时命中时返回「受行级约束」，泄露了「该列被行级过滤」这一事实 | MASK 优先判定 |
| P1 | `totalDistinct` **无条件跑第二次全表 COUNT(DISTINCT)**（`:140-149`），无 LIMIT 保护 | 仅在行数达到 limit 时执行，并加超时兜底 |
| P2 | `totalDistinct` 失败时静默 `catch {}`，Agent 无法区分超时与无值 | 返回 `totalDistinctError` 字符串 |

### 4.8 T8 `execute_sql`（最需要强化）

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| **P0** | **`hasMore` 语义错误**：`inline = rows.slice(0,100)`、`hasMore = rows.length > 100`（`:205-212`）——当 `maxRows <= 100` 时恒为 false，但缓存里还有数据；且 `totalRows` 实为「已取回行数」 | `hasMore = fetched >= maxRows \|\| fetched > INLINE_ROWS`；`totalRows` 改名 `fetchedRows`，如需真总数另用 `count(*)` 辅助查询 |
| **P0** | **两种库结果规模不一致**（X1）：无 `maxRows` 的库会全量读回，再被 slice 到 100 行——用户看不到，但内存是真的吃了 | 驱动层施加硬上界 |
| **P0** | 写 `query_runs` 时成功路径未 `catch`（`:190`），写库失败会把**成功查询改判为 error** 并重复记一条 | 两条写入都 `.catch(() => {})` |
| P1 | guard 的 `blockedColumns` 只含 `enabled=0`（`:101-110`），`columnRules.deny` 只靠后续改写正则拦截 | 把 deny 列并入 guard，让拦截发生在任何改写之前 |
| P1 | `withTimeout` 超时后底层查询仍在跑（`:169-173` 与驱动不联动） | `Driver.execute` 增加 `signal`，超时真正中止 |
| P1 | `shouldRetryExecution(message, 0, 2)` 的 attempt 恒为 0，与旧管线语义不同（`:220`） | 改用清晰的错误分类函数，不传假 attempt |
| P2 | `limitAppended` 靠在 SQL 里搜「自动追加」中文（`:146`） | `guardSql` 返回结构化字段 |
| P2 | `sanitizeInput` 对嵌套数组 `JSON.stringify` 截断 500 字，`joinHints` 审计不可复盘 | 数组记录元素个数 + 完整内容放 detail |

### 4.9 T9 `read_query_result`

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| P1 | `expired` 复用 `not_found` 错误码，Agent 无法区分「重跑」与「不存在」 | `ToolErrorCode` 增加 `expired`，附 `retryAfterMs` |
| P2 | 「LRU」实为按创建时间淘汰，不更新访问时间（`result-cache.ts:38-42`） | 命中时刷新访问时间 |
| P2 | `offset` 越界时静默返回空数组 | 返回 `invalid_input` 或 `clampedOffset` |
| P2 | 结果缓存在进程内 Map，多实例部署必然失效 | 记为**已知限制**，在 README 部署章节明示；后续换共享存储 |

### 4.10 MCP 端点安全（与工具同等重要）

| 优先级 | 问题 | 修法 |
| --- | --- | --- |
| **P0** | `/api/mcp` 鉴权后**不校验 `ask:use`**（`api/mcp/route.ts:19-20` 的 `POST` 只调 `authenticate`），而页面 `chat/page.tsx:25`、`settings/tokens/page.tsx:16` 都要求该权限；`/api/agent:35` 也有 `requirePermission("ask:use")` | 在 `authenticate` 之后补 `ask:use` 校验，无权限 403 |

---

## 5. 阶段 C · 协议与接入

> 目标：让「Claude Code / Codex / Cursor 一键接入」真的能一键成功。

| 编号 | 优先级 | 问题 | 修法 |
| --- | --- | --- | --- |
| **C1** | **P0** | **版本协商回落值错误**：`server.ts:126` 在客户端版本不认识时回落到 `PROTOCOL_VERSIONS[0]`（即我们最新的 `2025-06-18`）；规范要求回落到**客户端也支持的最新版本** | 改为「双方都支持的最新版」，并把 `2024-10-07` 加入支持列表（对齐 SDK `SUPPORTED_PROTOCOL_VERSIONS`：`2025-11-25 / 2025-06-18 / 2025-03-26 / 2024-11-05 / 2024-10-07`） |
| **C2** | **P0** | stdio 传输只认会话 token（`mcp-stdio.ts:34` 用 `loadUserByToken`），**不支持 PAT**，而文档与 HTTP 端点都以 PAT 为主推 | stdio 改为复用 `authenticate()`，PAT 与会话 token 都认 |
| **C3** | **P0** | 9 个工具**全部没有 `annotations`**；按规范缺省 `destructiveHint=true`，客户端会把只读工具当成危险操作 | 每个工具补 `title` + `readOnlyHint` + `destructiveHint` + `idempotentHint` + `openWorldHint` |
| C4 | P1 | GET 请求**先鉴权再返回 405**（`route.ts:50-53`） | 405 判断移到鉴权之前（客户端拿 401 会误触发 OAuth 流程，拿 405 才是安全路径） |
| C5 | P1 | 已返回 `structuredContent` 但未声明 `outputSchema` | 成对补上；注意错误路径的结构也必须符合（`isError=true` 时多数客户端跳过校验，但别赌） |
| C6 | P1 | `WWW-Authenticate` 缺 `error` 字段；401 借用了 `-32001`（该码在 SDK 里是 `RequestTimeout`） | 改用标准表达 |
| C7 | P1 | `notifications/cancelled` 被静默忽略 | 接入 `AbortController`（参数名是 `requestId`） |
| C8 | P2 | 未提供 SSE 流式响应（默认 JSON 亦可工作，但 `progress` 没有通道） | 视需要补「单条消息即结束」的流 |
| C9 | P2 | 无 Origin 校验（防 DNS rebinding） | Bearer 已是主防线，作为纵深防御补白名单 |

**关于鉴权演进**：现阶段（企业内部 Agent 场景）**PAT 完全够用，不建议现在做 OAuth**。
规范上「自定义 header 传 token」是生态常见做法。建议在 P1 阶段给 PAT 加**能力范围**（`data:read` / `sql:execute`），
再往后若要对第三方客户端开放，再补 Protected Resource Metadata 端点，最终与 PAT 长期共存。
**硬前提**：结果缓存换成共享存储之前，不要做多实例部署。

---

## 6. 阶段 D · 质量闸门（防止回潮）

| # | 内容 | 验收标准 |
| --- | --- | --- |
| D-1 | **协议层测试**（当前零覆盖） | 新增 `scripts/test-mcp-server.ts`：`initialize` 版本协商（含未知版本回落）、`tools/list` 的 annotations 与 schema 合法性、`tools/call` 的 `isError` 分支、通知回 202、未知方法回 `-32601`、非法 JSON-RPC 回 `-32600` |
| D-2 | **鉴权测试**（当前零覆盖） | MCP 端点：无 token / 伪造 PAT / 过期 / 吊销 / 用户停用 / 缺 `ask:use` 六条路径全部覆盖 |
| D-3 | **`check_join_path` 单测** | 从现有 `test-wide-plan` 移植 assemble / fanout 用例 |
| D-4 | **L2 充分性评测**（§12.6 遗留） | 用真实「山西」数据源（131 表 / 1,746 列）标注 30–50 个典型问题，断言「只用工具输出能否写出正确 SQL」；这是目前最大缺口 |
| D-5 | **死代码检查** | 引入 `knip` 到 `npm run`，把这次人工发现的 ~40 个零引用导出固化成 CI 检查 |
| D-6 | **权限越权测试** | 24 个 API 路由中「非管理员访问应 403」的系统化覆盖（当前只有会话越权有测） |
| D-7 | **审计断言** | `logAudit` 有 44 处调用点，至少覆盖「敏感变更必落审计」 |
| D-8 | **运行时约束** | 加 `engines` 字段与 `.nvmrc`；引入最小 CI（typecheck + test） |

---

## 7. 实施顺序与验收

| 步骤 | 内容 | 风险 | 验收 |
| --- | --- | --- | --- |
| 1 | A-3-1 删 `public/__boot.html` | 无 | 文件不存在，`npm run build` 通过 |
| 2 | A-1 搬迁 8 个文件（只改 import） | 低 | `tsc` 0 错误，`npm test` 全绿 |
| 3 | A-2 删除死代码 + A-4 重建测试链路 | 中 | `npm test` 全绿且**总断言数下降**（因为删掉的是旧管线断言）；`git diff --stat` 净删 ≈ 6,000 行 |
| 4 | A-5 文档校正 | 无 | README 的 API 表与 `src/app/api` 实际路由一一对应 |
| 5 | C1 / C2 / C3 / 4.10-P0 | 低 | D-1、D-2 测试通过 |
| 6 | X1 / X2 / T8-P0（结果链路） | 中 | 新增用例：子查询带 LIMIT 时外层仍补；MySQL 驱动返回值 ≤ maxRows |
| 7 | 其余 P0（T3 defaultFilter 统一、T6 表名泄露、T7 转义） | 中 | 对应单测 |
| 8 | P1 批量 | 低 | — |
| 9 | D-1 ~ D-7 质量闸门 | 低 | CI 全绿 |

**每一步一个提交，提交信息说明「为什么」；任意一步失败都可以单独回退，不影响其他步骤。**

---

## 8. 本方案对审计结论的修正（以代码为准）

写方案时逐条复核了审计结论，以下是**被推翻或修正**的部分，实施时不要照抄审计原文：

| 审计说法 | 复核结果 | 证据 |
| --- | --- | --- |
| 「`execute_sql` 失败时未设置 `isError`」 | **不成立**，已正确设置 | `mcp/server.ts:183` `isError: true` |
| 「`check_join_path` 与 wide-plan 的复用关系不清 / 需要重新设计」 | **不需要重新设计**，`assemble()` / `detectFanout()` / `planLookups()` 三个原语是同一套代码，只需补 refs 的列信息 | `check-join-path.ts:19-21` |
| 「9 个工具 schema 有折叠问题」 | **不成立**，9 个 schema 根都是 `object`，无 `$defs/$ref/anyOf`，质量良好 | 审计实测 5,087 字节 |
| 「需要立刻上 OAuth」 | **不建议**，PAT 满足当前场景；OAuth 放到第三方开放之后 | `mcp/auth.ts` 实现完整，缺的只是 PRM 端点 |
| 「`/api/history` 可以删」 | **先降级**：它与 `admin/settings` 的审计视图有重叠，但删之前要确认没有外部集成在用 | `history/page.tsx` 走 server component 直查库 |
| 「本分支与 `feat/ask-pipeline-simplify` 互斥」 | **表述过时**：feat 已是本分支的祖先，三者是线性关系；真正的风险是回退到 `main` | `git merge-base --is-ancestor` 返回真 |

---

## 9. 不做的事（明确排除）

1. **不重新设计工具边界**——T1–T9 的拆分是对的，保持；T2b `browse_catalog` 是按同一原则（浏览 vs 搜索）新增，**不**并进 T2。
2. **不回退到旧管线**——`ask.ts` 直接删，不保留开关。
3. **不在本阶段做多实例部署**——先解决结果缓存共享存储。
4. **不引入新的语义层格式（YAML/dbt）**——那是后续独立课题，与本轮清理无关。
5. **不做 OAuth**——本阶段只做 PAT 的能力收窄。
6. **不动 `data/abi.db`**——真实治理数据（131 表 / 1,746 列 / 4 术语 / 10 关联）是后续 L2 评测的资产。

---

## 10. 待你确认的三个决策点

1. **删除力度**：按 A-2 全删（净删约 6,150 行），还是只删 `ask.ts` 及直接死链（约 2,382 + 1,901 行），其余保留？
2. **`/api/agent` 与 `/api/history`**：审计建议删，但两者都可能是你留的外部集成入口——删还是保留并标注？
3. **L2 评测集**：用现在库里的「山西」真实数据（131 表）来做，还是另建一套演示库做（避免真实业务数据进测试）？
