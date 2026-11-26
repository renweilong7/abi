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

| 文件 | 改动 |
|---|---|
| `src/server/semantic/lexicon.ts` | **新增**：词表构建、问题切分、双向匹配 |
| `src/server/semantic/retrieve.ts` | 核心重写：词典匹配替代字符撞串；列级打分；Top-4 聚合；输出全部启用列；`confidence` |
| `src/server/semantic/prompt.ts` | 按新契约渲染：表头带相关度与命中依据；列带别名/标签；去掉指标/术语/时间维度/关联章节 |
| `src/server/semantic/ask.ts` | 适配精简后的 `RetrievedContext`；trace 展示置信度与命中依据 |
| `scripts/test.ts` | 移除旧分词用例，新增 4 条词典匹配用例（共 79 条） |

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
