# 召回阶段设计（Recall Design）

> 范围：**只设计召回**。输入是已经过前置路由的 `data` 类问题（元问题、闲聊在 `intent.ts` 就被截住，不进这里）。
> 输出是交给下游（宽表拉取 / 澄清确认）的材料。

---

## 0. 一句话定位

> **召回只回答一个问题：「这句话提到了哪些列？」**
>
> 它**不**判断"该怎么分析"（聚合 / 分组 / 排序 = 下游模型的事），**不**判断时间表达指哪个字段（下游拿到 DDL 自己定），**不**做兜底。

三条直接推论：

1. `role` / `semanticType` **不参与打分**，只作为元数据输出给下游；
2. 聚合/分组/时间意图**不参与打分**；
3. **不做阈值过滤**，按 TopN 全部返回，让下游模型看到分数自己判断。

---

## 1. 实体模型：Entity ≡ 列

> **所有治理资产最终都归到 `columns` 这一层。**

```
指标（metric）      → 是列的"口径视图"（metricColumn 指向某列）
术语（glossary）    → 是列/表的"业务叫法"（bindings 指向列）
标签（tag）         → 是列的属性
别名/关键词/中文名/注释 → 都是列的属性
```

**这条决定了"一词多指"的解法**：不存在"字段 vs 指标"的实体竞争，因为指标最终也落到某一列上。同一个说法命中多个列时，**靠列的综合打分排序**决定谁是第一。

**当前阶段**：指标与术语**权重设为 0**（暂不维护），仅作为输出元数据。

---

## 2. 输出契约

```ts
type RecallResult = {
  /** 全部返回，不截断、不过阈值 */
  tables: RecalledTable[];
  /** 仅作提示，不是硬性门槛 */
  confidence: "high" | "medium" | "low";
  notes: string[];
};

type RecalledTable = {
  id: string;
  schema: string;
  name: string;
  displayName: string;
  comment: string;
  /** 表级相关性分数 */
  score: number;
  /** 为什么这张表被召回 */
  matchedBy: MatchReason[];
  /** 该表的**全部启用列**（enabled = 1），命中列在前 */
  columns: RecalledColumn[];
};

type RecalledColumn = {
  name: string;
  dataType: string;
  /** metric / dimension / none —— 只输出，不参与打分 */
  role: string;
  /** measure / time / id / text / boolean —— 只输出，不参与打分 */
  semanticType: string;
  displayName: string;
  comment: string;
  aliases: string[];
  keywords: string[];
  tags: { key: string; name: string; domain: string }[];
  /** 该列对问题的相关性；未命中为 0 */
  score: number;
  /** 命中原因；未命中为空数组 */
  matchedBy: MatchReason[];
};

type MatchReason =
  | { kind: "name";        text: string; token: string }
  | { kind: "displayName"; text: string; token: string }
  | { kind: "alias";       text: string; token: string }
  | { kind: "keyword";     text: string; token: string }
  | { kind: "sample";      text: string; token: string }
  | { kind: "comment";     text: string; token: string }
  | { kind: "tag";         domain: string; token: string }
  | { kind: "tableName";   text: string; token: string };
```

### 关键规则

| 规则 | 说明 |
|---|---|
| **只返回启用列** | `columns.enabled = 1`；停用列不出现 |
| **命中/非命中列信息一致** | 都带完整资产，区别只有 `score > 0` 与否 |
| **表数不限制** | 见 §6 |
| **无 `hit` 字段** | `score > 0` 即是命中，不设冗余标记 |

### 列排序

```
① 命中列按 score 降序
② 其余列按 semanticType 优先级：time > id > measure > text > boolean
③ 同优先级按 position
```

> 非命中列也在，是因为**下游要据此决定如何拉宽**——不知道有哪些时间列、哪些 JOIN 键，就拼不出宽表。

---

## 3. 实体提取：词典匹配（Gazetteer）

### 3.1 为什么不直接用字符滑窗

现状 `tokenize()` 把所有 bigram/trigram 拿去和字段拼串匹配，有两个问题：

1. **产生大量碎片**（`周节`、`点出`、`价的`、`的平`），不是词；
2. **切断语义**（`节点出清价` 被切成碎片，无法作为整体匹配）。

### 3.2 词表优先

**先建实体词表，再从问题文本里找词表项**，而不是把文本切碎后乱撞。

```ts
// 词表来源：全部是人工维护的治理资产
const lexicon = [
  ...columns.flatMap(c => [
    { term: c.name,        kind: "name",        ref: c, weight: 1.00 },
    { term: c.displayName, kind: "displayName", ref: c, weight: 0.90 },
    ...c.aliases.map(a  => ({ term: a, kind: "alias",   ref: c, weight: 0.85 })),
    ...c.keywords.map(k => ({ term: k, kind: "keyword", ref: c, weight: 0.50 })),
    ...c.tags.map(t     => ({ term: tagName(t), kind: "tag", ref: c, weight: 0.40 })),
    { term: c.comment,     kind: "comment",     ref: c, weight: 0.35 },
  ]),
  ...objects.map(o => ({ term: o.displayName || o.name, kind: "tableName", ref: o, weight: 1.20 })),
]
  .filter(x => x.term && x.term.length >= 2)
  .sort((a, b) => b.term.length - a.term.length);   // 最长优先
```

**词表里每个词都来自人工维护的资产**，所以**不会产生"不是词"的实体**。

### 3.3 双向匹配

```
a) 词表项 ⊂ 问题文本            → 整词命中，权重 ×1.0
b) 问题 bigram ⊂ 词表项         → 部分命中，权重 ×0.6
```

**b) 的作用**：解决"词表里只有 `出清价`、用户说 `出清均价`"的情况——问题的 bigram `出清` 能命中词表项 `出清价`。

**b) 的防误中规则（覆盖率门槛）**：

```ts
// 命中片段长度 ≥ 词表项长度的 50% 才算
if (bigram.length / lexiconItem.term.length >= 0.5) → 算命中
// 同一词表项被多个 bigram 命中时，只算一次（取最高）
```

### 3.4 分词只用于切问题文本

`tokenize()` 保留，但**只用来产生问题的 bigram/trigram**，不再切词表。

```ts
问题："出清均价"
bigram：["出清", "清均", "均价"]
→ 去词表里反向查找哪些词表项包含这些 bigram
```

### 3.5 模糊匹配不做

- **编辑距离**（RapidFuzz）：只处理拼写错误，但企业问数场景更多是"用词不同"，且 `出清价` vs `出售价` 编辑距离近但意思不同 → **不做**
- **Embedding 语义召回**：解决不了"词典里没有这个词"，且引入不可解释性 → **本阶段不做**

**拼写纠错交给前端输入提示，不在召回阶段做。**

---

## 4. 列级打分

每个列作为一个"文档"，对它的**全部资产**算相关性。

```ts
function scoreColumn(col: ColumnAsset, sig: string[], idf: IdfIndex): number {
  let s = 0;
  s += match(col.name,         sig, 1.00, idf);   // 字段名
  s += match(col.displayName,  sig, 0.90, idf);   // 中文名
  for (const a of col.aliases)  s += match(a, sig, 0.85, idf);   // 别名
  s += match(col.keywords.join(" "), sig, 0.50, idf);            // 关键词
  for (const t of col.tags)     s += match(tagName(t) + " " + t.domain, sig, 0.40, idf);  // 标签
  s += match(col.comment,      sig, 0.35, idf);   // 注释
  // 指标 / 术语：当前权重为 0（暂不维护）
  return s;
}
```

### 4.1 匹配权重总表

| 资产 | 权重 | 说明 |
|---|---|---|
| 表名 / 中文名 | **1.20** | 整表命中 |
| 字段名 | **1.00** | |
| 字段中文名 | **0.90** | |
| 字段别名 | **0.85** | 保义等价 |
| **字段标签（业务域）** | **0.40 × 强度，列级封顶 0.6** | ★ 标签名与业务域**都**参与匹配 |
| 字段关键词 | **0.50** | 不保义 |
| 字段注释 | **0.35** | 噪声大 |
| 样例值 | **0.80** | 见 §4.3 |
| 指标 / 术语 | **0** | 当前阶段不维护 |
| `role` / `semanticType` | **不参与** | 只输出 |

### 4.2 匹配强度

```ts
function match(text: string, sig: string[], baseWeight: number, idf: IdfIndex): number {
  if (!text) return 0;
  const { exact, partial } = matchStrength(sig, text);
  const raw = exact * 1.0 + partial * 0.6;
  if (raw === 0) return 0;

  const saturated = 1 - Math.pow(0.4, raw);                     // TF 饱和
  const lenNorm   = 1 / Math.sqrt(1 + Math.max(0, text.length - 8) / 40);  // 长度归一
  const idfFactor = clamp(avgIdf(sig, idf) / maxIdf, 0.4, 1.0);

  return baseWeight * saturated * lenNorm * idfFactor;
}
```

**匹配强度分档**：整词边界命中 > 子串命中；短 token（2 字）可信度低于长 token。

```ts
const w = tok.length >= 3 ? 1.0 : 0.7;
if (bounded) exact += w; else partial += 0.6 * w;
```

### 4.3 样例值匹配

`stats.samples`（扫描时存的每列 5 个去重值）也进匹配池，权重 **0.80**：

```
问题：「华东区本月订单金额」
字段 region 的 samples = ["华东", "华北", "华南", ...]
→ 命中「华东」→ 强力指向 region 列
```

**局限**：只扫了 200 行，高基数列覆盖不足；值是精确子串匹配。

### 4.4 IDF（区分度）

```ts
idf(t) = log(1 + N / (1 + df(t)))
N   = 候选表数（授权可见 + 纳入问数）
df(t) = 包含 t 的表数
```

语料边界：只算"授权可见且纳入问数"的表；按 `datasourceId` 缓存，资产变更时失效。

### 4.5 表级总分

```
tableScore =
    1.20 × 表名/中文名匹配
  + 0.50 × 表注释/描述匹配
  + Σ 命中列 score（Top-4 聚合，避免"宽表靠列多占优"）
  + 0.50 × 表级业务域并集命中（列标签 domain 并集 ∩ 问题中的域）
  + 0.50 × certified
  + 2.50 × pinned（会话上一轮的表）
  + min(popularity / 50, 0.6)
```

---

## 5. 置信度（仅作提示）

```ts
const gap = tables.length > 1 ? (scores[0] - scores[1]) / scores[0] : 1;
confidence = gap >= 0.30 ? "high" : gap >= 0.12 ? "medium" : "low";
```

**不是硬性门槛**：模型看到所有表、所有列和分数，自己判断是否需要澄清。

---

## 6. 返回规则：TopN 之后不截断

```
139 张表 → 打分 → 排序 → 取前 TopN 张 → 全部返回
```

| 规则 | 说明 |
|---|---|
| **TopN 是唯一上限** | 建议 `N = 6`，只作用于召回筛选 |
| **不做阈值过滤** | 过不过阈值都返回，分数低的排在后面 |
| **不做二次截断** | TopN 之后不再按 `maxTables` 砍 |

**含义**：如果问题与数据完全无关（前置路由误判），也会返回 N 张低分表——**模型看到分数接近 0，自己会澄清**。这是"把判断权交给下游"的必然代价。

---

## 7. 完整流程

```
input: question, datasourceId, plan(授权), pinned
  │
  ① 建实体词表
      columns(aliases/keywords/display_name/name/comment/tags)
      + objects(表名/中文名)
      按长度倒序排列
  │
  ② 问题切分
      tokenize(question) → bigram/trigram（只切问题，不切词表）
  │
  ③ 词表匹配
      a) 词表项 ⊂ 问题       → 整词命中
      b) 问题 bigram ⊂ 词表项 → 部分命中（覆盖率 ≥ 50%）
  │
  ④ 建 IDF（按数据源缓存）
  │
  ⑤ 列级打分（§4）
      每列的全部资产一起算 → score + matchedBy
  │
  ⑥ 表级聚合（§4.5）
      Top-4 命中列求和 + 表级信号
  │
  ⑦ 排序取 TopN
  │
  ⑧ 组装输出
      每张表带**全部启用列**（完整信息），命中列在前
      计算 confidence
  │
  ⑨ 返回 RecallResult
```

---

## 8. 实例拆解

### 案例：「最近一周节点出清价的平均值和最大值是多少」

数据源真实状态：`public_da_clear_survey_detail` 的字段**中文名全空、注释全空、stats 未画像**。

#### 步骤 1-2：问题切分

```ts
问题：最近一周节点出清价的平均值和最大值是多少
bigram：["最近","近一","一周","周节","节点","点出","出清","清价",...,"平均","均值","最大","大值",...]
```

#### 步骤 3：词表匹配

词表里有什么？

| 词表项 | 来源 | 长度 |
|---|---|---|
| `node_clear_price_avg` | 字段名 | 21 |
| `node_clear_price_max` | 字段名 | 21 |
| `public_da_clear_survey_detail` | 表名 | 30 |

**全部是英文。问题的 bigram 是中文。**

```
匹配结果：
  a) 词表项 ⊂ 问题？     → `node_clear_price_avg` 不在问题里 ❌
  b) 问题bigram ⊂ 词表项？ → "出清" ⊂ "node_clear_price_avg"？中文和英文没有公共字符 ❌
```

**⇒ 词表匹配完全落空，所有列 score = 0**

#### 步骤 5-7：表级

唯一的匹配来自**表注释**（`objects.comment = "日前出清概况详情-山西"` 含"出清"）：

```
表级分数 = 0.50 × 饱和 × 长度归一 × IDF ≈ 0.12
所有命中的 4 张表分数都在 0.1~0.2
```

#### 步骤 8：输出

```ts
{
  tables: [
    { name: "public_da_clear_survey_detail", score: 0.12,
      columns: [ /* 全部 29 列，score 都是 0 */ ],
      matchedBy: [{ kind: "tableName", text: "日前出清概况详情-山西", token: "出清" }] },
    ...
  ],
  confidence: "low",
  notes: ["字段级无匹配：该表字段无中文名/别名/关键词"],
}
```

**下游模型拿到的**：一张几乎全零分的表 + 全部列结构。它看到 `node_clear_price_avg` 这个名字，**有能力推断**这就是"节点出清价均值"。

**这正是本次改动的价值**：召回不需要把中文和英文对上——**模型自己能对上**。召回负责"别让这张表掉出候选"，模型负责"认出哪列是哪个"。

---

## 9. 与现状（`retrieve.ts`）的差异

| # | 现状 | 设计后 |
|---|---|---|
| 1 | 字符滑窗切分，拿去撞字段拼串 | **词典匹配**（词表项 ⊂ 问题 / bigram ⊂ 词表项） |
| 2 | 字段拼成一串（×0.55） | 逐字段打分 + Top-4 聚合 |
| 3 | 注释 ×0.55 | 注释 ×0.35 |
| 4 | 别名/关键词/标签未接线 | 0.85 / 0.50 / 0.40 |
| 5 | 样例值未使用 | ×0.80 |
| 6 | 指标/术语独立通道 | **权重 0**（暂不维护），仅输出 |
| 7 | `role` 未参与（正确） | 明确不参与，只输出 |
| 8 | 无 IDF | IDF + 长度归一 + TF 饱和 |
| 9 | 阈值 `>0.8` + `maxTables=6` 二次截断 | **阈值取消**，TopN 后全返回 |
| 10 | 零命中兜底热度 top3 | **取消兜底**，返回低分表让模型判断 |
| 11 | 输出按 position 截断 40 列 | **全部启用列**，完整信息 |
| 12 | trace 只有"召回了什么" | 每表/每列带 `matchedBy` |

---

## 10. 分步落地

| 步骤 | 内容 | 可独立验证 |
|---|---|---|
| **S1** | 词典匹配（替代字符撞串）+ 列级打分 + Top-4 聚合 | 命中不再产生碎片 |
| **S2** | 别名 / 关键词 / 标签 / 样例值接入 | 治理资产真正生效 |
| **S3** | IDF（按数据源缓存 + 失效） | "金额"类高频词不再主导 |
| **S4** | 输出契约改造（全部启用列 + matchedBy + confidence）+ TopN 不截断 | 下游拿到完整 DDL |

---

## 11. 实施记录（S1–S4 已完成）

> ⚠️ 本节记录的是 **S1–S4 时期**的落地情况。当时承载召回的是 `semantic/retrieve.ts` + `semantic/prompt.ts`，
> 这条管线后来被 Agent + MCP 工具取代（见 `mcp-tools-design.md`）。
> 现在承担同等职责的是：
> - `src/server/search/lexicon.ts` — 词表构建、问题切分、双向匹配（**仍在使用**，被 `tools/search-assets.ts` 复用）
> - `src/server/tools/search-assets.ts` — 检索工具（T2），对外 Agent 暴露的召回入口

| 文件 | 改动 |
|---|---|
| `src/server/search/lexicon.ts` | **新增**：词表构建、问题切分、双向匹配（原 `semantic/lexicon.ts`） |
| `src/server/semantic/retrieve.ts` | 核心重写：词典匹配替代字符撞串；列级打分；Top-4 聚合；输出全部启用列；`confidence`（**已删除**，职责由 `tools/search-assets.ts` 承接） |
| `src/server/semantic/prompt.ts` | 按新契约渲染：表头带相关度与命中依据；列带别名/标签；去掉指标/术语/时间维度/关联章节（**已删除**，提示词改为 `src/server/agent/system-prompt.ts`） |
| `src/server/semantic/ask.ts` | 适配精简后的 `RetrievedContext`；trace 展示置信度与命中依据（**已删除**） |
| `scripts/test.ts` | 移除旧分词用例，新增 4 条词典匹配用例 |

### 实施中修正的设计问题

**部分匹配的判定门槛改了两次，最终放弃硬门槛**：

1. 初版用**比例门槛**（片段/词表项 ≥ 0.5）→ 系统性排除长词表项：
   「节点出清价均值」(7字) 问题里最长只能命中「出清价」(3字)，0.43 被拒。
2. 第二版用**绝对长度门槛**（片段 ≥ 3 字）→ 排除 2 字中文词：
   「最近的出清均价是啥」里「均价」只有 2 字，直接漏掉。
3. **最终**：不设门槛，改用连续衰减 `强度 = 0.45 + 0.45×覆盖率²`，让分数自然区分。
   另加一条：2 字片段只能匹配 ≤6 字的词表项（防止「金额」去撞一段长注释）。

### 真实数据实测（山西电力库，139 张表 / 1746 字段）

| 问题 | 结果 |
|---|---|
| 出清价最贵的时段 | 命中 `clearing_price` / `clear_price_max` 等（注释匹配） |
| 这个月电价咋样 | `public_gs_review_analysis_day_detail` 排第一（0.35） |
| 最近一周节点出清价的平均值 | `public_da_clear_survey_detail` 排第一（0.68），4 列命中 |
| 帮我订个会议室 | 全部 0 命中，`confidence=low` |

**耗时**：139 张表全量匹配约 **21ms**（无需 Aho-Corasick）。

**暴露的现实**：该库别名/关键词/标签均为 0，中文名只有 9 个，**所有命中都来自注释（权重 0.35）**，因此分数普遍偏低（0.1~0.7）、区分度弱。

但这恰好验证了设计意图：`clear_price_max` 与 `clear_price_min` 同分无法区分，而 `node_clear_price_avg` 虽未被精确命中，**仍在候选列里**（附带了全部 30 个启用列，含全部时间列）——模型拿到完整 DDL 后自己就能判断。**召回负责不漏，模型负责认准。**

## 12. 待办

| 项 | 说明 |
|---|---|
| 指标/术语接入 | 当前权重 0；等开始维护后接到 0.90 / 0.70 |
| `popularity` 反馈环 | 现在对被召回的表 +1；应改为对 SQL 实际引用的表 +1 |
| 值索引全量版 | `stats.samples` 只扫 200 行 / 5 值，高基数列覆盖不足 |
| 词表缓存 | TopN 与 IDF 都需要按数据源缓存，并在资产变更时失效 |

---

## 13. 电力库专项：边界信息（新能源出力 / 省调计划 / 联络线计划）怎么标

> 背景：当前库是山西电力库（139 张表 / 1746 字段 / 别名·关键词·标签均为 0）。
> 召回的**全部命中都来自注释（0.35）**，因为表级 `objects.comment` 根本不进词表（见 §14-①），
> 命名空间里只有「表 displayName」「列 name / displayName / comment」。

### 13.1 边界信息不是一个"实体"，是**表**和**列**两个角色

「新能源出力」「省调计划」「联络线计划」这类东西，在不同问题里扮演不同角色：

```
"新能源出力和联络线计划对比"           → 边界是表（每张表一个因子）
"日前联络线计划和实时联络线计划差多少"   → 边界是表
"省内负荷减去联络线计划后是多少"        → 边界是列（tie_line_ele_value）
"风电出力加光伏出力占新能源出力的比例"   → 边界是列（ele_value_wind / ele_value_pv / ele_value_total）
```

**所以资产必须按角色分别填，不能指望一个属性覆盖全部：**

| 角色 | 资产 | 典型词 | 权重 | 进 prompt |
|---|---|---|---|---|
| 边界这张**表**能被叫出来 | 表中文名 `objects.display_name`（现有） | `日前新能源出力预测-山西` | 1.20 | 是 |
| 边界这张**表**被简称/错叫 | **表级别名**（§14-①，待建） | `新能源出力预测`、`新能源预测` | — | — |
| 边界这个**列**的等价叫法 | **列别名 alias** | `联络线计划` ↔ `tie_line_ele_value`（现注释为「日前联络线总加电力值」） | 0.85 | 是，`又叫：…` |
| 边界这个**列**的话题线索 | **列关键词 keyword** | `省调`、`总加`、`外送`、`计划` | 0.50 | 否 |
| 边界字段的业务归属 | **列标签 tag** | 受控词表里的域，域名会以 0.40 进匹配 | 0.40/列，封顶 0.6 | 是，`标签：…` |

### 13.2 判定口诀（三条，按顺序问）

1. **这个词和字段名能不能互换？**（把问题里的词换上去，句子意思不变）
   → 能 = **别名**。「联络线计划」换掉「日前联络线总加电力值」句子仍成立 → 别名。
2. **同一个词，在本表里能不能指多个字段？**
   → 能 = **关键词**，**绝不能**填别名。
   `计划` 在 `public_rt_market_situation` 里同时指 `fe_plan`（火电总计划）/ `ne_plan`（新能源总计划）/ `outer_plan`（外送计划）
   → 填别名会触发同表唯一校验、把「省调计划」绑死在某一列上，**口径错误**；填关键词才是"话题线索"。
3. **这个词是不是一个业务域的名字？**（能同时命中一组表，且你打算在「标签管理」里维护它）
   → 是 = **标签**。不是域名，就别塞进标签。

> 反例（常见误填）：
> - 把「新能源出力」当标签 → 它不是域，是**表 + 列**的实体，标签加不了分（§13.3 实测最多 0.4/列）；
> - 把「省调计划」当别名挂在 `outer_plan` 上 → 用户问的是"省调下发的总计划"，未必是外送，**歧义**；
> - 给表 `objects.domain` 手填"边界信息" → 写入口已关闭（`docs/field-recall-assets-v2-concept.md` §3.4），
>   而且表级 domain 不再参与打分，填了也无效。

### 13.3 实测：词法层面的上限在哪

在当前库上直接调用 `retrieveContext`（`maxTables=4`）：

| 问题 | 现召回 Top-1 | 问题 |
|---|---|---|
| 新能源出力预测 | `public_da_ne_load_forecast` 1.30，三张表**同分**（日前/实时/第三方） | 表级全命中，但**日前/实时/第三方分不开** |
| 联络线计划 | `public_tie_line_info` 0.75（**错**） > `public_da_load_and_tie_line` 0.73 > `public_da_tie_line_plan` 0.59 | 真正的「日前联络线计划」排第三 |
| 省调计划 | `public_rt_market_situation` 0.55 | 靠注释「火电总计划/外送计划」的**部分匹配**蒙中，`confidence=high` 是假高 |
| 省内负荷及联络线情况 | `public_da_load_and_tie_line` 0.91 | 列级 `load_ele_value` / `tie_line_ele_value` 各只有 0.17 |

**「联络线计划」这条最说明问题**：用户原词就是「联络线计划」，但
`public_da_tie_line_plan` 的字段 `ele_value` 注释只有「电力值」，**不带"联络线"三个字**，
于是这张表只能拿到表名的 0.59，输给一张只有元数据的 `public_tie_line_info`（0.75）。

**给 `load_ele_value` 填一个别名后**（实测，已还原）：

```
问："省内负荷预测是多少"
填写前：load_ele_value = 0.17（只有注释部分匹配 0.50 强度）
填写后：load_ele_value = 1.02（别名整词命中 0.85 + 注释）  表分 0.74 → 1.59
```

**结论：别名是这张库里性价比最高的资产**——它同时作用于「跨表同名列」（`ele_value` 在 19 张表里都叫「电力值」）
和「同一个词在多表里的不同叫法」，一次填写、两处受益。

### 13.4 电力库的具体填法

> 前提：先建 `domain:power` 词表（见 §14-③），否则标签一栏无从选起。
> 词表/属性都**只做人工标注**，不写回填脚本（沿用 `docs/field-recall-assets-v2-concept.md` §3.5 的"不回填"决定）。

**重点：「边界信息」这类"角色名"到底放哪**（回答"说边界信息时，要召回这几个列"）

先按三个属性的定义对一遍：

| 属性 | 定义 | 「边界信息」符合吗 |
|---|---|---|
| 别名 | 与字段名**可互换** | ❌ 把 `ele_value_total` 叫成"边界信息"句子就错了；且要挂在 8~10 个列上，同表内还会一次挂多个（`fe_plan`/`ne_plan`/`outer_plan` 都在 `public_rt_market_situation`）→ 会被同表唯一校验拦下 |
| 标签 | 字段的**业务域归属**，受控词表，**多值** | ✅ 语义最贴近（"这列属于哪个业务主题"），但**词表本身不参与匹配**，必须是落在具体列上的标签记录，且得给这一组列都挂上 |
| 关键词 | **话题线索**：用户问什么时可能用到我 | ✅ 工程上完全成立，10 个列各挂一个，整词命中即得分 |

> **结论：「边界信息」是「这一组列的角色」，不是任何一个单列的等价叫法 → 别名排除；
> 在标签与关键词里选，取决于你要的是「语义归属」还是「召回效果」。**

**实测 A：标签「边界信息」（domain=电力边界）挂到 11 个边界列上**

```
问："山西今天的边界信息"
基线：0 个字段命中，Top1 是 public_gs_review_analysis_day（"项目信息"误命中 0.20）
挂标签后：11 个边界列全部命中，各 0.51 分，每张表都进入 TopN，confidence low → medium
          （0.51 = 标签 0.4 + 表级业务域并集 0.5，同一列命中多次封顶 0.6）
```

注意两点：
1. **必须是"列 → 列"批量赋**（`POST /api/field-assets { action:"batch_tags", mode:"append" }`），
   或逐列勾选同名标签。新建词表项**不会**自动挂到任何列上（§14-②）。
2. 这 10 列都是同名不同表（`ele_value` × 3、`ele_value_total` × 2…），
   **给一个列的标签不会自动影响另一张表的同名列**，必须逐个挂。

**实测 B：关键词「边界 / 边界信息 / 边界条件 / 边界数据 / 边界运行数据 / 运行边界」挂到同 10 个列上**

```
问："帮我把边界信息拉出来"
→ 10 个边界列全部命中，每列 1.45 分（0.5 × 6 个整词命中相加）
→ 表分：public_rt_market_situation 5.78 > public_da_ne_load_forecast 4.48 > public_da_load_and_tie_line 3.04 > public_da_tie_line_plan 1.45
问："边界运行数据里新能源出力是多少"（话题词 + 业务词同时出现）
→ ne_plan 1.60 / ele_value_total 1.60，话题词只贡献 0.5，业务词正常分层 ✅
```

> **关键词天然支持"同一个词挂到很多列"**，这正是话题线索该有的行为；标签则需要逐列人工挂、且语义上必须自洽。

**所以推荐这么配（两者都要，各管一段）：**

| 要解决的事 | 配什么 | 放哪 |
|---|---|---|
| 用户说「边界信息」时要**召回这一组列** | **关键词**：`边界`、`边界信息`、`边界条件`、`边界数据`、`运行边界` | 10 个边界列上各挂一份 |
| 让这组列在**治理上可分组、可筛选、可解释** | **标签**：`tag:电力边界`（name=边界，domain=电力边界） | 同 10 个列上各挂一份 |
| 让每个列自己的**业务叫法**能被叫出来 | **别名**（每列 1~3 个，见下表） | 各列自己的语义 |

**关键词的最短清单（推荐 4 个，别堆）**：

```
边界、边界信息、边界条件、边界数据
```

- 为什么要拆成多个：匹配器是**整词优先 + 短片段部分匹配**，用户会混用「边界」「边界条件」「边界数据」；
  只填「边界信息」时，「看一下边界」只能靠「边界」2 字部分匹配（强度 0.5）。
- 为什么不要堆到 10 个：关键词**多个词的命中是相加的**（不像标签有 0.6 封顶），
  堆 10 个会让"带边界信息的问题"里这些列占绝对优势，把**真正的业务列**挤掉（实测 B 里业务词只贡献 0.5，靠的就是关键词没超过 6 个）。
  建议 **3~5 个**。
- ⚠️ **系统不会警告**：每张表只有 10~13 个列，挂 10 个列时 `keywordSpread = 10/13 ≈ 0.77 ≥ 0.5`，
  按设计应该提示"区分度过低"，但**当前 UI 和 API 都不校验关键词的跨字段分布**（`keywordSpread` 已实现但没接线）。
  这就是"堆砌让关键词失去区分度"的具体例子。

**「边界信息」标签与关键词的取舍表**：

| | 挂到 10 个列的关键词 | 挂到 10 个列的标签 |
|---|---|---|
| 召回效果（实测） | 1.45/列，**强信号** | 0.51/列，信号弱但够进 TopN |
| 录入方式 | UI 逐列填（每列 4 个词） | 「列 → 列」批量赋标签 |
| 语义风险 | 无（不保义、不进 prompt） | 有：`ele_load`（用电负荷）、`outer_plan`（外送）严格说不是同一类"边界"，需要你确认口径 |
| 进 prompt | ❌ | ✅ `标签：边界`（模型会当作业务域看到） |
| 谁来管 | 治理人员随手加 | 标签管理页统一维护、可停用 |

> **我的判断**：按定义，**「边界信息」应记为标签**（业务主题归属），
> 但**只靠标签无法在问题里稳定生效**（词表不参与匹配、必须逐列挂、且提问方式一变就失效），
> 所以**召回靠关键词、治理靠标签，两边都挂同一组 10 个列**。别名只放每列自己的业务叫法，**不要放"边界"**。

**逐列建议（边界组）**

| 表 | 列 | 别名（保义，≤3 个） | 关键词（4 个） | 标签 |
|---|---|---|---|---|
| `public_da_ne_load_forecast` | `ele_value_total` | 新能源总出力、新能源出力预测 | 边界、边界信息、边界条件、边界数据 | 电力边界 |
| `public_da_ne_load_forecast` | `ele_value_wind` | 风电出力预测 | 同上 | 电力边界 |
| `public_da_ne_load_forecast` | `ele_value_pv` | 光伏出力预测 | 同上 | 电力边界 |
| `public_da_load_and_tie_line` | `load_ele_value` | 省内负荷预测、负荷预测 | 同上 | 电力边界 |
| `public_da_load_and_tie_line` | `tie_line_ele_value` | 联络线计划、联络线总加 | 同上 | 电力边界 |
| `public_da_tie_line_plan` | `ele_value` | —（已由表名承接） | 同上 | 电力边界 |
| `public_da_tie_line_plan` | `name` | 线路名称 | 同上 | 电力边界 |
| `public_rt_market_situation` | `fe_plan` | 火电总计划 | 同上 | 电力边界 |
| `public_rt_market_situation` | `ne_plan` | 新能源总计划 | 同上 | 电力边界 |
| `public_rt_market_situation` | `outer_plan` | 外送计划 | 同上 | 电力边界 |

**省略的列（重要）**：`public_rt_market_situation.ele_load`（用电负荷）、`public_rt_ne_output` 三列、
`public_da_ne_load_forecast_third` 三列 —— 它们的**中文名/注释已经足够**（「用电负荷」「风电出力」），
再挂"边界"关键词反而会让「边界信息里新能源出力是多少」把 `ele_load` 也推上来（实测 B 里它排 2）。
**先只挂 10 个，看效果再决定要不要扩。**

**标签词表怎么建**（标签管理页或 API）：

```json
{ "action": "create_tag", "key": "tag:电力边界", "name": "边界", "domain": "电力边界",
  "description": "调度边界的因子列：新能源出力、负荷预测、联络线计划、计划类出力" }
```

> 注意：key 一旦创建不能改（`update_tag` 只改 name/domain/description/enabled），
> name 和 domain 都参与匹配，**name 用「边界」比「边界信息」更好**——业务域命中时 2 字短名更容易整词命中。

**旧版建议（保留）**

**别名（保义，同表唯一，≤5）**

| 表 | 列 | 现注释 | 建议别名 |
|---|---|---|---|
| `public_da_load_and_tie_line` | `load_ele_value` | 省内负荷预测电力值 | `省内负荷预测`、`负荷预测` |
| `public_da_load_and_tie_line` | `tie_line_ele_value` | 日前联络线总加电力值 | `联络线计划`、`联络线总加`、`日前联络线` |
| `public_da_ne_load_forecast` | `ele_value_total` | 新能源总出力 | `新能源出力预测`、`新能源出力` |
| `public_da_ne_load_forecast` | `ele_value_wind` / `ele_value_pv` | 风电出力 / 光伏出力 | `风电预测` / `光伏预测` |
| `public_da_tie_line_plan` | `ele_value` | 电力值 | ⚠️ **不要**填「联络线计划」：问题已由表名 `日前联络线计划-山西` 承接；填了会与 `public_da_load_and_tie_line` 的别名**跨表撞词**（`aliasConflicts` 只查同表，跨表冲突只在 UI 提示） |
| `public_da_tie_line_plan` | `name` | 通道名称 | `线路名称`、`联络线` |

**关键词（不保义，≤10，不进 prompt）**

| 表 | 列 | 建议关键词 |
|---|---|---|
| `public_rt_market_situation` | `fe_plan` | `省调计划`、`省调`、`火电计划` |
| `public_rt_market_situation` | `ne_plan` | `新能源计划`、`新能源出力计划` |
| `public_rt_market_situation` | `outer_plan` | `外送`、`外送电力` |
| `public_da_tie_line_plan` | `ele_value` | `通道`、`断面` |

> 注意 `省调` 是 2 字片段：按 `PARTIAL_SHORT_TOKEN_MAX_TERM=6` 它只能撞 ≤6 字的词表项，
> 所以「省调计划」必须**整词**填，只填「省调」在长注释上会被门槛拦掉。

### 13.5 词法资产解决不了的部分：**别用时序切分**

即使资产填满，「**日前 vs 日内 vs 实时**」「**全省 vs 晋中/晋南/晋北**」「**本省 vs 第三方**」这三组区分
仍然**分不开**——因为它们不是"叫法不同"，而是**同一字段的不同时间粒度 / 分区**：

```
日前新能源出力预测 / 实时新能源出力 / 日前新能源出力预测-第三方
→ 列结构完全一样（ele_value_pv / wind / total），注释完全一样
→ 任何词法资产给它们的分完全相同；差别只在「表名里的时间语义」和注释里的「0:全省 1:晋中…」
```

这部分属于**召回之后**的决策：

| 手段 | 归属 | 说明 |
|---|---|---|
| 给表加**时间语义**前缀规则（问题里有「实时/日前/日内」→ 只在对应表里选） | 召回后的**表选择**逻辑（或规则层） | 不是别名/关键词/标签能承担的 |
| 把 `type`（0:全省 1:晋中 2:晋南 3:晋北）的取值映射写进 prompt | prompt / 样例值 | 现在只靠 `stats.samples`，本例为空 |
| 「边界」之间的关系（负荷 − 新能源 − 联络线 ≈ 火电）写成指标口径 | 指标 / 术语通道 | 当前权重 0（§12 待办），不进召回 |

**一句话**：边界信息**该标什么，取决于你想让哪个实体被叫出来**——
让**表**被叫出来 → 表名 + 表级别名（§14-①）；
让**列**被叫出来 → 列别名（保义）+ 关键词（不保义）；
让**一组表**被归到一起 → 标签（且必须是域，不是实体名）。
**三者不是三选一，而是各管一段；而"时间粒度/分区"这三组差异，三者都管不了。**

---

## 14. 讨论中查出的三个前置缺口（未修复，按现状记录）

> 以下都是**现有实现与设计文档不一致**的地方，评估"填什么资产"之前需要先知道它们的权重。

**① 表级别名不存在，`objects.comment` 不进词表**

`retrieve.ts` 建词表时只放了 `objects.display_name` 与 `objects.name`（各 1.20），
没放 `objects.comment`，也没有表级别名这个字段。

后果：**只有注释、没有中文名的表，一个词都卷不进命名空间**。
例：`public_tie_line_info` 的中文名列为空，注释是「联络线基础信息-全国」，
所以问「联络线基础信息」它拿 0 分——§13.3 里它靠"注释里部分匹配"排第一，纯粹是运气。

> `docs/field-recall-assets-v2-concept.md` §5 的分层图里，第 2 层只给了列，表级缺了别名这一行。

**② 标签是"打到列上"的，不是"打到表上"的**

标签词表在库里**完全为空**（`select count(*) from field_tags` = 0，
`FIELD_TAG_SEEDS` 那 8 条是电商域的，且库里一条都没有），`columns.tags` 全部为 `[]`。
而标签的加分路径是：列打标签 → 该列**本身**命中标签名才 +0.4；表级 0.5 只要求"某个域并集命中"。

**推论**：如果给表里全是辅助列（`info_time` / `update_user`）的表打「边界信息」标签，
**表级 0.5 会生效，但列级一分不多**——用户问的「新能源出力」在 `ele_value_total` 上是 0 分。
所以**表格里的业务列必须自己打标签**，不能指望"给表打一个标签就全好了"。

**③ 现有标签词表是电商域的，电力域没有词**

`domain:trade / customer / product / finance / supply / hr / behavior / marketing`，
对山西电力库（`objects.domain` 多为「能源能耗」「设备物联」）零覆盖。
要么按 `objects.domain` 收敛一组 `domain:power`，要么不改标签、只用别名+关键词。
