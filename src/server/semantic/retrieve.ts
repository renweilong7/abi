/**
 * 治理上下文检索（Retrieval-Augmented NL2SQL 的 R 部分）
 *
 * 与“把整库 DDL 丢给大模型”的做法不同，这里先根据用户问题，
 * 从治理资产里召回最相关的语义：
 *   指标口径 → 业务术语 → 已认证表 → 命中字段 → 同义词 → 表关联
 * 召回结果既用于压缩 prompt（提升准确率、降低成本），
 * 也用于生成可解释的“这次问数用了哪些治理资产”面板。
 */
import { db } from "@/server/db";
import { objects, columns as cols, glossary, metrics, semanticTables, semanticTerms, semanticRelations } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { parseJson } from "@/lib/utils";
import { parseCols } from "@/server/govern/relation-cols";
import { parseConditions, type RelationCondition } from "@/server/govern/relation-conditions";
import { buildLexicon, matchLexicon, unmatchedFragments, type LexiconEntry, type LexiconHit } from "./lexicon";
import { loadFieldTags } from "@/server/govern/field-assets";
import type { AccessPlan } from "@/server/policy/access";
import { tableAllowed } from "@/server/policy/access";
import type { ColumnRule } from "@/server/db/schema";

/** 一次命中的来源（可解释性：trace 与治理闭环都依赖它） */
/** 列级标签加分封顶：多标签叠加不刷分（docs/field-recall-assets-v2-concept.md §3.6） */
export const TAG_BONUS_CAP = 0.6;
/** 表级业务域并集命中的加分（替代原 domain ×0.6 裸子串匹配） */
export const TABLE_DOMAIN_BONUS = 0.5;

export type MatchReason =
  | { kind: "name"; text: string; token: string; strength: number }
  | { kind: "displayName"; text: string; token: string; strength: number }
  | { kind: "alias"; text: string; token: string; strength: number }
  | { kind: "keyword"; text: string; token: string; strength: number }
  | { kind: "sample"; text: string; token: string; strength: number }
  | { kind: "comment"; text: string; token: string; strength: number }
  | { kind: "tag"; text: string; token: string; strength: number; domain: string }
  | { kind: "tableName"; text: string; token: string; strength: number }
  /** 用户已确认使用此表（来自澄清作答，不是检索命中） */
  | { kind: "confirmed"; text: string; token: string; strength: number };

export type ColumnContext = {
  name: string;
  dataType: string;
  semanticType: string;
  role: string;
  displayName: string;
  comment: string;
  /** 字段召回资产（输出给下游模型，帮助它理解业务叫法） */
  aliases: string[];
  keywords: string[];
  tags: { key: string; name: string; domain: string }[];
  /** 该列对本问题的相关性；未命中为 0 */
  score: number;
  /** 命中原因；未命中为空数组 */
  matchedBy: MatchReason[];
};

export type TableContext = {
  id: string;
  datasourceId: string;
  schema: string;
  name: string;
  displayName: string;
  comment: string;
  domain: string;
  certified: boolean;
  columns: ColumnContext[];
  /** 表级相关性分数 */
  score: number;
  /** 该表为什么被召回 */
  matchedBy: MatchReason[];
  /** 用户在澄清里明确选择了这张表（会加分，并在 prompt 里标注为「★用户已确认」） */
  confirmed?: boolean;
  /**
   * 列级权限处理结果（只用于解释性展示）：
   *   masked  — 允许查询但会被遮蔽
   *   denied  — 直接被移除，不进入下游任何环节
   */
  maskedColumns?: string[];
  deniedColumns?: string[];
};

export type MetricContext = {
  id: string;
  code: string;
  name: string;
  description: string;
  agg: string;
  expression: string;
  metricColumn: string;
  unit: string;
  format: string;
  extraFilter: string;
  semanticTableId: string | null;
};

/** 命中表之间的关联关系（已按「多端 → 一端」归一方向） */
export type RelationContext = {
  /** 多端的表名（与 TableContext.name 一致，即物理表名） */
  leftTable: string;
  /** 与 rightColumns 按下标配对的列数组（支持复合键） */
  leftColumns: string[];
  rightTable: string;
  rightColumns: string[];
  /** 写进 ON 的附加条件（如 一端.status = 1） */
  conditions: RelationCondition[];
  joinType: string;
  cardinality: string;
};

/**
 * 召回输出契约（见 docs/recall-design.md §2）
 *
 * 只有表和列——指标、术语、同义词、关联关系当前阶段都不维护，不进入召回。
 * 下游拿到的是「候选表 + 完整列结构 + 相关性分数 + 命中原因」，
 * 由模型自己决定如何拉宽 / 是否澄清。
 */
export type RetrievedContext = {
  datasourceId: string;
  datasourceName: string;
  dialect: string;
  tables: TableContext[];
  notes: string[];
  /**
   * 召回置信度：**仅作提示**，不是硬性门槛。
   * 只看"顶点表与第二名差多少"，是否澄清由模型拿到 DDL 后自己判断。
   */
  confidence: "high" | "medium" | "low";
  /**
   * 问题里没有匹配到任何表/列名的语义片段（中文）。
   *
   * 判断节点据此识别「缺了什么」—— 例如问了「华东区」但候选表里没有地区字段。
   * 由代码算出，比让模型逐列核对更可靠。
   */
  unmatchedTokens: string[];
  /**
   * 全部候选表的打分明细（含未入选的），**只用于解释性展示**（执行轨迹）。
   * 下游模型只读 `tables`，不会看到这个字段。
   */
  candidates?: TableCandidate[];
};

/** 候选表打分快照：解释"为什么这张表被召回/落选" */
export type TableCandidate = {
  id: string;
  name: string;
  displayName: string;
  score: number;
  /** 命中列数 / 启用列数 */
  hitColumns: number;
  totalColumns: number;
  certified: boolean;
  /** 分数构成：一眼看出这 3.4 分是"列命中"还是"会话沿用"挣来的 */
  parts: { columnHits: number; tableName: number; domain: number; certified: number; pinned: number; popularity: number };
  matchedBy: MatchReason[];
};

/** 检索过程的统计信息，只喂给轨迹，不参与召回计算 */
export type RecallStats = {
  /** 沿用给轨迹的键值对（表数、词典规模、命中数 …） */
  metrics: { label: string; value: string; tone?: "default" | "muted" | "warn" | "error" | "success" }[];
};

/**
 * 旧的字符滑窗匹配（tokenize / significant / scoreText）已移除。
 * 实体提取改为词典匹配，见 lexicon.ts 与 docs/recall-design.md §3。
 */

export async function retrieveContext(params: {
  question: string;
  datasourceId: string;
  datasourceName: string;
  dialect: string;
  plan: AccessPlan;
  maxTables?: number;
  /** 会话已有上下文，多轮追问时沿用上一轮的表 */
  pinned?: { tableIds?: string[]; metricIds?: string[] };
  /** 可选的统计回调：用来在执行轨迹里展示检索的输入与规模 */
  stats?: (s: RecallStats) => void;
}): Promise<RetrievedContext> {
  const { question, datasourceId, plan } = params;
  const maxTables = params.maxTables ?? 6;
  const notes: string[] = [];

  const allObjects = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, datasourceId), eq(objects.missing, 0)));

  // ---- 授权过滤
  const visible = allObjects.filter((o) => tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));
  if (visible.length < allObjects.length) {
    notes.push(`已按数据授权过滤，可见 ${visible.length}/${allObjects.length} 张表`);
  }
  const visibleIds = visible.map((o) => o.id);
  const allColumns = visibleIds.length
    ? await db.select().from(cols).where(inArray(cols.objectId, visibleIds))
    : [];

  const glossaryRows = await db.select().from(glossary);
  const termRows = await db.select().from(semanticTerms).where(eq(semanticTerms.datasourceId, datasourceId));
  const semTables = await db.select().from(semanticTables).where(eq(semanticTables.datasourceId, datasourceId));
  const semTableByObject = new Map(semTables.map((s) => [s.objectId, s]));
  const semTableIds = semTables.map((s) => s.id);
  // 关联关系：下面会按「两端都在候选表里」过滤后再交给 prompt
  const relationRows = await db
    .select()
    .from(semanticRelations)
    .where(and(eq(semanticRelations.datasourceId, datasourceId), eq(semanticRelations.enabled, 1)));

  /**
   * 召回范围：表详情里「纳入问数」开关为开的表。
   * 语义层表默认 enabled=1，因此控制该开关的只有开关本身，与表上是否配了时间维度、指标无关。
   * 数据授权仍在其上兜底：授权外的表即便纳入也不会进入召回。
   */
  const recallEnabled = (o: { id: string }) => semTableByObject.get(o.id)?.enabled === 1;
  const eligible = visible.filter(recallEnabled);
  const excluded = visible.length - eligible.length;
  if (excluded > 0) {
    notes.push(`${excluded} 张表未纳入问数，已从召回范围排除`);
  }
  const eligibleIds = new Set(eligible.map((o) => o.id));

  const metricRows = semTableIds.length
    ? (await db.select().from(metrics).where(inArray(metrics.semanticTableId, semTableIds))).filter((m) => {
        const st = semTables.find((s) => s.id === m.semanticTableId);
        return st ? eligibleIds.has(st.objectId) : false;
      })
    : [];

  /* ================================================================
   * 实体提取：词典匹配（Gazetteer）
   * 见 docs/recall-design.md §3
   * ================================================================ */

  const tagList = await loadFieldTags();
  const tagMap = new Map(tagList.map((t) => [t.key, t]));

  // 1) 建词表：全部来自治理资产，因此不会产生"周节""点出"这类伪实体
  const entries: LexiconEntry[] = [];
  for (const o of eligible) {
    if (o.displayName) entries.push({ term: o.displayName, kind: "displayName", targetId: o.id, targetType: "table", weight: 1.2 });
    entries.push({ term: o.name, kind: "tableName", targetId: o.id, targetType: "table", weight: 1.2 });
  }
  for (const c of allColumns) {
    if (c.enabled !== 1 || !eligibleIds.has(c.objectId)) continue;
    if (c.name) entries.push({ term: c.name, kind: "name", targetId: c.id, targetType: "column", weight: 1.0 });
    if (c.displayName) entries.push({ term: c.displayName, kind: "displayName", targetId: c.id, targetType: "column", weight: 0.9 });
    for (const a of parseJson<string[]>(c.aliases, []))
      entries.push({ term: a, kind: "alias", targetId: c.id, targetType: "column", weight: 0.85 });
    for (const k of parseJson<string[]>(c.keywords, []))
      entries.push({ term: k, kind: "keyword", targetId: c.id, targetType: "column", weight: 0.5 });
    for (const key of parseJson<string[]>(c.tags, [])) {
      const t = tagMap.get(key);
      if (t?.enabled) {
        // 标签名与业务域**都**参与匹配（docs/field-recall-assets-v2-concept.md §3.6）
        // name 是标签展示名（"销售交易"），domain 是它归属的业务域；
        // 在初始词表里两者常相同，但细分标签可以是 "退款"/domain="销售交易"。
        entries.push({ term: t.name, kind: "tag", targetId: c.id, targetType: "column", weight: 0.4, domain: t.domain });
        if (t.domain && t.domain !== t.name) {
          entries.push({ term: t.domain, kind: "tag", targetId: c.id, targetType: "column", weight: 0.4, domain: t.domain });
        }
      }
    }
    if (c.comment) entries.push({ term: c.comment, kind: "comment", targetId: c.id, targetType: "column", weight: 0.35 });
  }
  const lexicon = buildLexicon(entries);

  // 2) 在问题中查找命中（双向匹配）
  const hits = matchLexicon(question, lexicon);
  // 未被词典消费的片段：给判断节点判断「能不能回答」用
  const unmatchedTokens = unmatchedFragments(question, lexicon);
  const colHits = new Map<string, LexiconHit[]>();
  const tableHits = new Map<string, LexiconHit[]>();
  for (const h of hits) {
    const bucket = h.entry.targetType === "column" ? colHits : tableHits;
    const arr = bucket.get(h.entry.targetId) ?? [];
    arr.push(h);
    bucket.set(h.entry.targetId, arr);
  }

  /* ---------------------------------------------------------------- 列级打分 */

  /** 样例值匹配：问题里出现某一列的真实取值时，这是极强的指向信号 */
  const sampleHits = (c: typeof allColumns[number]): { token: string; strength: number }[] => {
    const stats = parseJson<{ samples?: unknown[] }>(c.stats, {});
    const samples = (stats.samples ?? []).map((x) => String(x).toLowerCase());
    if (samples.length === 0) return [];
    const lowerQ = question.toLowerCase();
    const out: { token: string; strength: number }[] = [];
    for (const s of samples) {
      if (s.length < 2 || !lowerQ.includes(s)) continue;
      out.push({ token: s, strength: 1.0 });
    }
    return out;
  };

  const columnReasons = new Map<string, MatchReason[]>();
  const columnScores = new Map<string, number>();
  for (const c of allColumns) {
    if (c.enabled !== 1 || !eligibleIds.has(c.objectId)) continue;
    const reasons: MatchReason[] = [];
    let score = 0;

    let tagBonus = 0;
    for (const h of colHits.get(c.id) ?? []) {
      const w = h.entry.weight * h.strength;
      // 标签单独封顶：多标签叠加不刷分（见设计文档 §3.6）
      if (h.entry.kind === "tag") {
        tagBonus = Math.min(tagBonus + w, TAG_BONUS_CAP);
        continue;
      }
      score += w;
      const domain = h.entry.domain ?? "";
      if (h.entry.kind === "alias") reasons.push({ kind: "alias", text: h.entry.term, token: h.token, strength: h.strength });
      else if (h.entry.kind === "keyword") reasons.push({ kind: "keyword", text: h.entry.term, token: h.token, strength: h.strength });
      else if (h.entry.kind === "displayName") reasons.push({ kind: "displayName", text: h.entry.term, token: h.token, strength: h.strength });
      else if (h.entry.kind === "name") reasons.push({ kind: "name", text: h.entry.term, token: h.token, strength: h.strength });
      else if (h.entry.kind === "comment") reasons.push({ kind: "comment", text: h.entry.term, token: h.token, strength: h.strength });
      else reasons.push({ kind: "tag", text: h.entry.term, token: h.token, strength: h.strength, domain });
    }
    score += tagBonus;

    // 样例值：权重 0.80（见设计文档 §4.3）
    for (const sh of sampleHits(c)) {
      score += 0.8 * sh.strength;
      reasons.push({ kind: "sample", text: sh.token, token: sh.token, strength: sh.strength });
    }

    columnScores.set(c.id, score);
    columnReasons.set(c.id, reasons);
  }

  const pinnedTableIds = new Set(params.pinned?.tableIds ?? []);

  /* ---------------------------------------------------------------- 表级打分 */

  /** 表级：命中列取 Top-4 求和，避免"宽表靠列多占优" */
  const TOP_FIELD_HITS = 4;
  const tableScores = new Map<string, number>();
  const tableReasons = new Map<string, MatchReason[]>();
  /** 分数构成（只供解释性展示） */
  const tableParts = new Map<string, TableCandidate["parts"]>();
  for (const o of eligible) {
    const reasons: MatchReason[] = [];
    const parts: TableCandidate["parts"] = { columnHits: 0, tableName: 0, domain: 0, certified: 0, pinned: 0, popularity: 0 };
    let score = 0;

    for (const h of tableHits.get(o.id) ?? []) {
      score += h.entry.weight * h.strength;
      parts.tableName += h.entry.weight * h.strength;
      reasons.push({ kind: "tableName", text: h.entry.term, token: h.token, strength: h.strength });
    }

    const objColScores = allColumns
      .filter((c) => c.objectId === o.id && c.enabled === 1 && (columnScores.get(c.id) ?? 0) > 0)
      .map((c) => ({ id: c.id, score: columnScores.get(c.id)! }))
      .sort((a, b) => b.score - a.score)
      .slice(0, TOP_FIELD_HITS);
    for (const x of objColScores) {
      score += x.score;
      parts.columnHits += x.score;
      reasons.push(...(columnReasons.get(x.id) ?? []));
    }

    // 表级业务域 = 启用列标签 domain 的并集（列 → 表单向推导，只读）
    // 命中问题里出现的业务域 → +0.5
    const objDomains = new Set<string>();
    for (const c of allColumns) {
      if (c.objectId !== o.id || c.enabled !== 1) continue;
      for (const key of parseJson<string[]>(c.tags, [])) {
        const t = tagMap.get(key);
        if (t?.enabled && t.domain) objDomains.add(t.domain);
      }
    }
    const hitDomains = Array.from(objDomains).filter((d) => question.toLowerCase().includes(d.toLowerCase()));
    if (hitDomains.length > 0) {
      score += TABLE_DOMAIN_BONUS;
      parts.domain = TABLE_DOMAIN_BONUS;
      for (const d of hitDomains) reasons.push({ kind: "tag", text: d, token: d, strength: 1, domain: d });
    }

    if (o.certified) {
      score += 0.5;
      parts.certified = 0.5;
    }
    if (pinnedTableIds.has(o.id)) {
      score += 2.5;
      parts.pinned = 2.5;
    }
    if (o.popularity) {
      const pop = Math.min(o.popularity / 50, 0.6);
      score += pop;
      parts.popularity = pop;
    }

    tableScores.set(o.id, score);
    tableReasons.set(o.id, reasons);
    tableParts.set(o.id, parts);
  }

  /* ---------------------------------------------------------------- TopN 筛选 */

  // TopN 是唯一上限：不做阈值过滤，也不做二次截断（见设计文档 §6）
  const allObjCols = (objectId: string) =>
    allColumns.filter((c) => c.objectId === objectId && c.enabled === 1);

  // 指标所在表强制入选（指标口径必须和它所在的表一起给模型）
  const metricTableObjectIds = new Set<string>();
  for (const m of metricRows) {
    if (m.status === "deprecated") continue;
    const st = semTables.find((s) => s.id === m.semanticTableId);
    if (st && eligibleIds.has(st.objectId)) metricTableObjectIds.add(st.objectId);
  }

  const ranked = eligible
    .map((o) => ({ o, s: tableScores.get(o.id) ?? 0 }))
    .sort((a, b) => b.s - a.s);

  // 检索过程的规模统计：只给轨迹用（治理人员据此判断"是词典不够还是打分不正"）
  params.stats?.({
    metrics: [
      { label: "可见表", value: `${visible.length} / ${allObjects.length} 张` },
      { label: "纳入问数", value: `${eligible.length} 张${excluded > 0 ? `（排除 ${excluded} 张）` : ""}` },
      { label: "参与词条", value: `${lexicon.length} 条` },
      { label: "问题命中", value: `${hits.length} 次（整词 ${hits.filter((h) => h.match === "exact").length} / 部分 ${hits.filter((h) => h.match === "partial").length}）` },
      { label: "命中列", value: `${Array.from(columnScores.values()).filter((s) => s > 0).length} 列` },
      { label: "TopN", value: `${maxTables} 张` },
    ],
  });

  // 有分的表先取，然后补上指标表；总量受 TopN 约束
  const selectedMap = new Map<string, typeof eligible[number]>();
  for (const x of ranked) {
    if (selectedMap.size >= maxTables) break;
    if (x.s > 0) selectedMap.set(x.o.id, x.o);
  }
  for (const oid of metricTableObjectIds) {
    if (selectedMap.size >= maxTables) break;
    const o = eligible.find((x) => x.id === oid);
    if (o && !selectedMap.has(oid)) selectedMap.set(oid, o);
  }
  // 一个问题都没命中时也要给出低分的候选，让下游模型看到"DLL 和极低分"自行决定是否澄清，
  // 而不是由召回阶段硬塞热门表（旧逻辑）或直接返回空
  if (selectedMap.size === 0) {
    for (const x of ranked) {
      if (selectedMap.size >= maxTables) break;
      selectedMap.set(x.o.id, x.o);
    }
    notes.push("问题未命中任何治理资产，返回分数最高的候选表供下游判断（置信度 low）");
  }
  const selected = Array.from(selectedMap.values());

  // 置信度：仅作提示，看顶点表与第二名的分差
  const selScores = selected.map((o) => tableScores.get(o.id) ?? 0).sort((a, b) => b - a);
  const gap = selScores.length > 1 && selScores[0] > 0 ? (selScores[0] - selScores[1]) / selScores[0] : selScores[0] > 0 ? 1 : 0;
  const confidence: RetrievedContext["confidence"] = gap >= 0.3 ? "high" : gap >= 0.12 ? "medium" : "low";

  // 指标/术语：当前阶段权重为 0（暂不维护），仅作为元数据随表一起输出
  const pickedMetrics = metricRows.filter((m) => m.status !== "deprecated").slice(0, 5);
  const termHits = glossaryRows.filter((g) => g.status !== "deprecated").slice(0, 4);

  // 已停用的字段：其相关指标不再进入上下文（避免口径里出现不可用字段）
  const disabledColumnNames = new Set(
    allColumns.filter((c) => c.enabled !== 1).map((c) => c.name.toLowerCase()),
  );
  const metricUsesDisabled = (m: typeof metricRows[number]) => {
    if (!m.metricColumn) return false;
    return disabledColumnNames.has(m.metricColumn.toLowerCase());
  };

  // ---- 列级权限：从 scope 里推出遮蔽列
  const maskByCol = new Map<string, "mask" | "deny">();
  for (const s of plan.scope.scopes) {
    for (const r of s.columnRules as ColumnRule[]) {
      if (r.datasourceId !== datasourceId) continue;
      maskByCol.set(`${r.table}.${r.column}`.toLowerCase(), r.action);
    }
  }

  /**
   * 组装输出。
   *
   * 关键契约（见 docs/recall-design.md §2）：
   *   - 返回**全部启用列**，不按 position 截断、不按 showColumns 白名单过滤
   *     （下游要据完整 DDL 决定如何拉宽，缺列就拼不出宽表）
   *   - 命中列在前（按 score 降序），其余列按 time > id > 其余 排序
   *   - 每列/每表带 matchedBy，trace 能说清"为什么是这张表"
   */
  const SEMANTIC_ORDER: Record<string, number> = { time: 0, id: 1, measure: 2, text: 3, boolean: 4, unknown: 5 };

  const tables: TableContext[] = selected.map((o) => {
    const objCols = allColumns.filter((c) => c.objectId === o.id);
    const denied: string[] = [];
    const masked: string[] = [];
    const shown: ColumnContext[] = [];
    for (const c of objCols) {
      // 未勾选的字段不参与任何下游流程（提示词 / 检索 / 统计规则）
      if (c.enabled !== 1) continue;
      const key = [`${o.name}.${c.name}`, `* .${c.name}`.replace(" ", ""), `${o.schemaName}.${o.name}.${c.name}`]
        .map((k) => k.toLowerCase())
        .find((k) => maskByCol.has(k));
      const action = key ? maskByCol.get(key) : undefined;
      if (action === "deny") {
        denied.push(c.name);
        continue;
      }
      if (action === "mask") masked.push(c.name);
      shown.push({
        name: c.name,
        dataType: c.dataType,
        semanticType: c.semanticType,
        role: c.role,
        displayName: c.displayName,
        comment: c.comment,
        aliases: parseJson<string[]>(c.aliases, []),
        keywords: parseJson<string[]>(c.keywords, []),
        tags: parseJson<string[]>(c.tags, [])
          .map((k) => tagMap.get(k))
          .filter((t): t is NonNullable<typeof t> => Boolean(t))
          .map((t) => ({ key: t.key, name: t.name, domain: t.domain })),
        score: columnScores.get(c.id) ?? 0,
        matchedBy: columnReasons.get(c.id) ?? [],
      });
    }

    // 排序：命中列按分数降序，未命中列按语义优先级
    const ordered = [...shown].sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      const pa = SEMANTIC_ORDER[a.semanticType] ?? 9;
      const pb = SEMANTIC_ORDER[b.semanticType] ?? 9;
      if (pa !== pb) return pa - pb;
      return 0;
    });

    const st = semTableByObject.get(o.id);
    return {
      id: o.id,
      datasourceId: o.datasourceId,
      schema: o.schemaName,
      name: o.name,
      displayName: o.displayName,
      comment: o.comment || o.description,
      domain: o.domain,
      certified: o.certified === 1,
      columns: ordered,
      score: tableScores.get(o.id) ?? 0,
      matchedBy: tableReasons.get(o.id) ?? [],
      timeDimension: o.timeDimension || (st ? parseJson<{ timeDimension?: string }>(st.config, {}).timeDimension ?? "" : ""),
      maskedColumns: masked,
      deniedColumns: denied,
    };
  });

  const metricTableId = new Map<string, string | null>();
  for (const m of pickedMetrics) {
    const st = semTables.find((s) => s.id === m.semanticTableId);
    metricTableId.set(m.id, st ? tables.find((t) => t.id === st.objectId)?.id ?? null : null);
  }

  // 全部候选的打分快照（含落选的），供轨迹解释"为什么是这几张表"
  const candidates: TableCandidate[] = ranked.map(({ o, s }) => ({
    id: o.id,
    name: o.name,
    displayName: o.displayName,
    score: s,
    hitColumns: allObjCols(o.id).filter((c) => (columnScores.get(c.id) ?? 0) > 0).length,
    totalColumns: allObjCols(o.id).length,
    certified: o.certified === 1,
    parts: tableParts.get(o.id) ?? { columnHits: 0, tableName: 0, domain: 0, certified: 0, pinned: 0, popularity: 0 },
    matchedBy: tableReasons.get(o.id) ?? [],
  }));

  return {
    datasourceId,
    datasourceName: params.datasourceName,
    dialect: params.dialect,
    tables,
    notes,
    confidence,
    unmatchedTokens,
    candidates,
  };
}

/**
 * 只保留「两端都在本次候选表里」且启用的关联关系。
 * 这样模型拿到的 JOIN 条件一定合法，不会引用没给它的表。
 */
function relationContext(
  tables: TableContext[],
  rows: (typeof semanticRelations.$inferSelect)[],
): RelationContext[] {
  if (tables.length < 2) return [];
  const byId = new Map(tables.map((t) => [t.id, t]));
  const ids = new Set(byId.keys());
  return rows
    .filter((r) => r.enabled === 1 && ids.has(r.leftTableId) && ids.has(r.rightTableId))
    .map((r) => ({
      leftTable: byId.get(r.leftTableId)!.name,
      leftColumns: parseCols(r.leftColumn),
      rightTable: byId.get(r.rightTableId)!.name,
      rightColumns: parseCols(r.rightColumn),
      conditions: parseConditions(r.conditions),
      joinType: r.joinType,
      cardinality: r.cardinality,
    }))
    // 两端列数不一致说明数据坏了，宁可不给模型也不能给错的 JOIN 条件
    .filter((r) => r.leftColumns.length > 0 && r.leftColumns.length === r.rightColumns.length);
}

