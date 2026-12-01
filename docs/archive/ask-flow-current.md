# 智能问数完整流程（现状图）

> **口径**：以工作区当前代码（分支 `feat/ask-data-flow-optimization`，含未提交改动）为准，逐行核对后绘制。
> 旧的 [ask-data-flow.md](ask-data-flow.md) 写的是「起点 `main` @ `6562228`」时的形态，**已与实现严重不符**（详见 [§8](#8-与旧文档-ask-data-flowmd-的差异)）。
>
> 判读约定：🟩 绿色 = 成功出口，🟧 橙色 = 需要用户介入（澄清/拦截），🟥 红色 = 失败出口。

---

## 1. 一页看懂

```
                 ┌────────────────────────────── 一次提问最多 6 次模型调用 ───────────────────────────────┐
用户提问 → 授权 → │ 召回 → 分流 → [澄清预判] → [IR 生成 → 引擎拉宽] → (回退) 模型写 SQL → [重试] 再写一次 SQL │ → 后处理 → 执行 → 落库
                 └──────────────────────────────────────────────────────────────────────────────────────────┘
```

四条关键事实（容易被误解的地方）：

| 事实 | 说明 |
| --- | --- |
| **一次提问调 1～6 次模型调用** | 最低 1 次：命中表歧义澄清时只有意图分类。走完整链路通常 2～3 次，最坏 6 次（IR 两轮都失败 + 回退单阶段 + 执行重试）。 |
| **宽表链路只有「阶段 A」，没有阶段 B** | IR → 确定性拉宽引擎 → 宽表即最终结果（`SELECT * FROM w`）。旧的「阶段 B 计算」已从主流程移除。 |
| **澄清发生在调模型之前** | 「用哪张表」的歧义在召回后立刻判断，命中就只花一次意图分类（召回与判定都是本地计算）直接返回澄清卡片。 |
| **执行失败真的会重试（最多 2 轮）** | 可修复的错误会把库报错丢回模型重写；宽表链路则**降级**为模型直写 SQL。 |

---

## 2. 主流程总览

```mermaid
flowchart TD
    A["用户提问<br/>question + datasourceId + conversationId<br/>可选 clarifyAnswer"] --> B["POST /api/ask<br/>鉴权 ask:use · Zod 校验<br/>拼 storedText（含澄清作答）"]
    B --> C["ask()<br/>会话归属校验 / 新建会话 / 取数据源"]
    C --> D{"模型已配置？<br/>resolveLlm()"}
    D -- 否 --> E1["error：提示去模型管理配置"]

    D -- 是 --> F["① auth span 数据授权<br/>accessPlanFor：allow / deny 表级模式<br/>+ 行级 rowRules + 列级 columnRules"]
    F --> G["加载完整会话历史<br/>loadTurnHistory：不截断<br/>助手轮带 SQL / 表 / 口径 / 错误"]
    G --> H{"本轮是澄清续问？<br/>带 clarifyAnswer 且有快照"}
    H -- 是 --> H1["复用会话里的召回快照<br/>★跳过召回 · 30 分钟有效<br/>给用户选中的表 +5 分<br/>（成功轮会覆盖 context，实际只有澄清后立刻作答能命中）"]
    H -- 否 --> H2["② recall span 召回治理上下文<br/>见 §3"]
    H1 --> I
    H2 --> I["③ intent span 意图分流<br/>classifyQuestion（模型 · 15s · 200 token）"]

    I --> J{"意图"}
    J -- chitchat --> K1["④ reply span<br/>replyChitchat"]
    J -- meta --> K2["④ reply span<br/>collectPlatformFacts<br/>→ replyMeta"]
    J -- "data（判定失败也走这里）" --> L

    L{"召回表数 = 0？"} -- 是 --> L1["blocked<br/>无可访问的表"]
    L -- 否 --> M["现查 visibleTables<br/>= 授权内全部未缺失表<br/>（闸门白名单基线）"]
    M --> N{"⑤ 澄清预判<br/>detectTableAmbiguity"}
    N -- "命中且用户尚未作答" --> N1["clarify<br/>存召回快照 · 不调模型<br/>返回澄清卡片"]
    N -- 否 --> O{"候选表 ≥ 2 张？"}

    O -- 否 --> P2["⑥ 单阶段：buildSystemPrompt<br/>+ buildMessageList（完整历史）<br/>chat(json, 120s)"]
    O -- 是 --> P1{"有无启用的关联关系？"}
    P1 -- 无 --> P2
    P1 -- 有 --> P3["⑦ plan span 阶段 A：产出 IR<br/>buildWidePlanPrompt<br/>引擎 runWideEngine<br/>失败带失败码重试 1 次"]
    P3 -- "IR 要求澄清" --> N1
    P3 -- "2 次都失败" --> Q1["trace.note fallback<br/>回退单阶段"] --> P2
    P3 -- ok --> P4["⑧ wide span 引擎确定性拉宽<br/>寻路 · 方向 · 扇出 → 宽表 w<br/>最终 SQL = WITH w AS (...) SELECT * FROM w"]

    P2 --> R["normalizeSpec<br/>从 SELECT 解析输出列，校正 xField / yFields<br/>chart 合法就用模型的，非法才兜底（bar / kpi）<br/>宽表链路固定为明细表"]
    P4 --> R
    R --> S{"spec.clarify 或 sql 为空？"}
    S -- 是 --> S1["clarify<br/>落库 + 结束"]
    S -- 否 --> T["执行循环 最多 2 轮<br/>见 §6"]

    T -- ok --> U["组装 payload<br/>SQL / 结果 / 上下文 / 权限 / 图表"]
    T -- "blocked / denied" --> U1["blocked 直接结束<br/>不重试"]
    T -- "2 轮仍失败" --> U2["error 结束"]

    U --> V["persistAssistant：用户消息 + 助手消息<br/>同一次插入 · seq 相邻<br/>persistRun(status=success) · 记 trace"]
    V --> W["bumpConversation：本轮表 → 会话 pinned<br/>bumpPopularity：召回表热度 +1"]
    W --> X["返回 AskResult（含 trace）"]

    K1 --> Y["persistAssistant + persistRun<br/>status=reply · 不计入成功率"]
    K2 --> Y

    classDef ok fill:#dcfce7,stroke:#16a34a,color:#14532d;
    classDef ask fill:#ffedd5,stroke:#ea580c,color:#7c2d12;
    classDef bad fill:#fee2e2,stroke:#dc2626,color:#7f1d1d;
    classDef ai fill:#e0e7ff,stroke:#4f46e5,color:#312e81;
    class X,V,W ok;
    class N1,S1,U1 ask;
    class E1,L1,U2 bad;
    class I,J,P2,P3,P4 ai;
```

**模型调用计数**（每次调用都是独立的一次 HTTP 请求）：

| 路径 | 模型调用 | 说明 |
| --- | --- | --- |
| 闲聊 / 平台问题 | 2 | 意图分类 + 取回复（平台问题失败还有纯模板兜底，不额外调模型） |
| 表歧义 → 澄清 | **1** | 只有意图分类；召回与澄清判定都是本地计算 |
| 单阶段成功 | 2 | 意图分类 + 生成 SQL |
| 单阶段执行失败后重试成功 | 3 | 意图分类 + 生成 + 重写 |
| 宽表成功（IR 首轮通过） | 3 | 意图分类 + IR + 空计算不做 |
| 宽表成功（IR 重试一次后通过） | 4 | 上面的 + IR 重试 |
| 宽表失败 → 回退单阶段 → 执行失败 → 重试 | 4 / 5 / 6 | IR 首轮通过或重试通过时为 4 / 5；IR 两次都失败（fallback）还要再跑一次单阶段生成，共 6 |

> 注意最后一行：回退到单阶段后 `wide` 已是 `null`，此后的执行失败重试走的是**普通重试**（同一份单阶段 prompt 重写），
> 不再是「宽表降级」分支——降级只在「宽表 SQL 已经生成并执行失败」时发生。

---

## 3. 召回 `retrieveContext`

纯本地计算（读平台 SQLite + 治理资产），**不调模型、不碰数据源**。输出只有「候选表 + 完整列结构 + 分数 + 命中原因」。

```mermaid
flowchart TD
    A["问题 question"] --> B["读目录：objects / columns<br/>glossary / semantic_terms<br/>semantic_tables / metrics / relations"]
    B --> C["授权过滤 visible<br/>tableAllowed(plan)"]
    C --> D["纳入问数过滤 eligible<br/>semantic_tables.enabled = 1"]
    D --> E["建词表（Gazetteer）<br/>只用治理资产里的词，不会产生假实体"]

    E --> E1["表名 1.20 / 中文表名 1.20"]
    E --> E2["列名 1.00 / 列中文名 0.90<br/>别名 0.85 / 关键词 0.50<br/>注释 0.35"]
    E --> E3["字段标签 0.40<br/>标签名与所属业务域都参与"]

    E1 --> F["matchLexicon(question)<br/>最长优先 · 双向匹配<br/>已消费片段不重复计分"]
    E2 --> F
    E3 --> F

    F --> G["列级打分<br/>权重 × 强度（整词 1.0 / 部分 0.45~0.90）<br/>+ 样例值命中 0.80<br/>标签类合计封顶 0.60"]
    G --> H["表级打分<br/>命中列 Top-4 求和<br/>+ 表名命中<br/>+ 业务域命中 0.50<br/>+ 已认证 0.50<br/>+ 会话沿用 2.50<br/>+ 热度 min(流行度/50, 0.60)"]
    H --> I["排序取 TopN<br/>TopN 由系统设置控制，默认 6"]
    I --> J["指标所在表强制入选"]
    J --> K{"入选为空？"}
    K -- 是 --> K1["返回最高分候选<br/>并标记置信度 low"]
    K -- 否 --> L
    K1 --> L["组装表上下文<br/>剔除启用=0 的列<br/>列级 deny 直接不输出<br/>列出 mask 列<br/>命中列在前，其余按 time / id / 其余排序"]
    L --> M["置信度<br/>只看 Top1 与第二名分差<br/>≥30% high / ≥12% medium / 否则 low"]
    M --> N["返回 RetrievedContext<br/>tables + candidates（全量排行）<br/>+ notes + confidence"]

    classDef ok fill:#dcfce7,stroke:#16a34a,color:#14532d;
    class N ok;
```

> 下游模型**只读 `tables`**；`candidates`（含落选表的打分构成）只用于执行轨迹展示。
> 顶层 `relationContext()` 仍在文件里，但主流程已不调用它——关联图改由拉宽引擎自己读全量关系。

---

## 4. 意图分流与直接回答

```mermaid
flowchart TD
    A["question + 最近 4 条历史（每条截 120 字）<br/>+ 前 20 个表名"] --> B["chat(json, 15s, maxTokens 200)"]
    B --> C{"调用成功且 JSON 可解析？"}
    C -- 超时 / 报错 / 坏 JSON --> D["by = rule"]
    C -- 是 --> C0{"normalizeIntent 能归一吗？<br/>容忍中文标签：闲聊/寒暄/平台/元数据/数据/问数"}
    C0 -- 是 --> C1["by = model"]
    C0 -- 否 --> D["by = rule"]
    D --> D1{"纯寒暄正则命中？"}
    D1 -- 是 --> D2["chitchat"]
    D1 -- 否 --> D3["data"]

    C1 --> E{"intent"}
    D2 --> E
    D3 --> E

    E -- data --> F["回到主流程"]
    E -- chitchat --> G["replyChitchat<br/>6 条历史 × 200 字 · 30s · 300 token"]
    E -- meta --> H["collectPlatformFacts<br/>只取当前账号有权访问的元数据"]
    H --> I["replyMeta<br/>只依据事实清单作答 · 30s · 500 token"]
    I -- 模型失败 --> I1["metaTextFromFacts<br/>纯代码模板兜底"]
    G -- 抛错 --> G1["固定话术兜底"]
    I1 --> J
    G1 --> J
    I --> J["persistAssistant<br/>persistRun(status=reply)"]
    G --> J

    class F ok;
    class J ok;
```

**兜底原则**：判不准一律当 `data`——误判成闲聊会让用户查不到数，误判成数据最多多一次澄清。
`meta` 分支只读元数据（表名 / 指标 / 术语数 / 数据范围名），**不返回任何行数据**。

---

## 5. 澄清预判 `detectTableAmbiguity`

```mermaid
flowchart TD
    A["召回结果<br/>confidence + tables(score, hitColumns)"] --> B{"候选表 ≥ 2 张？"}
    B -- 否 --> Z["不澄清，继续"]
    B -- 是 --> C{"置信度 = high？"}
    C -- 是 --> Z
    C -- 否 --> D["剔除问题里已点名的表<br/>表名 / 中文表名出现即视为已指明"]
    D --> E{"剩余 ≥ 2 张？"}
    E -- 否 --> Z
    E -- 是 --> F{"Top1 分数 > 0？"}
    F -- 否 --> Z2["全零分：不是选哪张，而是没找到<br/>交给模型澄清"]
    F -- 是 --> G["近分组：分数 ≥ Top1 × 0.85"]
    G --> H["同构组：去掉前后缀后词干相同<br/>da_x 与 ind_x / x 与 x_third"]
    H --> I{"并集 ≥ 2 张？"}
    I -- 否 --> Z
    I -- 是 --> J{"其中 ≥ 2 张有命中列？"}
    J -- 否 --> Z
    J -- 是 --> K["返回 ClarifyRequest<br/>最多 5 个可点选选项"]

    K --> L["存召回快照到会话<br/>persistAssistant(clarify)<br/>persistRun(status=clarify)<br/>★全程未调模型"]
    L --> M["用户点选 / 补充 → 带着 clarifyAnswer 再来一次"]
    M --> N{"会话里有快照且未过期？<br/>仅「澄清后立刻作答」能满足"}
    N -- 是 --> O["跳过召回，复用快照<br/>选中表 +5 分并标注 ★用户已确认<br/>跳过澄清预判"]
    N -- 否 --> P["正常重新召回"]

    class Z ok;
    class Z2 ask;
    class O ok;
```

> 快照复用想解决两个副作用：① 表名拼回问题会命中「表名」词表项（权重 1.20）把分数虚抬高；
> ② 问题文本变化会让候选集漂移、把用户选过的表挤出 TopN。
>
> ⚠️ **实际只有「澄清轮 → 立刻作答」这一种序列能命中快照**：`bumpConversation()`（[ask.ts:1435](../src/server/semantic/ask.ts)）
> 在成功轮结束时把 `conversations.context` **整体覆盖**成 `{ tableIds }`，会把 `recallSnapshot` 一起抹掉
> （`saveRecallSnapshot` 反而是合并写法）。所以中间只要走过任意一次成功轮次，快照就没了。
> 快照本身只存表与列、不含权限，续问时仍会重新 `accessPlanFor`。

---

## 6. 生成 → 后处理 → 执行（含重试闭环）

主流程里最容易被看漏的一段：**「后处理 + 执行」被包在 2 轮循环里**，第 2 轮会重新生成 SQL 再走一遍完全相同的后处理。

```mermaid
flowchart TD
    A["第 1 轮：待执行 SQL<br/>宽表：WITH w AS (...)<br/>单阶段：模型原始输出"] --> B["§6.1 后处理 postProcess"]
    B -- ok --> C["出库：driver.execute<br/>timeout 60s · 外层 65s · maxRows 1000"]

    C -- 成功 --> D["success<br/>行数 ≥ 1000 则追加截断 warning"]
    C -- 抛错 --> E{"第 2 轮？"}
    E -- 是 --> E1["放弃<br/>error：执行失败（已尝试 2 次）"]
    E -- 否 --> F{"shouldRetryExecution<br/>错误可修复？"}

    F -- "命中 UNFIXABLE 字面量<br/>timeout / 查询超时 / connection refused 等<br/>access denied / memory limit / too many active queries" --> E2["不再重试<br/>error"]
    F -- "未知错误" --> G["默认尝试一次"]
    F -- "命中 FIXABLE 正则（字段名 / 语法 / 类型 / 连接超时以外的库报错）" --> G["让模型带着错误重写"]
    G --> H["regenerate<br/>把库报错原文拼成提示词"]
    H --> I{"当前是宽表链路？"}
    I -- 否 --> J["同一条 system prompt 重写 SQL"]
    I -- 是 --> K["降级：清掉宽表标记<br/>改用模型直写 SQL<br/>宽表 SQL 由引擎生成，重跑 IR 只会得到一样的错"]
    J --> L{"拿到非空 SQL？"}
    K --> L
    L -- 否 --> L1["放弃重试<br/>error"]
    L -- 是 --> M["覆盖 spec.sql 与图表配置<br/>回到第 2 轮重新走后处理"]
    M --> B

    B -- "闸门拦截" --> P1["blocked<br/>SQL 安全检查未通过"]
    B -- "命中 deny 列" --> P2["blocked<br/>字段受数据范围保护"]

    class D ok;
    class P1,P2 ask;
    class E1,E2,L1 bad;
```

> **拦截不重试**：闸门 / 权限拦截是确定性的，错误性质与执行失败不同，重试没有意义。
> **重跑整段而不是打补丁**：SQL 会被补库名、加引号、注入行过滤，在原 SQL 上做局部替换很容易改出新错。

### 6.1 后处理 `postProcess` + 闸门

```mermaid
flowchart TD
    A["SQL"] --> B["① qualify span 表名库限定<br/>裸表名补成 库.表<br/>只补目录里唯一命中的表，找不到或重名不动"]
    B --> C["② fixup span 标识符修复<br/>裸中文标识符加引号<br/>AS 时点 → AS `时点`"]
    C --> D["③ guard span SQL 安全闸门"]

    D --> D1["去 Markdown 围栏 · 去结尾分号<br/>stripStrings 抹掉字符串与注释"]
    D1 --> D2{"还剩分号？"}
    D2 -- 是 --> X1["拦截：只允许单条"]
    D2 -- 否 --> D3{"以 SELECT / WITH 开头？"}
    D3 -- 否 --> X2["拦截：只允许 SELECT"]
    D3 -- 是 --> D4{"命中 DDL / DML 关键字？"}
    D4 -- 是 --> X3["拦截：禁止关键字"]
    D4 -- 否 --> D5{"访问系统库？<br/>system · information_schema · pg_catalog ..."}
    D5 -- 是 --> X4["拦截：系统库"]
    D5 -- 否 --> D6{"引用的表都在白名单里？<br/>CTE 名豁免"}
    D6 -- 否 --> X5["拦截：未授权的表"]
    D6 -- 是 --> D7{"命中未启用字段？"}
    D7 -- 是 --> X6["拦截：字段未启用"]
    D7 -- 否 --> D8{"已有 LIMIT？"}
    D8 -- 否 --> D9["追加 LIMIT 1000"]
    D8 -- 是 --> E
    D9 --> E["④ policy span 行级 / 列级"]

    E --> E1["行级：按列分组<br/>同列多规则取并集<br/>不同列取交集<br/>自动带表别名 · 注入最外层 WHERE"]
    E1 --> E2["列级：mask → 结果列替换为 '******'<br/>deny → 命中即拦截"]
    E2 --> E3{"命中 deny 列？"}
    E3 -- 是 --> X7["denied：字段受数据范围保护"]
    E3 -- 否 --> F["返回改写后 SQL（实际执行的那条）"]

    class F ok;
    class X1,X2,X3,X4,X5,X6,X7 ask;
```

**闸门白名单 = `visibleTables`**（授权内全部未缺失表），**不是召回 TopN**。原因：拉宽引擎会在全量关联图上
寻路并补桥接表，这些表授权合法但排不进 TopN，用召回子集当白名单会把「未召回」误报成「未授权」。

> ⚠️ 两条约束的口径**并不一致**：表级白名单放宽到了全量可见表，但「未启用字段」黑名单
> （`blockedColumns`）仍只从 **`ctx.tables`（召回 TopN）** 的列里取（[ask.ts:646](../src/server/semantic/ask.ts)）。
> 也就是说**没被召回的表上的禁用列照样能过闸门**——想靠「取消勾选字段」拦住某列，前提是那张表进了本轮召回。

> ⚠️ 闸门在 `applyRowRules` **之前**执行，所以校验的不是最终执行的 SQL；行级 WHERE 是注入进去的、不会再过闸门。
> 这是有意为之（行级条件由系统生成，可信），但也意味着「闸门放行的 SQL ≠ 实际执行的 SQL」。

---

## 7. 宽表链路（IR → 确定性拉宽）

**三条红线**（[ir.ts](../src/server/semantic/wide-plan/ir.ts) 文件头）：R1 IR 不做计算（没有 agg / count_distinct / expr / order / limit），
R2 不替用户选分组粒度（不预聚合），R3 JOIN 路径不由模型决定。正因为 IR 只表达「要哪些表的哪些原始列」，
宽表链路只需要**一次**模型调用（失败重试时才多一次）。

```mermaid
flowchart TD
    A["候选表 ≥ 2 张"] --> B["读关联关系 enabled=1<br/>读表世界：表 → 启用列 + 所属库"]
    B --> C{"关系数 = 0？"}
    C -- 是 --> C1["note：没有关联关系<br/>回退单阶段"]
    C -- 否 --> D["plan span 阶段 A<br/>buildWidePlanPrompt = 完整治理上下文<br/>+ 只出计划的指令"]
    D --> E["模型输出 IR<br/>base + refs[ref, table, columns, where]"]

    E --> E1{"给了 clarify？"}
    E1 -- 是 --> E2["返回 spec.clarify + clarify=req<br/>主流程在 §2 的 :464 处统一走澄清出口"]
    E1 -- 否 --> F["runWideEngine 纯函数<br/>零模型 · 零数据库访问"]

    F --> F1["1 结构校验<br/>ref 唯一 · 列非空不重复 · base 在 refs 里"]
    F1 --> F2["2 存在性校验<br/>表在数据源内 · 列真实存在"]
    F2 --> F3["3 图上寻路<br/>全量关联图 · 只走「多→一」方向<br/>最短路径（深度上限 6）· 自动补桥接表<br/>多条等长路径 / 同表多条边 → 拒绝，不猜"]
    F3 --> F4["4 方向校验<br/>每一步必须多→一，否则会放大行数"]
    F4 --> F5["5 扇出检测<br/>≥2 个多端事实表共享维度 → 拒绝"]
    F5 --> F6["6 生成宽表 SQL<br/>ON = 复合键配对 + 治理条件"]

    F6 --> G{"通过？"}
    G -- "失败码：plan_invalid / base_invalid /<br/>unreachable_table / column_not_found /<br/>no_path / multiple_paths /<br/>direction_violation / fanout" --> H["带失败码让模型改 IR<br/>最多 2 次"]
    H --> E
    H -- 2 次仍失败 --> H1["note fallback<br/>回退单阶段"]
    G -- 是 --> I["最终 SQL<br/>WITH w AS (宽表) SELECT * FROM w<br/>宽表即结果，不再有阶段 B 计算"]

    I --> J["进入后处理 → 闸门 → 权限 → 执行"]

    class I ok;
    class H1 ask;
```

**设计取舍**：宽表 SQL 由引擎确定性生成，模型无法控制 JOIN 与聚合写法。所以宽表执行失败时**不重跑 IR**
（只会得到一模一样的 SQL 再错一次），而是降级成「模型直写 SQL」——安全性仍由闸门 / 库名补全 / 权限改写兜住，
牺牲的只是「JOIN 正确性由引擎保证」这一条。

> 遗留：`stage2.ts` 的 `composeFinalSql` 仍在用（拼 `WITH w AS`），但 `checkStage2Sql` 与 `buildWideCalcPrompt`
> 已无调用方，属阶段 B 留下的死代码，读代码时别被误导。
> 同理 `wide-plan/ir.ts` 的失败码 `ambiguous_edge` **目前永远不会产生**——引擎遇到多条等长路径时报的是
> `multiple_paths`（`joinHint` 可消歧），读失败码日志时不要以为有两条分支。

> **trace 视角注意**：`trace.setTwoStage(true)` 只在 `planWide` 返回非 null 时打（[ask.ts:410](../src/server/semantic/ask.ts)）。
> 回退到单阶段的轮次里，trace 仍然带着 `plan` / `wide` 的 span（它们已经 start/end 过），但 `twoStage=false`，
> UI 会显示「单阶段」。也就是说 **span 列表里有 plan 不代表最终走了宽表**，判断依据是 `twoStage` 标记。

---

## 8. 失败与出口矩阵

| 阶段 | 触发条件 | status | 是否重试 | 用户看到 |
| --- | --- | --- | --- | --- |
| 鉴权 / 校验 | 无权限 / 参数不合法 | HTTP 错误 | — | 报错提示 |
| 模型配置 | `resolveLlm()` 为 null | `error` | 否 | 去模型管理配置的指引 |
| 召回 | 授权内无任何表 | `blocked` | 否 | 联系管理员授权 |
| 分流 | 分类超时 / 异常 | 规则兜底 | 否 | 无感知，按 data 继续 |
| 澄清预判 | 表歧义命中 | `clarify` | — | 可点选的表选项卡片 |
| 宽表 阶段 A | 无关联关系 | 直接跳过 | 否 | notes 记一行 |
| 宽表 阶段 A | IR 非法 / 生成失败 | 回退单阶段 | 1 次（带失败码） | notes 记一行 |
| 宽表 阶段 A | 模型要求澄清 | `clarify` | — | 澄清卡片 |
| 单阶段 | 模型调用异常 | `error` | 否 | 错误信息 |
| 解析 | JSON 无法解析 | `error` | 否 | 错误 + 原文 300 字 |
| 解析 | `clarify` 非空或 sql 为空 | `clarify` | — | 澄清卡片 |
| 闸门 | 任一规则不通过 | `blocked` | **否** | 拦截原因 |
| 权限 | 命中 deny 列 | `blocked` | **否** | 字段受保护 |
| 执行 | 可修复错误（字段名 / 语法 / 类型） | 第 1 轮重写 | **1 次** | 成功则无感，失败给出错误 |
| 执行 | 超时 / 连接 / 权限（不可修复） | `error` | 否 | 错误信息 |
| 执行 | 行数 ≥ 1000 | `success` | — | 截断 warning |
| 闲聊 / 平台 | 模型挂了 | `reply` | — | 固定话术 / 模板事实 |

**落库行为**：

- 每一轮（成功 / 失败 / 拦截 / 澄清 / 直接回答）都会写 `messages`，刷新会话能看到；
- 用户消息与助手消息在**同一次插入**里按 seq 相邻写入——澄清轮 1 秒内返回，若先写用户消息会让时间线倒序；
- `status=reply` 落 `query_runs`：不会被算成 `success` 或 `error`，但**首页成功率的分母是最近 8 条 run**
  （[page.tsx](../src/app/(console)/page.tsx) 用 `status === "success"` 做分子），所以闲聊轮次会进分母、不进分子，
  闲聊多时会稀释成功率——想统计真实问数成功率，要自己按 `status` 过滤。
- **`blocked` / `error` 轮次**落库时 `persistFailure` 会剥掉 trace（避免 payload 过大），
  其余字段（SQL、错误原因、上下文摘要）保留，所以回放这两类轮次时只有数据没有轨迹；
  `success` / `clarify` / `reply` 走 `persistAssistant`，都带 trace。

---

## 9. 与旧文档 `ask-data-flow.md` 的差异

| 旧文档描述 | 现状 |
| --- | --- |
| 两阶段：阶段 A 计划 → 阶段 B 模型算 SQL | **阶段 B 已移除**；宽表即最终结果（`SELECT * FROM w`） |
| `deriveBase`：找唯一「多」端根，多根退化 | 删除；**base 由模型在 IR 里指定**，引擎校验方向 |
| `plan.filters` 没传给 `buildWideSql`（丢失） | 已修复：`where` 挂在 refs 上，在 JOIN 前生效 |
| 「澄清」是模型产出 `clarify` 字段 | **新增召回后澄清预判**，且可复用召回快照 |
| 「单阶段没有任何重试」 | **新增执行失败重试闭环**（最多 2 轮 + 宽表降级） |
| 闸门白名单 = 召回候选表 | **改为授权内全部可见表** |
| 召回用「中文 bigram 切分 + 权重打分」 | **改为治理词典匹配（Gazetteer）+ 列级打分**；指标/术语/同义词不再参与计分 |
| `retrieve.ts` 有 `showColumns` 白名单 + 40 列上限 | 已移除；返回**全部启用列** |
| 无 `qualify`（表名库限定）环节 | **新增**，解决 ClickHouse 裸表名解析到 default 库 |
| 关联关系「只把两端都在候选表里的边写进 prompt」 | 已变：宽表引擎在**全量关联图**上寻路，允许补桥接表 |
| （未变）`sql-fixup` 四种方言都用反引号 | **仍未改**：`quoteFor()` 对 mysql / postgres / clickhouse / sqlite 一律返回反引号，`sql-fixup.ts` 与旧提交无 diff；PG 只能靠 prompt 约定用双引号 |

---

## 10. 代码索引

| 阶段 | 文件 |
| --- | --- |
| 入口 / 鉴权 | [route.ts](../src/app/api/ask/route.ts) |
| 主流程编排 | [ask.ts](../src/server/semantic/ask.ts) |
| 召回 | [retrieve.ts](../src/server/semantic/retrieve.ts) · [lexicon.ts](../src/server/semantic/lexicon.ts) |
| 意图分流 / 直接回答 | [intent.ts](../src/server/semantic/intent.ts) |
| 澄清 | [clarify.ts](../src/server/semantic/clarify.ts) |
| Prompt | [prompt.ts](../src/server/semantic/prompt.ts) |
| 宽表引擎 | [wide-plan/](../src/server/semantic/wide-plan/)（[index](../src/server/semantic/wide-plan/index.ts) · [ir](../src/server/semantic/wide-plan/ir.ts) · [graph](../src/server/semantic/wide-plan/graph.ts) · [sql](../src/server/semantic/wide-plan/sql.ts)） |
| 后处理 | [qualify-tables.ts](../src/server/semantic/qualify-tables.ts) · [sql-fixup.ts](../src/server/semantic/sql-fixup.ts) · [guard.ts](../src/server/semantic/guard.ts) · [scope.ts](../src/server/policy/scope.ts) |
| 重试判定 | [sql-retry.ts](../src/server/semantic/sql-retry.ts) |
| 授权 | [access.ts](../src/server/policy/access.ts) |
| 轨迹 | [trace.ts](../src/server/semantic/trace.ts) |
