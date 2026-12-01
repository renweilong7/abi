# 智能问数流程现状图

> 基于分支 `feat/ask-data-flow-optimization`（起点 `main` @ `6562228`）
> 本文只描述**代码实际行为**，不做优化建议；优化点见文末「观察清单」，逐条对应代码位置。

涉及文件：`src/app/api/ask/route.ts` → `src/server/semantic/{ask,intent,retrieve,prompt,wide-plan,wide-plan-resolve,wide-sql,stage2,sql-fixup,guard,trace}.ts` + `src/server/policy/scope.ts`

---

## 1. 主流程总览

```mermaid
flowchart TD
    A["用户提问 + datasourceId / conversationId"] --> R["POST /api/ask"]
    R --> B{"已有 conversationId？"}
    B -- 是 --> B1["校验归属 · 落库 user message"]
    B -- 否 --> B2["新建 conversation"]
    B1 --> C["ask() 取数据源配置"]
    B2 --> C

    C --> D0["tracer 计时开始"]
    D0 --> D["span auth：数据授权<br/>accessPlanFor → 表级 allow/deny + 行级 scope + 列级规则"]
    D --> E["读完整会话历史（messages 全量，不截断）"]
    E --> F{"resolveLlm()<br/>模型已配置？"}
    F -- 否 --> F1["persistRun(error)<br/>status=error 提示去配置模型"]
    F -- 是 --> G["span recall：retrieveContext<br/>详见 §2"]

    G --> H["span intent：classifyQuestion<br/>详见 §3"]
    H --> I{"intent"}
    I -- "chitchat / meta" --> I1["answerDirectly<br/>详见 §3"]
    I -- "data（含判定失败兜底）" --> J{"召回表数 = 0？"}
    J -- 是 --> J1["status=blocked<br/>提示去申请数据授权"]
    J -- 否 --> K{"候选表 ≥ 2 张？"}
    K -- 否 --> L1
    K -- 是 --> W["planWide 两阶段<br/>详见 §4"]
    W -- 成功 --> L1["spec = 阶段B 产出 + 拼上 WITH w AS(...)"]
    W -- "返回 null / 抛错" --> L2["单阶段：span llm<br/>buildSystemPrompt → chat(json)"]

    L1 --> M["normalizeSpec<br/>从 SELECT 解析输出列，校正 xField/yFields/chart"]
    L2 --> M
    M --> N{"spec.clarify 或 sql 为空？"}
    N -- 是 --> N1["status=clarify<br/>落 assistant message + run(error)"]
    N -- 否 --> O["span fixup：fixChineseIdentifiers<br/>裸中文标识符加反引号"]

    O --> P["span guard：guardSql<br/>详见 §5"]
    P -- 不通过 --> P1["status=blocked<br/>SQL 安全检查未通过"]
    P -- 通过 --> Q["span policy：applyRowRules<br/>顶层注入行级 WHERE + 列级遮蔽"]
    Q -- "命中 deny 列" --> Q1["status=blocked<br/>字段受数据范围保护"]
    Q -- 正常 --> S["span execute：driver.execute<br/>timeout 60s / 外层 65s / maxRows 1000"]

    S -- 异常 --> S1["status=error<br/>无重试、无修复"]
    S -- 成功 --> T["组装 payload：SQL/结果/上下文/权限/图表"]
    T --> U["persistAssistant + persistRun(success)"]
    U --> V["bumpConversation（把本轮表/指标写回会话）<br/>bumpPopularity（召回表热度 +1）"]
    V --> Z["返回 AskResult（含 trace）"]
```

---

## 2. 召回 `retrieveContext`（[retrieve.ts](retrieve.ts)）

```mermaid
flowchart TD
    A["question"] --> B["tokenize：英文整词 + 中文 bigram/trigram"]
    B --> C["significant：去停用词，保留 len ≥ 2"]
    C --> D["读 objects / columns / glossary / semantic_terms / semantic_tables / relations"]
    D --> E["授权过滤 visible<br/>未命中计数写 notes"]
    E --> F["纳入问数过滤 eligible<br/>semantic_tables.enabled = 1"]
    F --> G["指标打分：name×3 / code×1.5 / 同义词×2.4 / 描述×0.8<br/>+ certified 0.6 → 阈值 >2 → top 5"]
    G --> H["术语打分：term×3 / 同义词×2.2 / 定义×0.3<br/>→ 阈值 >2 → top 4"]
    H --> I["表打分：<br/>表名/中文名/注释×1.6（字段命中×0.55）<br/>+ 术语绑定 1.6 / 同义词 2 / certified 0.5<br/>+ 会话 pinned 2.5 / 热度 ≤0.6"]
    I --> J["阈值 >0.8 → 排序 → top 6"]
    J --> K["指标所属表强制补入（可超到 7 张）"]
    K --> L{"选中为空？"}
    L -- 是 --> L1["兜底：热度/认证 top 3"]
    L -- 否 --> M
    L1 --> M["剔除 enabled=0 字段；列级 deny 列直接不展示，mask 列标记"]
    M --> N["semantic_tables.config.showColumns 白名单再收窄<br/>列数上限 40 / 表"]
    N --> O["relations：两端都在候选表内、列数一致才保留"]
    O --> P["返回 RetrievedContext"]
```

---

## 3. 意图分流与直接回答（[intent.ts](intent.ts)）

```mermaid
flowchart TD
    A["question + 最近 4 条历史 + 表名/指标名 hint"] --> B["chat(json, timeout 15s, maxTokens 200)"]
    B --> C{"解析出 data / chitchat / meta？"}
    C -- 是 --> C1["by=model"]
    C -- "解析失败 / 超时 / 未知值" --> D["by=rule 兜底"]
    D --> D1{"纯寒暄正则命中？"}
    D1 -- 是 --> D2["chitchat"]
    D1 -- 否 --> D3["data"]

    C1 --> E{"intent"}
    D2 --> E
    D3 --> E
    E -- data --> F["回到主流程"]
    E -- chitchat --> G["span reply：replyChitchat<br/>timeout 30s，最多 6 条历史 × 200 字"]
    E -- meta --> H["collectPlatformFacts<br/>可见表 + 纳入问数的表 + 指标 + 范围"]
    H --> I["replyMeta：只依据事实清单生成"]
    I -- 模型失败 --> I1["metaTextFromFacts 纯模板兜底"]
    G -- 抛错 --> G1["固定话术兜底"]
    I1 --> J
    G1 --> J
    I --> J["persistAssistant(reply) + persistRun(status=reply)<br/>不计入成功率与失败数"]
    G --> J
```

---

## 4. 两阶段宽表流程 `planWide`（[ask.ts §planWide](ask.ts)）

```mermaid
flowchart TD
    A["候选表 ≥ 2"] --> B["读 semantic_relations（enabled=1）<br/>只留两端都在候选集里的边"]
    B --> C{"边数 = 0？"}
    C -- 是 --> C1["note：无关联关系<br/>返回 null → 单阶段"]
    C -- 否 --> D["deriveBase：找唯一『多』端根<br/>多根取被引用最多 / 成环退化"]
    D --> E["span plan · 阶段 A<br/>buildWidePlanPrompt（= 完整治理上下文 + 只出计划的指令）"]
    E --> F{"模型给了 clarify？"}
    F -- 是 --> F1["返回 clarify → 主流程 status=clarify"]
    F -- 否 --> G["resolvePlan 校验<br/>表/列必须存在 · base 合法 · filters 字段存在"]
    G -- 不通过 --> G1["计划不可用 → 返回 null → 单阶段"]
    G -- 通过 --> H["span wide · buildWideSql<br/>planJoins BFS 找路径 + edgeAsJoin 生成 ON（复合键 + 附加条件）"]
    H -- "链路不连通 / 无输出列" --> H1["拉宽失败 → 返回 null → 单阶段"]
    H -- 成功 --> I["提示词只给 w 的列清单<br/>（指标口径 + 术语照抄）"]
    I --> J["span calc · 阶段 B<br/>模型只写 SELECT ... FROM w"]
    J --> K{"checkStage2Sql<br/>只引用 w？未重定义 w？"}
    K -- 否 --> K1["trace.note(fallback) → 返回 null → 单阶段"]
    K -- 是 --> L["返回 spec + wideSql<br/>主流程 composeFinalSql 拼成 WITH w AS(...) + 阶段B"]
```

> 注意：`resolvePlan` 产出的 `plan.filters` **没有传给 `buildWideSql`**（[ask.ts](ask.ts) 组装时只传了 base/joins/keepColumns，`whereExtra` 为空），结构化过滤条件目前只改窄了宽表列，没有落到 SQL 里。

---

## 5. 安全闸门 `guardSql`（[guard.ts](guard.ts)）

```mermaid
flowchart TD
    A["SQL（已 fixup）"] --> B["去 markdown 围栏 · 去结尾分号"]
    B --> C["stripStrings + 去注释"]
    C --> D{"含分号？"} -- 是 --> X1["拦截：只允许单条"]
    D -- 否 --> E{"以 SELECT / WITH 开头？"} -- 否 --> X2["拦截：只允许 SELECT"]
    E -- 是 --> F{"命中 FORBIDDEN 关键字？"} -- 是 --> X3["拦截：DDL/DML"]
    F -- 否 --> G{"访问系统库？"} -- 是 --> X4["拦截"]
    G -- 否 --> H{"referencedTables 都在 allowedTables 里？<br/>（CTE 名豁免）"}
    H -- 否 --> X5["拦截：未授权表"]
    H -- 是 --> I{"命中被取消勾选的列？"} -- 是 --> X6["拦截：字段未启用"]
    I -- 否 --> J{"已有 LIMIT？"}
    J -- 否 --> J1["追加 LIMIT 1000 → warnings"]
    J -- 是 --> K
    J1 --> K["返回最终 SQL"]
```

> 闸门在 `applyRowRules` **之前**执行，且 `referencedTables` 是正则实现——这正是后面「优化点」要讨论的地基：校验的不是最终执行的 SQL。

---

## 6. 失败与回退矩阵

| 阶段 | 失败形态 | 当前行为 | 用户可见 |
| --- | --- | --- | --- |
| 模型未配置 | — | `error` + 落 run | 提示去配置 |
| 召回 | 0 张表 | `blocked` | 提示申请授权 |
| 意图 | 分类超时/异常 | 规则兜底（几乎都判 data） | 无感知，多一次链路 |
| 两阶段 阶段 A | 模型 JSON 坏 / 计划非法 / 无关联关系 | 返回 null → 单阶段 | notes 里记一行 |
| 两阶段 阶段 B | 引用了原始表 / 未过 checkStage2Sql | 返回 null → **整条链路重跑单阶段（再调一次模型）** | 额外延迟 + token |
| 单阶段 | 模型调用异常 | `error` | 错误信息 |
| 解析 | JSON 无法解析 | `error` | 错误 + 原文 300 字 |
| 澄清 | `clarify` 非空 或 sql 为空 | `clarify` | 澄清话术 |
| 闸门 | 任一规则不通过 | `blocked` | 拦截原因 |
| 权限改写 | 命中 deny 列 | `blocked` | 字段受保护 |
| 执行 | 语法/字段错、超时 | `error` | **无 SQL 修复重试** |
| 执行成功 | 行数 ≥ 1000 | 截断 warning | 已截断 |

---

## 6.5 轨迹里展示什么（输入 / 输出）

每一步 span 都带 **输入** 与 **输出** 两段结构化数据（`TraceOutput`：metrics 指标行 / tables 表格 / sections 文本块），
不再是一串扁平键值对。UI 组件 [span-io.tsx](../src/app/(console)/ask/span-io.tsx) 统一渲染，
「对话」里的折叠面板与「轨迹」页共用它（前者上下堆叠、表格收窄到 5 列，后者左右分栏）。

| 阶段 | 输入 | 输出 |
| --- | --- | --- |
| 授权 `auth` | 用户、数据源 | 授权范围、数据范围 |
| **检索 `recall`** | 问题、数据源、已授权范围、会话沿用；**检索规则 + 规模统计**（可见表 / 纳入问数 / 词条数 / 问题命中次数（整词·部分）/ 命中列数 / TopN） | 入选表 + 置信度；**全部候选表排行**（分数、入选/落选、命中列、**分数构成**：列命中 / 表名 / 业务域 / 认证 / 会话沿用 / 热度、为什么命中）；**每张入选表的命中列**（分数、命中原因、语义类型）与被遮蔽/禁用列；提示 |
| 分流 `intent` | 问题、历史、候选表 | 判定方式、意图、理由、tokens |
| 阶段 A `plan` | 问题、上下文规模、模型、方言；提示词摘要（章节）+ 完整提示词 | 尝试次数、**IR 表**（ref / 表 / 列 / 行过滤）、模型原文；澄清时给澄清问题，失败时给失败码 |
| **拉宽 `wide`** | base、IR 引用表与列、关联图规模 | 参与表 / 输出列 / 桥接表 / JOIN 步数；**寻路决策表**（接入方 → 被接入、连接条件、JOIN 类型、基数、方向多→一/一→多）；**宽表列**（别名 / 来源 / 原列）；粒度与重复计数风险；ON 上的治理条件；拉宽 SQL |
| 阶段 B `calc` | 问题、宽表 schema、完整提示词 | 计算 SQL、模型思路、口径解释、图表类型、tokens |
| 修复 / 闸门 / 权限 / 执行 | — | 修复前后 SQL、闸门放行 SQL、行级过滤与列级遮蔽、结果列清单 |

`.end(summary, output)` 与中途的 `.note() / .table() / .section()` 会**合并**而不是互相覆盖；
只有老字段 `detail` 的历史记录由 `spanOutput()` 归一成 sections 渲染，所以回放老会话不会白屏。

---

## 7. 观察清单（只记录，不含方案）

按代码位置排序，均为通读后可直接验证的事实：

### A. 编排与延迟
1. [ask.ts:157-215](ask.ts) — **召回在意图判定之前**。闲聊/平台问题也要先跑一次全量召回（多条表扫描 + 打分）。
2. [ask.ts:231-236](ask.ts) — 两阶段走完阶段 B 才发现非法（[ask.ts:878-884](ask.ts)），回退后**重新调一次完整模型调用**，最坏一次提问 = 3 次 LLM 调用 + 3 份完整治理上下文 prompt。
3. [ask.ts:231](ask.ts) 的触发条件是 `ctx.tables.length >= 2`，与模型自评的 `complexity` 无关——`complexity` 被解析后**只用于轨迹展示文案**（[ask.ts:841](ask.ts)），不参与任何路由。
4. 单阶段链路**没有任何重试**：执行失败（字段名错、方言函数错）直接返回 error，`guard` 之后的 parse 结果没有二次修复入口。
5. 无流式：`/api/ask` 一次性返回（[route.ts](route.ts)），前端只能等 trace 整体返回，长链路时首字延迟 = 总耗时。

### B. 正确性
6. [ask.ts:871-873](ask.ts) — 阶段 B 的 `buildWideCalcPrompt` **只传了列清单 + 指标口径**，没有传 `w` 的时间维度字段说明、没有传表间语义；而阶段 A 的 prompt 是完整 `buildSystemPrompt`（[prompt.ts:213-244](prompt.ts)），两者上下文不一致。
7. [ask.ts:848-853](ask.ts) — `plan.filters` 未传给 `buildWideSql`，**阶段 A 的过滤条件被丢弃**（第 4 节末尾）。
8. [prompt.ts:199-203](prompt.ts) — `buildUserPrompt` **全量拼接历史**，且助手消息 `content` 存的是 `explanation`/`error`/`title`（[ask.ts:662](ask.ts)），不含上轮 SQL，下一轮模型看不到上轮实际写了什么。
9. [ask.ts:327-339](ask.ts) — 闸门的 `allowedTables` 用的是**召回后的候选表**，不是「用户有权访问的全部表」；模型若引用了授权内但未召回的合法表，会被判「未授权表」拦截。
10. [ask.ts:329-332](ask.ts) — `disabledColumns` 的黑名单是**跨表按列名合并**的（只要任意一张表停用了该列名就全局拦截），可能误伤同名合法列。
11. [scope.ts:136-146](scope.ts) — 列级遮蔽用「SELECT 列清单中第一次出现」的正则替换，`SELECT *` 场景无法遮蔽。
12. [sql-fixup.ts:18-20](sql-fixup.ts) — `quoteFor` 对四种方言都返回反引号；PG 用反引号会报错（当前 PG 仅靠 prompt 里的双引号约定兜）。

### C. 召回质量
13. [retrieve.ts:264-277](retrieve.ts) — 无命中时兜底取「热度/认证 top 3」表，会把问题引向无关表，而不是走澄清。
14. [retrieve.ts:246-257](retrieve.ts) — 同义词/术语命中给固定加分，与问题里实际命中多少无关（`scoreText > 0` 即 `+1.6/+2`）。
15. [retrieve.ts:142-165](retrieve.ts) — `pinned` 只在**会话成功**后由 `bumpConversation` 写入（[ask.ts:708-717](ask.ts)），失败/澄清的轮次不留上下文。
16. [retrieve.ts:352](retrieve.ts) — 列上限 40 是**按 position 截断**，不是按相关度挑列。

### D. 可观测性
17. 单阶段链路没有 `setTwoStage` 之外的「为什么没走两阶段」的结构化原因，只有 `notes` 字符串（[ask.ts:787](ask.ts)、[ask.ts:834](ask.ts)、[ask.ts:857](ask.ts)、[ask.ts:882](ask.ts) 四种）。
18. `Trace.twoStage` 只有一个布尔，无法从 trace 区分「跳过 / 计划非法 / 阶段 B 非法 / 模型异常」四种回退路径。
    （部分缓解：`fallback` 节点 + `plan` 的失败码与「IR 生成尝试」表能看到具体是哪一种；但没有归一的 `fallbackReason` 字段。）
19. 没有按 run 统计的「澄清率 / 闸门拦截率 / 执行错误率 / 回退率」，`query_runs` 有原始字段但没有聚合视图。
20. `bumpPopularity`（[ask.ts:718-722](ask.ts)）对**召回的表**加热度，而不是对**真正被 SQL 用到的表**加，热度会被召回噪声带偏。

---

## 8. 讨论用的问题清单

1. 召回放在意图分流前是否值得？闲聊占比高时它是纯浪费；闲聊占比低时它能帮分类器区分「能查什么」。
2. 回退语义要不要从「重跑单阶段」改成「带错误信息重试同阶段」（省一次全量 prompt）？
3. 单阶段是否应该加一轮「执行失败 → 带错误信息修复」的闭环（现在 `sql-fixup` 只处理中文标识符一个特例）？
4. `complexity` 字段是否应该真正参与路由（simple 走单阶段，complex 才走两阶段）？
5. 闸门的授权基线应该用「候选表」还是「全量可见表」？
6. 列遮蔽 / 行级过滤目前是正则改写，要不要在宽表 CTE 内部完成（确定性、可审计）？
