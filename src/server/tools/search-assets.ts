/**
 * T2 · search_assets
 *
 * 意图：统一语义搜索 —— 把用户的业务概念（"退货率"、"客户名"、"GMV"）映射到治理资产。
 *
 * 词表与打分规则见 lexicon.ts。四类资产的定位不同（见 docs/semantic-assets-concept.md）：
 *   - 表 / 列：主体，命中决定「查哪张表」
 *   - 指标（metric）：**能算**的资产，命中后应带出完整口径
 *   - 业务术语（glossary）：**只能解释**的资产，命中后仅作说明，不生成 SQL 条件
 * 每个条目都附带 `matchReasons`，让 Agent 能解释「为什么推荐这张表」。
 *
 * 一个工具返回四类资产，而不是拆成 search_tables / search_columns / search_metrics / search_glossary：
 * Agent 无法预判业务概念落在哪个注册表，拆开只会让它盲猜式地连调 4 次（设计文档 §2）。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { datasources, objects, columns as cols, glossary, metrics, semanticTables, semanticTerms, fieldTags } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { parseJson } from "@/lib/utils";
import { tableAllowed } from "@/server/policy/access";
import { loadFieldsOfTables, type Field } from "@/server/fields/store";
import { buildLexicon, matchLexicon, significantTokens, splitQuestion, type LexiconEntry, type LexiconHit } from "@/server/search/lexicon";
import { columnRuleAction } from "./policy";
import type { ColumnRule } from "@/server/db/schema";
import type { MatchReason, ToolContext } from "./context";

export const searchAssetsInput = z.object({
  query: z.string().min(1).describe("用户的问题或业务关键词，例如「上月各品类退货率」"),
  datasourceId: z.string().optional().describe("限定只搜某个数据源；省略则搜全部可访问的数据源"),
  topK: z.number().int().min(1).max(50).optional().describe("每类资产返回条数上限，默认 10"),
});

export type SearchAssetsInput = z.infer<typeof searchAssetsInput>;

export type SearchAssetsOutput = {
  tables: {
    objectId: string;
    datasourceId: string;
    schemaName: string;
    /** 物理表名（写 SQL 用这个） */
    name: string;
    displayName: string;
    description: string;
    domain: string;
    certified: boolean;
    matchReasons: MatchReason[];
    /** 该表下匹配到的字段摘要（最多 5 个），帮 Agent 判断是不是目标表 */
    matchedColumns: {
      name: string;
      displayName: string;
      semanticType: string;
      role: string;
      matchReasons: MatchReason[];
    }[];
    /** 综合相关性分数（0~1，按本次结果的最高分归一） */
    score: number;
    /** 未归一的原始分，便于 Agent 判断强弱差异 */
    rawScore: number;
  }[];
  /**
   * 指标：命中后会带出**完整口径**，模型无需再单独调 get_metric_definition。
   *
   * 两种形态并存（过渡期）：
   *   - kind = "derived"：新模型，指标是派生字段，带结构化公式与输入
   *   - 无 kind / 旧字段：历史 metrics 表的指标，只带 agg
   */
  metrics: (
    | {
        id: string;
        kind: "derived";
        code: string;
        name: string;
        key: string;
        description: string;
        inputs: { alias: string; fieldId: string; tableName?: string; resolvedAlias: string }[];
        formula: unknown;
        dataType: string;
        format: string;
        unit: string;
        status: string;
        tableName?: string;
        score: number;
        matchReasons: MatchReason[];
      }
    | {
        id: string;
        kind?: undefined;
        code: string;
        name: string;
        description: string;
        agg: string;
        tableName?: string;
        score: number;
        matchReasons: MatchReason[];
      }
  )[];
  glossary: {
    id: string;
    term: string;
    definition: string;
    synonyms: string[];
    /** 绑定的字段 */
    bindings: { datasourceId: string; object: string; column: string }[];
    score: number;
    matchReasons: MatchReason[];
  }[];
  /** 问题里没命中任何治理资产的片段：Agent 据此判断「这张库根本答不了」而不是硬猜 */
  unmatchedTokens: string[];
};

/** 表级打分权重（与 retrieve.ts 保持一致，改了要两边一起改） */
const TOP_FIELD_HITS = 4;
const TABLE_DOMAIN_BONUS = 0.5;
const TAG_BONUS_CAP = 0.6;
const SAMPLE_BONUS = 0.8;

export async function searchAssets(input: SearchAssetsInput, ctx: ToolContext): Promise<SearchAssetsOutput> {
  const topK = input.topK ?? 10;
  const query = input.query.trim();
  const lowerQ = query.toLowerCase();

  /* ---------------------------------------------------------------- 可见范围 */

  const allSources = await db.select({ id: datasources.id, name: datasources.name }).from(datasources);
  const sourceIds = input.datasourceId ? allSources.filter((d) => d.id === input.datasourceId).map((d) => d.id) : allSources.map((d) => d.id);
  if (sourceIds.length === 0) return { tables: [], metrics: [], glossary: [], unmatchedTokens: [] };

  /** 每个数据源各自算一次访问计划：grant 是数据源维度的 */
  const plans = new Map<string, Awaited<ReturnType<ToolContext["accessPlan"]>>>();
  for (const id of sourceIds) plans.set(id, await ctx.accessPlan(id));

  const allObjects = await db.select().from(objects).where(inArray(objects.datasourceId, sourceIds));
  const visible = allObjects.filter((o) => {
    const plan = plans.get(o.datasourceId);
    return plan ? tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name) : false;
  });
  const visibleIds = new Set(visible.map((o) => o.id));
  const visibleById = new Map(visible.map((o) => [o.id, o]));

  const semTables = visible.length
    ? await db.select().from(semanticTables).where(and(inArray(semanticTables.objectId, [...visibleIds]), eq(semanticTables.enabled, 1)))
    : [];
  const semByObject = new Map(semTables.map((s) => [s.objectId, s]));

  const allCols = visible.length ? await db.select().from(cols).where(inArray(cols.objectId, [...visibleIds])) : [];
  const enabledCols = allCols.filter((c) => c.enabled === 1);

  /**
   * 派生字段（指标）：与原生列同一批可见表。
   *
   * 它们是字段的子类（docs/field-entity-design.md），所以**走同一条召回通路**：
   * 命中派生字段 = 命中它所属表的"相关列"，表级打分自然生效。
   * 已废弃的派生字段不参与召回。
   */
  const derivedFieldList: Field[] = (await loadFieldsOfTables([...visibleIds]))
    .filter((f) => f.kind === "derived" && f.enabled && f.derived?.status !== "deprecated");

  const tagRows = await db.select().from(fieldTags);
  const tagMap = new Map(tagRows.filter((t) => t.enabled === 1).map((t) => [t.key, t]));

  /* ---------------------------------------------------------------- 列级权限 */

  /** 列规则（来自数据范围的 columnRules）：deny 的列不参与匹配也不返回 */
  const actionFor = (objectId: string, columnName: string): "mask" | "deny" | null => {
    const o = visibleById.get(objectId);
    if (!o) return null;
    const plan = plans.get(o.datasourceId);
    if (!plan) return null;
    const rules: ColumnRule[] = plan.scope.scopes.flatMap((s) => s.columnRules);
    return columnRuleAction(rules, o.datasourceId, o.name, o.schemaName, columnName);
  };
  const matchableCols = enabledCols.filter((c) => actionFor(c.objectId, c.name) !== "deny");

  /* ---------------------------------------------------------------- 指标与术语 */

  const semIds = semTables.map((s) => s.id);
  const metricRows = semIds.length ? await db.select().from(metrics).where(inArray(metrics.semanticTableId, semIds)) : [];
  const metricList = metricRows.filter((m) => m.status !== "deprecated");

  const glossaryRows = (await db.select().from(glossary)).filter((g) => g.status !== "deprecated");

  /* ---------------------------------------------------------------- 建词表 */

  const entries: LexiconEntry[] = [];
  // 表：中文名 + 物理表名
  for (const o of visible) {
    const objectId = o.id;
    if (o.displayName) entries.push({ term: o.displayName, kind: "displayName", targetId: objectId, targetType: "table", weight: 1.2 });
    entries.push({ term: o.name, kind: "tableName", targetId: objectId, targetType: "table", weight: 1.2 });
  }
  // 列：列名 / 中文名 / 别名 / 关键词 / 标签 / 注释
  for (const c of matchableCols) {
    if (c.name) entries.push({ term: c.name, kind: "name", targetId: c.id, targetType: "column", weight: 1.0 });
    if (c.displayName) entries.push({ term: c.displayName, kind: "displayName", targetId: c.id, targetType: "column", weight: 0.9 });
    for (const a of parseJson<string[]>(c.aliases, [])) entries.push({ term: a, kind: "alias", targetId: c.id, targetType: "column", weight: 0.85 });
    for (const k of parseJson<string[]>(c.keywords, [])) entries.push({ term: k, kind: "keyword", targetId: c.id, targetType: "column", weight: 0.5 });
    for (const key of parseJson<string[]>(c.tags, [])) {
      const t = tagMap.get(key);
      if (!t) continue;
      entries.push({ term: t.name, kind: "tag", targetId: c.id, targetType: "column", weight: 0.4, domain: t.domain });
      if (t.domain && t.domain !== t.name) {
        entries.push({ term: t.domain, kind: "tag", targetId: c.id, targetType: "column", weight: 0.4, domain: t.domain });
      }
    }
    if (c.comment) entries.push({ term: c.comment, kind: "comment", targetId: c.id, targetType: "column", weight: 0.35 });
  }
  /**
   * 派生字段（指标）：**作为列**进词表，与原生列共用同一套打分与 matchReasons。
   *
   * 这是本轮统一的核心：指标不再是一套独立的 targetType / 权重 / 输出分支，
   * 而是字段的一种。命中它，就等于命中它所属表的列 → 表级打分自然得到加分。
   */
  const derivedById = new Map(derivedFieldList.map((f) => [f.id, f]));
  for (const f of derivedFieldList) {
    const d = f.derived;
    entries.push({ term: f.key, kind: "name", targetId: f.id, targetType: "column", weight: 1.3 });
    if (f.displayName) entries.push({ term: f.displayName, kind: "name", targetId: f.id, targetType: "column", weight: 1.35 });
    if (d?.code) entries.push({ term: d.code, kind: "keyword", targetId: f.id, targetType: "column", weight: 0.9 });
    for (const a of f.aliases) entries.push({ term: a, kind: "alias", targetId: f.id, targetType: "column", weight: 1.15 });
    for (const k of f.keywords) entries.push({ term: k, kind: "keyword", targetId: f.id, targetType: "column", weight: 0.55 });
    for (const key of f.tags) {
      const t = tagMap.get(key);
      if (!t) continue;
      entries.push({ term: t.name, kind: "tag", targetId: f.id, targetType: "column", weight: 0.45, domain: t.domain });
    }
    if (d?.description) entries.push({ term: d.description, kind: "comment", targetId: f.id, targetType: "column", weight: 0.4 });
  }

  /**
   * 旧 metrics 表（历史兼容）：过渡期内仍作为 metric 进词表，
   * 等全部指标重建为派生字段后即可删除。
   */
  const metricById = new Map(metricList.map((m) => [m.id, m]));
  for (const m of metricList) {
    entries.push({ term: m.name, kind: "name", targetId: m.id, targetType: "metric", weight: 1.3 });
    for (const s of parseJson<string[]>(m.synonyms, [])) {
      entries.push({ term: s, kind: "alias", targetId: m.id, targetType: "metric", weight: 1.1 });
    }
    if (m.code) entries.push({ term: m.code, kind: "keyword", targetId: m.id, targetType: "metric", weight: 0.9 });
  }
  const glossaryById = new Map(glossaryRows.map((g) => [g.id, g]));
  for (const g of glossaryRows) {
    entries.push({ term: g.term, kind: "name", targetId: g.id, targetType: "glossary", weight: 1.1 });
    for (const s of parseJson<string[]>(g.synonyms, [])) {
      entries.push({ term: s, kind: "alias", targetId: g.id, targetType: "glossary", weight: 0.95 });
    }
  }
  // 人工维护的同义词（semantic_terms）：直接指向表/列/指标，权重由治理人员配置
  const termRows = await db.select().from(semanticTerms);
  const tableRefByTerm = new Map<string, string>();
  for (const t of termRows) {
    const inScope = !t.datasourceId || sourceIds.includes(t.datasourceId);
    if (!inScope) continue;
    if (t.targetType === "table" && visibleIds.has(t.targetRef)) {
      entries.push({ term: t.term, kind: "alias", targetId: t.targetRef, targetType: "table", weight: t.weight ?? 1 });
    } else if (t.targetType === "metric" && metricById.has(t.targetRef)) {
      entries.push({ term: t.term, kind: "alias", targetId: t.targetRef, targetType: "metric", weight: t.weight ?? 1 });
    } else if (t.targetType === "column") {
      const [objectId] = t.targetRef.split(".");
      if (objectId && visibleIds.has(objectId)) {
        entries.push({ term: t.term, kind: "alias", targetId: t.targetRef, targetType: "column", weight: t.weight ?? 1 });
      }
    }
    tableRefByTerm.set(t.term, t.targetRef);
  }

  const lexicon = buildLexicon(entries);

  /* ---------------------------------------------------------------- 匹配 */

  const hits = matchLexicon(query, lexicon);
  const unmatchedTokens = hits.length > 0 ? freeFragments(query, hits) : significantTokens(splitQuestion(query));

  const colHits = new Map<string, LexiconHit[]>();
  const tableHits = new Map<string, LexiconHit[]>();
  const metricHits = new Map<string, LexiconHit[]>();
  const glossaryHits = new Map<string, LexiconHit[]>();
  for (const h of hits) {
    const bucket =
      h.entry.targetType === "column" ? colHits : h.entry.targetType === "table" ? tableHits : h.entry.targetType === "metric" ? metricHits : glossaryHits;
    const arr = bucket.get(h.entry.targetId) ?? [];
    arr.push(h);
    bucket.set(h.entry.targetId, arr);
  }

  /* ---------------------------------------------------------------- 列级打分 */

  const colById = new Map(allCols.map((c) => [c.id, c]));

  /**
   * 统一的可打分集合：原生列 + 派生字段（指标）。
   *
   * 派生字段被适配成「列的形状」，好让它走完全相同的打分段与表级加分：
   *   - id / objectId / stats 语义与列一致
   *   - 它没有采样统计，stats 为空即可
   * 这样「指标命中不参与表排序」这个老问题在结构上就不存在了。
   */
  type ScorableField = {
    id: string;
    objectId: string;
    name: string;
    displayName: string;
    semanticType: string;
    role: string;
    tags: string;
    stats: string;
    /** 派生字段专用：命中后输出到 metrics 段 */
    derived?: Field;
  };
  const scorable: ScorableField[] = [
    ...matchableCols.map((c) => ({
      id: c.id,
      objectId: c.objectId,
      name: c.name,
      displayName: c.displayName,
      semanticType: c.semanticType,
      role: c.role,
      tags: c.tags,
      stats: c.stats,
    })),
    // 派生字段（指标）：适配成列的形状，走完全相同的打分与表级加分
    ...derivedFieldList.map((f) => ({
      id: f.id,
      objectId: f.objectId,
      name: f.key,
      displayName: f.displayName,
      semanticType: f.semanticType,
      role: f.role,
      tags: JSON.stringify(f.tags),
      stats: "{}",
      derived: f,
    })),
  ];

  const columnScore = new Map<string, number>();
  const columnReasons = new Map<string, MatchReason[]>();

  const sampleHits = (c: ScorableField): MatchReason[] => {
    const stats = parseJson<{ samples?: unknown[] }>(c.stats, {});
    const out: MatchReason[] = [];
    for (const raw of stats.samples ?? []) {
      const s = String(raw);
      if (s.length < 2) continue;
      if (!lowerQ.includes(s.toLowerCase())) continue;
      out.push({ kind: "sample", text: s, token: s, strength: 1 });
    }
    return out;
  };

  for (const c of scorable) {
    const reasons: MatchReason[] = [];
    let score = 0;
    let tagBonus = 0;
    for (const h of colHits.get(c.id) ?? []) {
      const w = h.entry.weight * h.strength;
      if (h.entry.kind === "tag") {
        tagBonus = Math.min(tagBonus + w, TAG_BONUS_CAP);
        continue;
      }
      score += w;
      reasons.push(toReason(h));
    }
    score += tagBonus;
    for (const r of sampleHits(c)) {
      score += SAMPLE_BONUS * r.strength;
      reasons.push(r);
    }
    if (score > 0) {
      columnScore.set(c.id, score);
      columnReasons.set(c.id, reasons);
    }
  }

  /* ---------------------------------------------------------------- 表级打分 */

  // 表级加分按「这张表下所有可打分字段」聚合：原生列 + 派生字段一并计入
  const colsByObject = new Map<string, ScorableField[]>();
  for (const c of scorable) {
    const arr = colsByObject.get(c.objectId) ?? [];
    arr.push(c);
    colsByObject.set(c.objectId, arr);
  }

  const tableScored = visible.map((o) => {
    const reasons: MatchReason[] = [];
    let score = 0;
    for (const h of tableHits.get(o.id) ?? []) {
      score += h.entry.weight * h.strength;
      reasons.push(toReason(h));
    }

    const objCols = colsByObject.get(o.id) ?? [];
    const matched = objCols
      .map((c) => ({ col: c, score: columnScore.get(c.id) ?? 0 }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    for (const x of matched.slice(0, TOP_FIELD_HITS)) {
      score += x.score;
      reasons.push(...(columnReasons.get(x.col.id) ?? []));
    }

    // 表级业务域 = 启用列标签 domain 的并集（列 → 表单向推导）
    const domains = new Set<string>();
    for (const c of objCols) {
      for (const key of parseJson<string[]>(c.tags, [])) {
        const t = tagMap.get(key);
        if (t?.domain) domains.add(t.domain);
      }
    }
    for (const d of domains) {
      if (lowerQ.includes(d.toLowerCase())) {
        score += TABLE_DOMAIN_BONUS;
        reasons.push({ kind: "tag", text: d, token: d, strength: 1 });
        break;
      }
    }

    if (o.certified) score += 0.5;
    return { o, score: Number(score.toFixed(3)), reasons, matched };
  });

  const maxTableScore = Math.max(0, ...tableScored.map((t) => t.score));
  const tables = tableScored
    .filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((t) => ({
      objectId: t.o.id,
      datasourceId: t.o.datasourceId,
      schemaName: t.o.schemaName,
      name: t.o.name,
      displayName: t.o.displayName || t.o.name,
      description: t.o.description || t.o.comment,
      domain: t.o.domain,
      certified: t.o.certified === 1,
      matchReasons: dedupeReasons(t.reasons),
      matchedColumns: t.matched.slice(0, 5).map((x) => ({
        name: x.col.name,
        displayName: x.col.displayName || x.col.name,
        semanticType: x.col.semanticType,
        role: x.col.role,
        matchReasons: dedupeReasons(columnReasons.get(x.col.id) ?? []),
      })),
      // 归一化到 0~1：Agent 看分数就知道「这张表和第一名差多少」
      score: maxTableScore > 0 ? Number((t.score / maxTableScore).toFixed(3)) : 0,
      rawScore: t.score,
    }));

  /* ---------------------------------------------------------------- 指标 / 术语输出 */

  const scoreOf = (bucket: Map<string, LexiconHit[]>, id: string) =>
    (bucket.get(id) ?? []).reduce((sum, h) => sum + h.entry.weight * h.strength, 0);

  /**
   * 派生字段（指标）命中 → 输出**完整口径**。
   *
   * 这里把公式、输入、推导类型一起给出去，模型拿到就能直接写 SQL，
   * 不必再单独调一次 get_metric_definition（旧设计里口径不随召回下发，是最大缺口）。
   */
  const derivedMetricItems = [...colHits.keys()]
    .map((id) => {
      const f = derivedById.get(id);
      if (!f || !f.derived) return null;
      const obj = visibleById.get(f.objectId);
      const typeOfRef = (fieldId: string) => {
        const alias = f.derived!.inputs.find((i) => i.fieldId === fieldId)?.alias;
        return alias ?? "(未命名)";
      };
      return {
        id: f.id,
        kind: "derived" as const,
        code: f.derived.code || f.key,
        name: f.displayName || f.key,
        key: f.key,
        description: f.derived.description,
        /** 输入：公式里引用到的字段（别名 → 真实字段） */
        inputs: f.derived.inputs.map((i) => ({
          alias: i.alias,
          fieldId: i.fieldId,
          /** 跨表时这里会指向别的表，模型据此决定是否 JOIN */
          tableName: (() => {
            const inputField = derivedFieldList.find((x) => x.id === i.fieldId);
            const inputObj = inputField ? visibleById.get(inputField.objectId) : undefined;
            return inputObj?.name;
          })(),
          resolvedAlias: typeOfRef(i.fieldId),
        })),
        /** 结构化公式（可直接展开成 SQL） */
        formula: f.derived.formula,
        /** 输出类型与格式：由公式推导，用户可覆盖 */
        dataType: f.dataType,
        format: f.derived.formatOverride || (f.dataType === "percentage" ? "percent" : f.dataType === "integer" ? "integer" : "number"),
        unit: f.derived.unit,
        status: f.derived.status,
        tableName: obj?.name,
        score: Number(scoreOf(colHits, id).toFixed(3)),
        matchReasons: dedupeReasons((columnReasons.get(id) ?? [])),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  const metricItems = [...metricHits.keys()]
    .map((id) => {
      const m = metricById.get(id);
      if (!m) return null;
      const st = semTables.find((s) => s.id === m.semanticTableId);
      const obj = st ? visibleById.get(st.objectId) : undefined;
      return {
        id: m.id,
        code: m.code,
        name: m.name,
        description: m.description,
        agg: m.agg,
        tableName: obj?.name,
        score: Number(scoreOf(metricHits, id).toFixed(3)),
        matchReasons: dedupeReasons((metricHits.get(id) ?? []).map(toReason)),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  const glossaryItems = [...glossaryHits.keys()]
    .map((id) => {
      const g = glossaryById.get(id);
      if (!g) return null;
      return {
        id: g.id,
        term: g.term,
        definition: g.definition,
        synonyms: parseJson<string[]>(g.synonyms, []),
        bindings: parseJson<{ datasourceId: string; object: string; column: string }[]>(g.bindings, []).filter(
          (b) => sourceIds.includes(b.datasourceId) && visible.some((o) => o.name === b.object),
        ),
        score: Number(scoreOf(glossaryHits, id).toFixed(3)),
        matchReasons: dedupeReasons((glossaryHits.get(id) ?? []).map(toReason)),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  // 派生字段（新）排在前，旧 metrics 表（历史兼容）排在后
  return { tables, metrics: [...derivedMetricItems, ...metricItems], glossary: glossaryItems, unmatchedTokens };
}

/* ------------------------------------------------------------------ 辅助 */

function toReason(h: LexiconHit): MatchReason {
  const kind: MatchReason["kind"] =
    h.entry.kind === "tableName"
      ? "tableName"
      : h.entry.targetType === "metric"
        ? "metric"
        : h.entry.targetType === "glossary"
          ? "glossary"
          : (h.entry.kind as MatchReason["kind"]);
  return { kind, text: h.entry.term, token: h.token, strength: Number(h.strength.toFixed(2)) };
}

/** 同一词条只留最强的一条，避免 Agent 读到重复解释 */
function dedupeReasons(list: MatchReason[]): MatchReason[] {
  const map = new Map<string, MatchReason>();
  for (const r of list) {
    const key = `${r.kind}|${r.text}|${r.token}`;
    const prev = map.get(key);
    if (!prev || r.strength > prev.strength) map.set(key, r);
  }
  return [...map.values()].sort((a, b) => b.strength - a.strength).slice(0, 8);
}

/** 问题里没被任何词表项覆盖的片段（供 Agent 判断能力缺口） */
function freeFragments(query: string, hits: LexiconHit[]): string[] {
  const lower = query.toLowerCase();
  const used = new Array(lower.length).fill(false);
  for (const h of hits) {
    if (h.match !== "exact") continue;
    const idx = lower.indexOf(h.token.toLowerCase());
    if (idx >= 0) for (let i = idx; i < idx + h.token.length; i++) used[i] = true;
  }
  const out: string[] = [];
  for (const run of query.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const text = run[0];
    const base = run.index ?? 0;
    let start = -1;
    for (let i = 0; i <= text.length; i++) {
      const covered = i < text.length && used[base + i];
      if (!covered && start < 0) start = i;
      if ((covered || i === text.length) && start >= 0) {
        const frag = text.slice(start, i);
        if (frag.length >= 2) out.push(frag);
        start = -1;
      }
    }
  }
  return [...new Set(out)].slice(0, 10);
}

export const searchAssetsTool = {
  name: "search_assets",
  description:
    "统一的语义搜索：把业务概念（如「退货率」「客户名」「本月 GMV」）映射到治理资产，一次返回 表 / 指标 / 业务术语 三类候选，每条都带 matchReasons 说明命中原因。" +
    "拿到候选表后应再用 get_table_detail 获取字段与默认筛选；命中指标要调 get_metric_definition 确认口径。" +
    "不要用它猜数据：分数为 0 的资产不会返回，unmatchedTokens 表示库里没有对应资产。",
  input: searchAssetsInput,
  handler: searchAssets,
};
