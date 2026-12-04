# 字段级召回资产：别名 / 关键词 / 标签

> 目标：把字段级召回从"整表文本拼串 + 子串扫描"改造成"按字段结构化打分 + 可追溯"。
> 配套阅读：[ask-data-flow.md](ask-data-flow.md) §2（召回现状）、§7C（召回质量观察点）。
> 本文档是**方案**，不是现状描述；现状见上文。

---

## 0. 一句话总结

给字段加三个属性，**三者的作用方向完全不同**：

| 属性 | 一句话 | 方向 |
|---|---|---|
| **别名 alias** | 字段的另一个名字，**保义** | 提准（等价替换） |
| **关键词 keyword** | 字段的检索线索，**不保义** | 提召回（联想扩展） |
| **标签 tag** | 字段的分类与约束，**不是检索词** | 过滤与路由（含负向） |

> **混用三者是最大风险。** 别名当关键词用会制造口径错误，关键词当别名用会污染 prompt，标签当关键词用会退化成自由文本。

---

## 1. 数据模型改动

### 1.1 新增列（`columns` 表）

沿用 `migrate.ts` 的**幂等补列**机制（`PRAGMA table_info` 探测 + `ALTER TABLE`），不引入新的迁移框架。

```sql
-- src/server/db/migrate.ts 的 COLUMNS 数组追加三条
ALTER TABLE columns ADD COLUMN aliases   TEXT NOT NULL DEFAULT '[]'; -- JSON string[]
ALTER TABLE columns ADD COLUMN keywords  TEXT NOT NULL DEFAULT '[]'; -- JSON string[]
ALTER TABLE columns ADD COLUMN tags      TEXT NOT NULL DEFAULT '[]'; -- JSON string[]，受控词表
```

对应 `src/server/db/schema.ts` 的 `columns` 定义：

```ts
aliases: text("aliases").notNull().default("[]"),
keywords: text("keywords").notNull().default("[]"),
tags: text("tags").notNull().default("[]"),
```

**为什么放 `columns` 而不放 `semantic_terms`：**

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| 放 `semantic_terms`（`targetType="column"`） | 复用现有表 | ① 别名/关键词是**字段固有属性**而非"词条映射"；② 无法表达唯一性约束（同表内别名冲突）；③ 标签是受控枚举，塞进 `(term, targetRef)` 模型很别扭；④ `semanticTerms` 会被"查某个词对应哪些列"反查，与"取某列的全部别名"的访问模式冲突 | ❌ |
| 放 `columns`（JSON 数组） | 一次 `SELECT * FROM columns` 全拿到，无额外 join；和 `role`/`classification` 同类；符合"字段属性"语义 | 无法按单个关键词建索引（但召回本来就是全量内存扫描，无影响） | ✅ 推荐 |

> `semantic_terms` 继续保留，语义不变：**跨表/跨指标的叫法映射**（例如"GMV"→ 指标）。
> **字段级的"这个词就是这一列"统一走 `columns.aliases`，不再往 `semantic_terms` 里堆。**

### 1.2 标签受控词表（新增表）

```ts
/** 字段标签词表：受控枚举，禁止自由文本（自由文本会立即退化成关键词） */
export const fieldTags = sqliteTable("field_tags", {
  id: id(),
  /** 标签标识：metric | dimension | time | id | subject:order | constraint:sensitive ... */
  key: text("key").notNull().unique(),
  label: text("label").notNull(),          // 展示名，如「度量」
  /** subject 业务主题 | semantic 语义角色 | constraint 约束（负向） */
  category: text("category").notNull().default("semantic"),
  description: text("description").notNull().default(""),
  enabled: integer("enabled").notNull().default(1),
});
```

内置初始词表（seed）：

| key | label | category | 语义 |
|---|---|---|---|
| `metric` | 度量 | semantic | 可聚合数值，问题含"多少/总额/平均"时强加分 |
| `dimension` | 维度 | semantic | 可分组筛选 |
| `time` | 时间 | semantic | 时间轴，问题含时间词时加分 |
| `id` | 标识 | semantic | 主键/外键，**不应**作为度量召唤 |
| `subject:*` | 业务主题 | subject | 如 `subject:order`=订单域 |
| `constraint:sensitive` | 敏感 | constraint | 强降权 |
| `constraint:internal` | 仅内部 | constraint | 强降权 |

**`columns.tags` 里只允许存词表里存在的 `key`；保存时校验，未知 key 拒绝。**

---

## 2. 打分公式

### 2.1 前提：字段级独立打分，不再拼串

**现状（`retrieve.ts:243-244`）：**

```ts
const colText = objCols.map((c) => `${c.name} ${c.displayName} ${c.comment}`).join(" ");
s += scoreText(sig, [{ text: colText, weight: 0.55 }]);
```

**问题**：所有字段混成一串，命中 `price` 和命中 `remark` 拿同样的分；无法回答"这张表是因为哪个字段被召回的"。

**改造后**：每个字段独立算分，再按 Top-K 聚合到表。

### 2.2 单个字段的得分

```ts
type FieldHit = {
  column: string;       // 字段名
  score: number;        // 本字段贡献
  reasons: string[];    // "别名『售价』" / "关键词『金额』" / "标签<度量>+问题含聚合意图"
};

function scoreColumn(col: ColumnAsset, q: QuerySignals): FieldHit | null
```

```
fieldScore =
    match(col.name, 1.00)                       // 物理字段名：最强
  + match(col.displayName, 0.90)                // 中文名
  + Σ match(alias, 0.85)    for alias in aliases     // 别名：≈字段名（保义）
  + Σ match(keyword, 0.55) for kw in keywords        // 关键词：联想（不保义）
  + tagBonus(tags, q)                                // 标签：见 2.3
  + match(col.comment, 0.40)                         // 注释：降为辅助信号
```

**与现状的关键差异：注释从 ×0.55（与字段名同级）降为 ×0.40（低于别名和关键词）。**
理由：注释是自然语言，噪声最大；别名/关键词是人工声明的，噪声最小。**现在的权重关系是反的。**

### 2.3 三个关键函数

#### `match(text, baseWeight)` —— 匹配强度 + 长度归一

沿用 `tokenize` + `significant` 产出 `sig`，但**匹配要有档次**，并引入 **TF 饱和 + IDF**：

```ts
// 一维：单条文本的匹配强度
function matchStrength(sig: string[], text: string): { exact: number; partial: number } {
  const t = text.toLowerCase();
  let exact = 0, partial = 0;
  for (const tok of sig) {
    if (!t.includes(tok)) continue;
    // 整词边界命中 > 子串命中
    const bounded = new RegExp(`(^|[^a-z0-9_\\u4e00-\\u9fa5])${escape(tok)}([^a-z0-9_\\u4e00-\\u9fa5]|$)`).test(t);
    const w = tok.length >= 3 ? 1.0 : 0.7;   // 短 token 可信度低（"金额"比"额"强）
    if (bounded) exact += w; else partial += 0.6 * w;
  }
  return { exact, partial };
}

// TF 饱和 + IDF + 长度归一
function match(sig: string[], text: string, baseWeight: number, idf: IdfIndex): number {
  if (!text) return 0;
  const { exact, partial } = matchStrength(sig, text);
  const raw = exact * 1.0 + partial * 0.6;
  // TF 饱和：命中 1 个词拿满分的 70%，2 个 91%，3 个 97%
  const saturated = 1 - Math.pow(0.3, raw || 0);
  // 长度归一：越长的文本越容易撞词，按字段长度衰减
  const lenNorm = 1 / Math.sqrt(1 + Math.max(0, text.length - 8) / 40);
  // 问题 token 的平均 IDF：全是"高频无信息词"时整体压低
  const idfFactor = clamp(avgIdf(sig, idf) / maxIdf, 0.4, 1.0);
  return baseWeight * saturated * lenNorm * idfFactor;
}
```

**IDF 语料边界（必须先在实现前定下来）：**

| 量 | 定义 |
|---|---|
| 语料库 | **当前数据源全部 `objects`（`missing=0`）的、`enabled=1` 的 `columns`** 的 `name/displayName/aliases/keywords/comment` 分词集合，**不含未纳入问数的表** |
| 文档数 N | 上述表的数量 |
| df(t) | 包含 token t 的**表**数量 |
| `idf(t)` | `log(1 + N / (1 + df(t)))` |
| 缓存 | 按 `datasourceId` 缓存，**表/字段/治理资产变更时失效**（写路径 `invalidateRecallCache(dsId)`） |

> 用"表"而非"字段"作文档单位是有意的：一个词在**所有表的所有字段**里都出现 = 无信息量（"金额"），而在少数几张表里出现 = 有区分度。

#### `tagBonus(tags, q)` —— 标签的加分/降权

标签**不按文本匹配**，而按"问题意图"与"字段角色"的对应关系：

```ts
function tagBonus(tags: string[], q: QuerySignals): number {
  // 负向约束优先：命中即强降权，任何正向加分不能抵消
  if (tags.some((t) => CONSTRAINT_TAGS.has(t))) return NEGATIVE_HARD; // -3
  let b = 0;
  if (q.aggregate && tags.includes("metric"))  b += 1.2;  // "多少/总额/平均/合计"
  if (q.groupBy   && tags.includes("dimension")) b += 0.8;
  if (q.timeScoped && tags.includes("time"))  b += 0.6;
  if (q.aggregate && tags.includes("id"))     b -= 0.8;   // 聚合问题不应召唤 ID
  if (tags.some((t) => t.startsWith("subject:")) && q.domainHits(t)) b += 0.5;
  return b;
}
```

`QuerySignals` 由 `tokenize` 之后**纯规则**产出（不调模型）：

```ts
function deriveSignals(sig: string[]): QuerySignals {
  return {
    aggregate:  /多少|总额|合计|总计|平均|最大|最小|数量|金额/.test(q) || sig.some(isAggWord),
    groupBy:    /按|各|每|分组|分/.test(q),
    timeScoped: /本月|上月|今年|去年|季度|周|日|天|月|年|近\d+/.test(q),
  };
}
```

**`role` 与标签的关系**：`role` 是已有属性，**不删除**；构建字段资产时**把 `role` 映射进标签**（`metric`→`metric`、`dimension`→`dimension`），再与人工加的标签取并集。**标签是 role 的超集，不是替代**——这样老数据无需迁移即可获得收益。

#### 表级聚合

```ts
// 只取贡献最大的 K 个字段（避免"字段多的大表"因为列多自动占优）
const fieldHits = objCols.map(scoreColumn).filter(Boolean).sort(desc).slice(0, 3);
const fieldScore = fieldHits.reduce((a, h) => a + h.score, 0);
```

> **为什么只取 Top-3 字段**：现状是全量累加（`retrieve.ts:243`），宽表靠"列多"天然占优——这是"大表总被召回"的结构性原因之一。Top-K 聚合切断这个偏置。

### 2.4 表级总分（替换 `retrieve.ts:236-262`）

```
tableScore =
    match(表名+中文名+注释+描述, 1.6)          // 保留，但走新的 match()
  + match(domain, 0.6)
  + fieldScore                                 // ← 新的字段级结构化得分
  + 术语绑定命中  +1.6                         // 保留（后续改为按绑定精度加权）
  + 语义同义词    +2 / +1                      // 保留（后续改为按命中强度加权）
  + certified     +0.5
  + pinned        +2.5
  + popularity    +min(pop/50, 0.6)
```

**阈值改造（替换硬编码 `>0.8`）：**

```
passThreshold = max(0.8, bestScore * 0.45)      // 相对阈值：与第一名的分差超过 55% 即淘汰
```

**零命中兜底改造（替换 `retrieve.ts:279-285`）：**

兜底**不再返回"热度最高 3 张表"**，而是返回 `confidence: "low"` + 空表，由编排层转澄清（见 §5）。

---

## 3. 改动点清单（`retrieve.ts`）

| 位置 | 现状 | 改动 |
|---|---|---|
| L89-105 `tokenize` | 无变更 | 保留（后续可换分词器，不影响本方案） |
| L117-132 `scoreText` | `indexOf` + 线性长度奖励 | **新增** `match()` / `matchStrength()` / IDF，`scoreText` 保留但降级为内部工具 |
| L163-165 读字段 | 只读 | 增加 `aliases/keywords/tags` 字段（同一查询，无额外开销） |
| L236-262 表打分 | 字段拼串 ×0.55 | **按字段 Top-3 聚合**，每个字段带 `reasons` |
| L264-268 阈值 | 硬编码 `>0.8` | 相对阈值 |
| L279-285 兜底 | 热度/认证 top3 | 返回 `confidence:"low"`，转澄清 |
| L339-342 `showColumns` | 只影响展示 | **同时影响打分**（白名单外字段不参与字段级打分），消除"能命中但不给看"的不一致 |
| L352 列截断 | 按 `position` | **按字段得分排序**取前 `maxCols`，与召回同频 |
| 新 | — | `idf` 索引构建 + 按数据源缓存 + 失效钩子 |
| 返回类型 | `RetrievedContext` | 增加 `confidence: "high" \| "medium" \| "low"`、`tables[].reasons`、`fieldHits` |

---

## 4. Prompt 的影响

| 资产 | 是否进 prompt | 理由 |
|---|---|---|
| 别名 | ✅ 作为"也叫：售价、价格"附在字段行 | 帮模型理解业务叫法（**只做理解提示，不触发口径计算**） |
| 关键词 | ❌ **不进 prompt** | 关键词不保义（`price` 的关键词有"成本"），写进 prompt 会让模型把成本当单价算 |
| 标签（约束类） | ✅ "禁止用于聚合/敏感字段" | 安全边界必须让模型知道 |
| 标签（主题/角色类） | ✅ 合并进现有的 `<指标:可聚合>` 标记 | 避免与 `role` 给模型两套说法 |

**`prompt.ts:78-87` 的字段行改造示例：**

```
- `price` [decimal] <度量> 单价，也叫：售价、价格
- `id_card` [varchar] <标识:敏感> 身份证号
```

---

## 5. 置信度与编排（`ask.ts`）

`RetrievedContext.confidence` 的判定：

```ts
type Confidence = "high" | "medium" | "low";

// high：至少 1 张表字段级强命中（fieldScore 贡献 ≥ 1.0）且与第 2 名分差 ≥ 30%
// medium：有命中但不满足 high
// low：零命中（原兜底分支）
```

编排改动（`ask.ts:209` 附近）：

```ts
if (ctx.tables.length === 0) {
  // 沿用现有 blocked 分支
}
if (ctx.confidence === "low") {
  // 新增：转 clarify，「请说明要统计的业务对象（如订单/客户/商品）」+ 附可见表名清单
  return clarify(...);
}
```

> 这一步把"零召回被兜底塞表硬答"（现状最糟的症状）变成"问用户"。**它依赖 §2 的相对阈值，必须同批上线。**

---

## 6. 治理界面（表详情页）

位置：`src/app/(console)/sources/[id]/tables/[tableId]/table-client.tsx` 的字段编辑区。

每个字段增加三行输入：

| 控件 | 形态 | 校验 |
|---|---|---|
| 别名 | 标签输入框（chip），1~5 个 | **同表内唯一**；与 `name`/`displayName` 重复时提示 |
| 关键词 | 标签输入框（chip），≤10 个 | 与别名重复时提示（应挪到别名） |
| 标签 | 多选（从 `field_tags` 词表选） | 未知 key 拒绝；约束类标签需 `catalog:write` 权限 |

**接口改动（`src/app/api/semantic/route.ts`）：**

```ts
POST { action: "update_column_assets", objectId, columnName, aliases, keywords, tags }
```

新增 `add_column_asset` / `delete_column_asset` 用于单条增删（便于审计粒度），写入时 `logAudit`。

**冲突检测（保存时同步返回 warning，不阻断）：**

- 同一数据源内，某别名挂在多个字段上 → "该别名有歧义，建议只保留一个或改为关键词"
- 某关键词在 ≥50% 的表里出现 → "该关键词无区分度（IDF 过低），对召回几乎无帮助"

> 第二条直接把 IDF 的口径反馈给治理人员，**这是治理闭环的关键**——现在没有这个反馈，词表只能凭感觉加。

---

## 7. 可观测性

`recall` span 的 trace 明细增加（`ask.ts:160-170`）：

```
表：order(4.2) sales(2.1)        ← 带分数
命中来源：
  order ← 字段 price：别名『售价』(1.4) + 关键词『金额』(0.9)
  order ← 字段 amount：注释命中 (0.4)
置信度：high（分差 50%）
IDF 生效：『订单』『金额』已降权（df/N > 60%）
```

**新增按 run 的召回质量指标（配合 `docs/ask-data-flow.md` §7D 观察点 19）：**

- 召回后未进 prompt 的候选数（截断率）
- `low` 置信度占比（= 本应澄清的比例）
- 字段级命中中，别名/关键词/注释各贡献的比重（**衡量治理投入的实际回报**）

---

## 8. 分阶段落地

| 阶段 | 内容 | 可独立验证的收益 | 风险 |
|---|---|---|---|
| **P0** | 加 3 个列 + `field_tags` 表 + 治理界面 | 治理人员能录入，无行为变化 | 无 |
| **P1** | `match()` 改造（强度 + TF 饱和 + 长度归一）+ 字段级独立打分 + Top-3 聚合 | 修复"大表总被召回""差一字跳变" | 中：分数分布整体变化，需重建基线 |
| **P2** | IDF + 相对阈值 | 修复"高频词到处撞""阈值不可解释" | 中：需要缓存与失效机制 |
| **P3** | 标签加分/降权 + `confidence` + 澄清分支 | 修复"零召回被兜底硬答"；约束标签止血 | 高：改变了编排行为，需产品确认 |
| **P4** | 列截断按得分排序、`showColumns` 对齐打分 | 修复"相关列看不到" | 低 |

**每阶段前后必须留同一份问题集跑对照**（建议 30~50 条真实问题，标注"正确答案该用哪些表/字段"），否则 P1~P3 的分数变好变坏都无法判断。

---

## 9. 明确不做（及原因）

| 不做 | 原因 |
|---|---|
| 给关键词/别名加 embedding | 见 §10 决策点；在缺少评测集与置信度体系前，语义匹配会把"可诊断的错"变成"不可诊断的错" |
| 把标签做成自由文本 | 会立即退化成关键词，失去"约束"能力 |
| 别名允许重复挂多字段 | 歧义化后会退化成关键词 |
| 让关键词进 prompt | 不保义，会污染口径 |
| 依赖 `semantic_terms` 存字段别名 | 校验/唯一性/访问模式都不匹配 |

---

## 10. 三个必须先拍板的决策点

1. **别名唯一性**：同表唯一，还是同数据源唯一？
   建议**同表唯一 + 跨表冲突仅警告**（跨数据源唯一不现实，业务系统同名很正常）。
2. **约束类标签的判定**：`constraint:sensitive` 是"降权"还是"直接排除"？
   建议**降权（−3）**，因为已完成列级 `deny` 字段本来就不会进召回；标签是补充，不该越权做权限决策。
3. **IDF 语料边界**：以"数据源全部表"还是"已纳入问数的表"为语料？
   建议**已纳入问数的表**（未纳入的表不参与召回，算进 IDF 会稀释区分度）。

---

## 11. 验收口径

| 指标 | 现状 | 目标 |
|---|---|---|
| 目标表在 top-6 的比例 | 待测 | ≥ 90% |
| 无关表进入 prompt 的条数 / 次 | 待测 | 下降 ≥ 50% |
| `low` 置信度 → 澄清率 | 0（无此分支） | 应澄清的都澄清 |
| 治理资产（别名/关键词）被召回的次数 | 0（不存在） | 可统计，且与人工预期一致 |
| 单次召回耗时 | 待测 | 不劣于现状（+10% 以内） |
