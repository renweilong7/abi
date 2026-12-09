# `search_assets` 召回升级实施方案

> **状态：已实施（2026-12-09）。** 本文保留为规格与验收依据。
> 落地后的现状说明见 §11；实现时对规格的修正见 §12；仍需用回归集校准的项见 §13。

本文是可直接交给实现型 AI 执行的工程规格。目标是修正 `search_assets` 当前的词语匹配、排序和可解释性，不重做 Agent、数据域或跨库查询架构。

## 1. 已确认的设计基线

1. 模型在调用工具前已提取检索实体；工具收到的是关键词或关键词短语，不是完整自然语言问题。
2. `search_assets` 不再对关键词做中文 bigram/trigram 拆分，不从输入词静默生成碎片。
3. `domains` 与 `datasourceIds` 都可选。省略表示在当前用户全部可访问范围内搜索；指定时作为范围过滤条件，不作为相关度加分项。
4. `search_assets` 只做资产召回与证据说明。全景浏览交给 `browse_catalog`；表结构、默认筛选和粒度交给 `get_table_detail`；关联分析交给 `get_table_relations`；执行交给 `execute_sql`。
5. 业务域是表级导航信息，字段标签是字段语义信息，两者不可互换。

## 2. 历史调用暴露的问题

依据 `data/abi.db` 的 11 个 turn、12 次 `search_assets` 调用：

- 搜索“出清量价”时，短片段匹配召回了“容量价格”类资产，同时 `unmatchedTokens` 仍报告“出清量价”。
- 搜索“持仓 电量 电价”时，高频的“电量 / 电价”将泛相关表推到前列；目标持仓表不在前五项中。
- 搜索“中长期持仓量 long_positions”时，96 点价格表排第一，目标持仓表排第二；重复的“中长期”注释和字段片段累计抬高了宽泛匹配。
- 初始搜索被限制在山西数据源，而持仓资产实际位于 VPP 数据源。这是范围选择问题，不能靠调高词项分数解决。

以上历史记录用于构造回归案例，不直接视为所有用户的普遍行为结论。

## 3. 工具入参与兼容策略

### 3.1 新入参

```ts
{
  keywords?: string[];       // 新参数，推荐；每项是完整关键词 / 短语
  domains?: string[];        // 可传 domainId 或稳定 key；多个域取并集
  datasourceIds?: string[];  // 多数据源取并集
  topK?: number;             // 候选表总量上限，默认 10，范围 1..50
  query?: string;            // 旧参数兼容期使用，作为一个完整关键词，不拆词
  datasourceId?: string;     // 旧参数兼容期使用
}
```

规则：

- `keywords` 与旧 `query` 至少提供一个。两者同时提供时报 `invalid_input`，避免含义不清。
- 提供 `keywords` 时数组不能为空，且每个元素 trim 后不能为空；不在工具里 split 字符串。
- 只提供旧 `query` 时转换为 `[query.trim()]`。这是**字段形状兼容**，不是旧检索语义兼容：旧调用里用空格拼接的多个关键词不会被拆开，因此必须先迁移 ABI 内部 Agent、调试页和评测调用方到 `keywords` 数组，再启用新匹配器。
- `datasourceId` 与 `datasourceIds` 同时提供时报 `invalid_input`；仅提供旧单值时转换为单元素数组。
- 空的 `domains` / `datasourceIds` 数组视为无效输入，不解释成全局搜索。全局搜索必须省略该参数。
- 工具描述将 `keywords` 标为唯一推荐参数。旧 `query` 只作为单个短语兼容入口；外部 MCP 调用方若过去用空格拼多个词，必须迁移为数组后才能获得等价召回。确认调用方迁移后，再单独移除旧参数。

## 4. 范围解析

在做词典匹配前，先完成授权范围加载和范围过滤：

1. 先用现有 `loadVisibleScope` 计算用户可访问、纳入问数的表和字段，不能在过滤前读取或暴露不可见资产。
2. `datasourceIds` 是数据源白名单；省略时使用全部可访问数据源。
3. `domains` 每项解析为稳定的 domain ID（兼容解析 key）；未知值返回 `invalid_input`，错误信息不得泄露不可见资产。
4. 同时传域和数据源时，普通表候选取交集：表必须属于所传数据源之一，且所属域属于所传域之一。
5. 省略 `domains` 时包含所有已归域和未归类表。传入 `domains` 时只包含所选域表，不把未归类表隐式塞进某个域。
6. `domain` 是过滤器，删除当前对 `domain.name` 的 query 子串加分逻辑。
7. `certified` 不构成召回资格。无词项命中时，即使表已认证，也不能返回为搜索候选。

全局兜底由 Agent 决定：域内没有命中或关键关键词未命中时，Agent 可以省略 `domains` 再搜。工具返回范围摘要和逐关键词结果，供 Agent 决定是否兜底；不要在工具内部自动二次全局搜索。

## 5. 关键词匹配

### 5.1 不改共享匹配器

`matchLexicon` / `splitQuestion` 也被元数据配置页搜索使用。不要直接改变共享匹配器的现有行为，以免影响配置页。为 `search_assets` 新增独立的直接短语匹配函数（放在 `search-assets.ts` 或独立 helper 中）。

### 5.2 规范化与匹配定义

对输入关键词和词典条目做相同的轻量规范化：Unicode NFKC、转小写、trim、合并连续空白、统一常见全角 / 半角标点。保留中文字符、英文字母、数字和标识符中的 `_`；不做分词、词干化、编辑距离或 n-gram。

每个关键词独立与一个完整词典条目比较：

- `exact`：规范化后完全相等，匹配强度 `1.0`。
- `phrase_contains`：完整关键词作为连续字符串出现在完整词典条目中，匹配强度 `0.85`。
- 其他情况：不命中。不要仅凭二字 / 三字重叠产生候选。

匹配方向固定为「**输入关键词包含于词典条目**」。不要因为词典里的短词出现在更长输入里，就把短词当成同等强度命中；例如“出清量价”不能只因包含常见词“电价”就得分。

如果需要词义扩展，只使用词典中显式维护的别名 / 关键词条目。返回理由必须说明原关键词、命中的词典条目和字段类型；不在本阶段引入 embedding 或自动 LLM 改写。

## 6. 候选与排序

### 6.1 普通表候选的字段信号初始权重

以下权重只用于普通表的 `tableScore`，不包括指标候选分数。以现有 lexicon entry 为基础，为 `search_assets` 建立明确的字段权重。以下是初始值，必须保留为命名常量，后续用回归集校准：

| 命中字段 | 初始权重 |
| --- | ---: |
| 表物理名 / 表显示名 / 表别名 | 3.0 |
| 字段名 / 字段显示名 / 字段别名 | 2.0 |
| 字段业务标签 | 2.5 |
| 表或字段关键词 | 1.5 |
| 表 / 字段注释和描述 | 0.5 |
| 样例值 | 0（不参与本轮资产召回） |

注释可以补充证据，但不能依靠注释短片段单独形成强候选。标签是明确的治理语义，权重大于一般注释。

### 6.2 避免重复证据和高频词主导

对每张表、每个输入关键词：

1. 收集该关键词在表名及该表字段上的所有命中。
2. 只取加权后最强的一条作为该关键词对该表的贡献；同一关键词在多列、多条注释重复出现不重复累加。
3. 对同一表命中的多个不同关键词分别计分，并返回每项证据。
4. 加一个有上限的 IDF 因子，降低在很多可见表中都出现的泛词影响：

```text
idf(k) = 1 + min(1, ln((N + 1) / (df(k) + 1)) / ln(N + 1))
keywordScore(table, k) = bestFieldWeight × matchStrength × idf(k)
tableScore = Σ keywordScore(table, each distinct input keyword)
```

其中 `N` 是当前过滤范围内的表数，`df(k)` 是当前范围内至少有一个词典条目命中关键词 `k` 的不同表数。`idf` 限制在 `[1, 2]`，不得因小样本产生极大分数。

5. 不给“已认证”增加召回分；可在完全同分时把认证表作为稳定 tie-breaker。
6. 不按域做加分，不做 per-domain topK 配额。最终按全局 `tableScore` 排序并限制到 `topK` 张候选表。
7. 若表没有任何关键词的有效证据，不返回该表。

### 6.3 指标与跨表依赖

- 保留当前指标召回和完整口径能力，不在本次任务中重新设计指标公式模型。
- 指标匹配仍基于派生字段自己的 `key` / `displayName` / 别名 / 关键词。指标名 / key / 别名的初始权重是 `3.0`，用于指标自己的 `metricScore` 和 `metrics[]` 排序；它不属于 §6.1 的普通表字段权重。
- **指标命中的分数不转移给任何依赖表。**移除当前把派生字段放进普通 `scorable` 集合、再通过 `bonusObjectIds` 给输入表加表分的路径。否则“客单价”会把 fact_orders 的 `tableScore` 当成直接文本命中；多表指标还会给每张依赖表复制一份高权重，和表自身的相关性混为一谈。
- 指标命中后，在该 `metrics[]` 项下返回结构化 `requiredTables`（objectId、datasourceId、schemaName、tableName、domainId / domainName），Agent 据此调用 `get_table_detail`。这些是“计算该指标所需的表”，不是由关键词直接召回的 `tables[]` 候选，也不参与 `tableScore` 或 `topK`。
- 因此只命中指标时，允许 `tables[]` 为空、`metrics[]` 有结果；例如搜索“客单价”可返回客单价指标和其 `requiredTables`，不必把 fact_orders 伪装成关键词命中的表。
- **不要用派生字段的 `objectId` 挂靠表决定指标所属域。**它是存储 / 挂靠位置；域相关性应从 `derived.inputs` 解析出真实依赖字段，再映射到依赖表及其域。若指标没有可解析依赖表，传 `domains` 时不返回该指标，并在诊断信息中说明依赖缺失（不可泄露用户无权访问的对象）。
- 没有传 `domains` 时，只要指标自身命中且所有依赖表可访问，就可返回指标；`datasourceIds` 若有传入，要求全部依赖表都在所选数据源范围内，否则不返回该指标。
- 传入 `domains` 时，指标只有在**至少一个真实依赖表属于所选域**时才可返回。即使指标的挂靠表在所选域，只要没有任何依赖表在所选域，也不因挂靠位置而返回。
- 若指标至少有一个依赖表在所选域，且其它依赖表在别的域，但所有依赖表仍可访问，则可以返回指标，并标记 `scopeStatus: "cross_domain_dependencies"`；列出完整 `tableNames` / `tableDomains` 及 `outOfDomainTableNames`。这表示“域内命中了一个跨域指标，需要域外依赖”，不是说域外表也被域内召回。
- `tables[]` 始终严格遵守传入的 `domains` 与 `datasourceIds` 过滤；域外依赖只能作为 `metrics[]` 的依赖说明出现，不能混入普通表候选、不能参与普通表排序，也不能计入 `topK`。
- `topK` 限制候选表数。指标输出也需设置独立上限（默认同 `topK`），并在响应中标识截断情况，防止响应无界增长。

## 7. 返回结构与解释性

保留现有 `tables`、`metrics` 顶层结构，增加或明确以下字段：

```ts
{
  scope: {
    datasourceIds: string[];
    domains: { id: string; key: string; name: string }[];
    includesUnclassified: boolean;
  };
  tables: [{
    // 现有表字段
    matchedKeywords: string[];
    matchReasons: [{
      keyword: string;
      field: string;       // tableName / displayName / alias / columnName / tag / comment ...
      matchedTerm: string;
      matchMode: "exact" | "phrase_contains";
      strength: number;
    }];
    rawScore: number;
    score: number;         // 为旧消费者保留；文档标明仅是本次结果内相对值
  }];
  keywordMatches: [{
    keyword: string;
    status: "matched" | "weak_match" | "unmatched";
    matchedTableCount: number;
    matchedMetricCount: number;
  }];
  metrics: [{
    // 现有完整指标口径字段
    rawScore: number; // 仅与其它指标比较，不与 tables[].rawScore 比
    scopeStatus?: "in_scope" | "cross_domain_dependencies";
    requiredTables: { objectId: string; datasourceId: string; schemaName: string; tableName: string; domainId?: string; domainName: string }[];
    tableNames: string[];
    tableDomains: { tableName: string; domainId?: string; domainName: string }[];
    outOfDomainTableNames: string[];
  }];
  unmatchedTokens: string[]; // 兼容旧消费方；内容严格来自 keywordMatches.status="unmatched"
  truncated: boolean;
}
```

要求：

- `keywordMatches` 是未命中判断的唯一计算来源；不得再单独用一套 exact-only 字符覆盖逻辑重算 `unmatchedTokens`。
- `matchedKeywords` 能显示一张表命中了哪些关键词，防止模型把只命中“电量”的表误认为同时覆盖“持仓、电价”。
- `matchReasons` 说明命中字段、原关键词、命中词条和完整 / 子串模式，方便模型和用户诊断排序。
- `score` 仅供同次候选相对比较；`rawScore` 是本次新算法分数。不要声称它已具备跨查询置信度校准。

## 8. 实施文件与步骤

按顺序执行，完成每一步后检查类型和调用方：

1. **`src/server/tools/search-assets.ts`**：升级 Zod 输入；添加旧参数归一化；处理多数据源和域范围；新增直接短语 matcher；拆分普通表 / 指标两套分数，移除指标依赖表加分；新增关键词命中状态、指标 `requiredTables` 和范围信息；更新工具描述。
2. **`src/server/search/lexicon.ts`**：仅当需要复用类型 / 规范化 helper 时做最小抽取；不要改变现有 `matchLexicon`、`splitQuestion` 或 `searchMetadataTree` 的行为。
3. **`src/server/tools/access-scope.ts` / `src/server/govern/field-assets.ts`**：复用现有权限和域读取逻辑；不要再实现第二套域继承规则。添加 domain 过滤 helper 时必须测试 inherited domain 和 unclassified 口径。
4. **`src/server/agent/system-prompt.ts`**：写明模型应传 `keywords`；域明确时传域 ID，域不明确时省略域；多域问题按业务子问题拆分调用；域内缺关键资产时可全局兜底。
5. **`src/app/api/recall/route.ts`、`src/app/(console)/metadata/recall/recall-client.tsx`、`scripts/test-tools.ts`、`db/ecom/eval/`**：检索所有直接调用和调试 UI，迁移到新参数；兼容期保留旧 API 参数适配。
6. **工具返回消费端**：搜索 `matchReasons`、`unmatchedTokens`、`rawScore` 的所有引用，保证新增结构不破坏 MCP、Agent 轨迹和召回调试页。

不要改 `browse_catalog`、`get_table_detail`、`get_table_relations`、`execute_sql` 的职责或实现，除非类型迁移确有必要。

## 9. 必须加入的回归验收

使用现有 `scripts/test-tools.ts` / `db/ecom/eval` 测试设施，不另造运行器。至少验证：

1. `keywords: ["出清量价"]` 能命中名称 / 别名中连续包含该短语的表；只包含“容量价格”的表不能因“量价”碎片命中。
2. `keywords: ["持仓", "电量", "电价"]` 的结果逐表列出命中关键词；只命中“电量”的表不得显示成覆盖“持仓、电价”。
3. `keywords: ["中长期持仓量", "long_positions"]` 时，目标持仓表的表名 / 显示名证据胜过仅靠重复“中长期”注释的 96 点价格表。
4. 只命中指标词时，指标得到自己的 `metricScore`；该分数不抬高任何依赖表的 `tableScore`，指标 `requiredTables` 列出所需表。
5. 指标分数只用于 `metrics[]` 内部排序，不与表分数混排；`keywordMatches` 将指标命中计入 `matchedMetricCount`。
6. 未传 `domains` 时，搜索当前用户全部可访问数据源和域，包含未分类表。
7. 指定 `domains` 后，域外表不会进入 `tables`；同时指定数据源后结果是域与数据源交集。
8. 未归类表不会被隐式归入任何指定域；省略域的全局搜索仍可召回它。
9. 已认证但没有任何有效关键词命中的表不会出现在结果里。
10. 指定域内命中一个跨域指标时，指标可以出现在 `metrics[]`，并标记域外依赖；域外依赖不能出现在 `tables[]`。
11. 指标挂靠表在指定域、但所有真实输入依赖表都在域外时，不返回该指标。
12. `datasourceIds` 被指定且指标任一依赖表位于范围外时，不返回该指标。
13. `keywordMatches` 与兼容字段 `unmatchedTokens` 一致；每个关键词的命中状态可追踪。
14. 旧 `query: "出清量价"` 按一个完整短语匹配，不按空格或中文字符拆词；旧 `datasourceId` 兼容映射为单元素范围。
15. 元数据配置页的 `searchMetadataTree` 行为没有变化。
16. 未授权数据源 / 域不能通过传参越权或泄露资产名称。

完成后报告改动文件、兼容行为、验收结果和仍未校准的权重。不要把新增的同义词 / embedding / Agent 自动扩展作为本任务范围。

## 10. 不在本次实现范围

- 向量 / embedding 检索、拼写纠错、自动 LLM query rewrite。
- 修改模型实体提取逻辑或把 `search_assets` 改成完整问句检索。
- 改造跨库 SQL、JOIN 关系或工作区血统。
- 删除旧 `query` 参数；需待所有调用方迁移后另开兼容清理。
- 用这批 11 个 turn 声称证明整体搜索质量；它们只提供问题样例和回归线索。

---

> **§11–§13 是实施后追加的**：§1–§10 是原始规格（未改动，作为验收依据），
> §11 记录落地现状与验收结果，§12 记录实现时对规格的修正，§13 列出仍未校准的项。

## 11. 实施记录（现状）

以本文为规格落地，改动如下。**规格里被实现细节修正的地方在 §12 单独列出。**

| 文件 | 改动 |
| --- | --- |
| `src/server/tools/search-assets.ts` | 全文重写匹配 / 打分 / 输出：`keywords[]` + 旧参数归一化、直接短语匹配器（`normalizeTerm` / `matchKeywordToTerm`）、`TABLE_FIELD_WEIGHTS` 权重常量、每关键词取最强 + 上限 IDF、指标自有 `metricScore`（不转移给依赖表）、`requiredTables` / `scopeStatus`、`keywordMatches` / `unmatchedTokens` / `scope` / `truncated` |
| `src/server/tools/access-scope.ts` | 新增 `loadVisibleScopeMulti(ctx, requested?)`：多数据源白名单取并集。授权判定仍只有这一处实现，`loadVisibleScope` 变成它的单值包装（行为不变） |
| `src/server/search/lexicon.ts` | **未改**（§5.1 的要求）。配置页 `searchMetadataTree` 行为不变 |
| `src/server/agent/system-prompt.ts` | 第 2 条重写：传 `keywords`、域是范围过滤、多域按子问题拆分并发调用、`unmatched` 时去域兜底、`matchedKeywords` / `requiredTables` 怎么读 |
| `src/app/api/recall/route.ts` | 入参改为可重复的 `kw[]` / `domains[]` / `datasourceId`；旧的 `q` 仍接受（作为一个关键词） |
| `src/app/(console)/metadata/recall/{page,recall-client}.tsx` | 关键词胶囊输入（回车加入）、业务域下拉、逐关键词状态卡；删掉「分词结果」面板（新匹配器不切词，展示分词只会误导） |
| `src/server/agent/run-stream.ts` | 证据 `why` 兼容新旧两种 `matchReasons` 形状（历史 turn 仍会回放旧结构） |
| `scripts/test-tools.ts` | 纯函数单测（规范化 / 精确 / 子串 / 反方向 / 无 n-gram / IDF）+ `data/abi.db` 上的 §9 回归 + 临时库用例 |
| `scripts/fixtures/search-assets-tempdb.ts` | **新增**：临时 SQLite 夹具，覆盖真实库里不存在的指标路径（自有分数、依赖表、域外依赖、跨数据源、停用域、继承域、未归类、部分授权） |
| `db/ecom/eval/{run,tests.json}` | 调用方迁到 `keywords`；新增 `T04b–T04e`；运行器新增 `setup[]`（多次前置调用）与断言 `error` / `every_where` / `not_contains` / `length` / `arrays_equal` / `pre_equal` |

### 验收结果

- `npx tsx scripts/test-tools.ts`：**51 passed / 1 failed**。唯一失败是 `browse_catalog · 数据地图（未分类）`
  —— 改动前即失败（`data/abi.db` 里没有未分类表），本次按约定未动它。
- `npm test`：其余 12 个测试文件全绿；`npm run build`、`tsc --noEmit` 通过。
- `db/ecom/eval` 新增的 `T04b–T04e` **未在本机执行**：该套件需要 PostgreSQL 业务库
  （`bash db/ecom/reset.sh` + `npx tsx db/ecom/eval/setup.ts`），本机没有 Docker / psql。
  新增的断言种类与 `setup[]` 已做类型检查，但需要有一份 PG 环境才能算真正跑过。

## 12. 实现时对规格的修正（需知会）

1. **§6.1 的「注释不能单独形成强候选」按字面执行，结果比预期更强。**
   注释类命中只在该表对该关键词**已有强证据**时才并入（作为 `supports`，不计分，权重恒低于强字段）。
   原因是实测：问「持仓」时 `vpp_medium_long_positions`（显示名「中长期持仓量」）里的「持仓」
   **只**出现在列注释里，键名是 `electricity`、无别名、无关键词 —— 允许注释单独命中会让一批
   「中长期持仓X」的表凭一条注释进入候选。代价是：一个概念若**只在**注释里有，它就是 `unmatched`，
   模型会去换词（而不是拿到一批注释证据）。这是把噪声换成明确缺口信号的取舍，若回归集显示召回不足，
   应优先补治理侧的别名 / 关键词，而不是放开注释。
2. **`metricComment` 权重取 0.5**，与「表 / 字段注释」同档（§6.1 只给了两档示例）。
3. **指标排序的 IDF 与表候选共用同一个 `df(k)`**（当前范围内命中该关键词的表数）。
   指标不进入 `df` 的统计 —— 否则一个指标词会把 `df` 抬高、压低它在表侧的权重。
4. **`weak_match` 只有一种成因**：范围内确实有表提到该关键词，但都只有注释证据。
   由于第 1 条，这类表**不会**出现在 `tables[]` 里，所以该状态只表达「词有了但没有可信资产」。
5. **`topK` 同时限制 `tables[]` 与 `metrics[]`**（指标上限默认同 `topK`），
   任一被截断就置 `truncated: true`。
6. **旧 `query` 与 `keywords` 互斥、`datasourceId` 与 `datasourceIds` 互斥**，
   同时给出时报 `invalid_input`，不做「优先用新的」这种静默取舍。
7. JSON Schema 里**没有** `required` 字段：兼容期必须同时接受 `keywords` 与 `query`，
   「至少给一个」由运行时 `refine` + `normalizeSearchInput` 保证。

## 13. 仍未校准的项（下一轮）

- `TABLE_FIELD_WEIGHTS` 全部是 §6.1 给的**初始值**，没有用回归集校准过。校准顺序建议：
  先测基线 Recall@6 / MRR，再逐项调（表名 3.0 与标签 2.5 的相对大小最值得先看）。
- `PHRASE_CONTAINS_STRENGTH = 0.85` 同样是拍定的；它与 IDF 上限 2 的交互（子串命中 + 低 df
  能否超过精确命中 + 高 df）没有实测。
- 没有分域的 topK 配额，也没有自动兜底 —— 这两件事按 §4 / §6.2 交给了 Agent，是否够用要看 Agent 轨迹。
- 「只在注释里出现」的概念有多少（第 12.1 条的代价），需要用真实问题集统计后再决定要不要调整。
