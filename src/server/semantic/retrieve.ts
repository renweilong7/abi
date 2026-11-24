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
import type { AccessPlan } from "@/server/policy/access";
import { tableAllowed } from "@/server/policy/access";
import type { ColumnRule } from "@/server/db/schema";

export type ColumnContext = {
  name: string;
  dataType: string;
  semanticType: string;
  role: string;
  displayName: string;
  comment: string;
  classification: string;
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
  /** 表级时间维度（配置在数据目录上，不依赖是否纳入语义模型） */
  timeDimension: string;
  /** 该表在用户数据范围下被遮蔽 / 禁止的列 */
  maskedColumns: string[];
  deniedColumns: string[];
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

export type RetrievedContext = {
  datasourceId: string;
  datasourceName: string;
  dialect: string;
  tables: TableContext[];
  metrics: MetricContext[];
  terms: { term: string; definition: string; synonyms: string[] }[];
  synonyms: { term: string; targetType: string; targetRef: string }[];
  /** 候选表之间的关联关系，供 prompt 生成确定的 JOIN 条件 */
  relations: RelationContext[];

  notes: string[];
};

/** 中文分词：无依赖的二元组切分 + 英文/数字整词 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const w of lower.match(/[a-z0-9_]{2,}/g) ?? []) {
    tokens.add(w);
    // snake_case 拆词
    for (const part of w.split(/[_\-.]+/)) if (part.length >= 2) tokens.add(part);
  }
  for (const run of lower.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    if (run.length === 1) tokens.add(run);
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
    // 常见三词组合也加入，提高“销售额度”这类匹配
    for (let i = 0; i < run.length - 2; i++) tokens.add(run.slice(i, i + 3));
  }
  return Array.from(tokens);
}

const STOP = new Set([
  "的", "了", "是", "在", "和", "与", "或", "有", "这个", "那个", "多少", "哪些", "什么", "怎么", "如何", "请问",
  "一下", "帮我", "给我", "看看", "查", "查询", "统计", "数据", "情况", "列表", "排名", "前", "后", "个", "张", "条",
  "按", "各", "每个", "分别", "以及", "还是", "可以", "我要", "想", "看", "表", "的的",
]);

export function significant(tokens: string[]): string[] {
  return tokens.filter((t) => !STOP.has(t) && t.length >= 2);
}

export function scoreText(tokens: string[], fields: { text: string; weight: number }[]): number {
  let score = 0;
  for (const f of fields) {
    if (!f.text) continue;
    const lower = f.text.toLowerCase();
    for (const t of tokens) {
      if (t.length < 2) continue;
      const idx = lower.indexOf(t);
      if (idx >= 0) {
        // 越长的词命中越可信
        score += f.weight * (1 + Math.min(t.length, 6) / 3);
      }
    }
  }
  return score;
}

export async function retrieveContext(params: {
  question: string;
  datasourceId: string;
  datasourceName: string;
  dialect: string;
  plan: AccessPlan;
  maxTables?: number;
  maxColumnsPerTable?: number;
  /** 会话已有上下文，多轮追问时沿用上一轮的表 */
  pinned?: { tableIds?: string[]; metricIds?: string[] };
}): Promise<RetrievedContext> {
  const { question, datasourceId, plan } = params;
  const maxTables = params.maxTables ?? 6;
  const maxCols = params.maxColumnsPerTable ?? 40;
  const tokens = tokenize(question);
  const sig = significant(tokens);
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

  // ---- 指标召回
  const metricScores = metricRows
    .filter((m) => m.status !== "deprecated")
    .map((m) => {
      const syn = parseJson<string[]>(m.synonyms, []);
      const s =
        scoreText(sig, [
          { text: m.name, weight: 3 },
          { text: m.code, weight: 1.5 },
          { text: syn.join(" "), weight: 2.4 },
          { text: m.description, weight: 0.8 },
        ]) + (m.status === "certified" ? 0.6 : 0);
      return { m, s };
    })
    .filter((x) => x.s > 2)
    .sort((a, b) => b.s - a.s)
    .slice(0, 5);
  const pickedMetrics = metricScores.map((x) => x.m);

  // ---- 术语召回（术语命中会污染到其绑定字段）
  const termHits = glossaryRows
    .filter((g) => g.status !== "deprecated")
    .map((g) => {
      const syn = parseJson<string[]>(g.synonyms, []);
      const s = scoreText(sig, [
        { text: g.term, weight: 3 },
        { text: syn.join(" "), weight: 2.2 },
        { text: g.definition, weight: 0.3 },
      ]);
      return { g, s };
    })
    .filter((x) => x.s > 2)
    .sort((a, b) => b.s - a.s)
    .slice(0, 4);

  const pinnedTableIds = new Set(params.pinned?.tableIds ?? []);

  // ---- 表召回
  const tableScores = eligible.map((o) => {
    const objCols = allColumns.filter((c) => c.objectId === o.id && c.enabled === 1);
    let s = scoreText(sig, [
      { text: `${o.displayName} ${o.name} ${o.comment} ${o.description}`, weight: 1.6 },
      { text: o.domain, weight: 0.6 },
    ]);
    // 字段命中半权重（整词命中字段名说明问题关心这张表）
    const colText = objCols.map((c) => `${c.name} ${c.displayName} ${c.comment}`).join(" ");
    s += scoreText(sig, [{ text: colText, weight: 0.55 }]);
    // 术语绑定加权
    for (const { g } of termHits) {
      const bindings = parseJson<{ datasourceId: string; object: string; column: string }[]>(g.bindings, []);
      if (bindings.some((b) => b.datasourceId === o.datasourceId && (b.object === o.name || b.object === `${o.schemaName}.${o.name}`)))
        s += 1.6;
    }
    // 语义层同义词加权
    for (const t of termRows) {
      if (scoreText(sig, [{ text: t.term, weight: 2 }]) > 0) {
        if (t.targetType === "table" && t.targetRef === o.id) s += 2;
        if (t.targetType === "column" && t.targetRef.startsWith(o.id + ".")) s += 1;
      }
    }
    if (o.certified) s += 0.5;
    if (pinnedTableIds.has(o.id)) s += 2.5;
    if (o.popularity) s += Math.min(o.popularity / 50, 0.6);
    return { o, s };
  });

  let selected = tableScores
    .filter((x) => x.s > 0.8)
    .sort((a, b) => b.s - a.s)
    .slice(0, maxTables)
    .map((x) => x.o);

  // 指标所在表必须进候选
  for (const m of pickedMetrics) {
    const st = semTables.find((s) => s.id === m.semanticTableId);
    if (st) {
      const obj = eligible.find((o) => o.id === st.objectId);
      if (obj && !selected.some((s) => s.id === obj.id)) selected = [obj, ...selected].slice(0, maxTables + 1);
    }
  }
  // 兜底：一个问题都没命中时，取热度最高 / 认证表
  if (selected.length === 0) {
    selected = eligible
      .slice()
      .sort((a, b) => Number(b.certified) - Number(a.certified) || b.popularity - a.popularity)
      .slice(0, Math.min(3, maxTables));
    notes.push("问题未直接命中字段，已回退到热度最高 / 已认证的表");
  }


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

  const tables: TableContext[] = selected.map((o) => {
    const objCols = allColumns
      .filter((c) => c.objectId === o.id)
      .sort((a, b) => a.position - b.position);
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
        classification: c.classification,
      });
    }
    const st = semTableByObject.get(o.id);
    const cfg = st ? parseJson<{ timeDimension?: string; showColumns?: string[] }>(st.config, {}) : {};
    let columnsOut = shown;
    // 语义层可限制“给模型看的字段”，减少噪音
    if (cfg.showColumns && cfg.showColumns.length > 0) {
      // 白名单之外的字段不展示给模型；时间维度字段始终保留
      columnsOut = shown.filter((c) => cfg.showColumns!.includes(c.name) || /date|time|_at$|_ts$/i.test(c.name));
    }
    return {
      id: o.id,
      datasourceId: o.datasourceId,
      schema: o.schemaName,
      name: o.name,
      displayName: o.displayName,
      comment: o.comment || o.description,
      domain: o.domain,
      certified: o.certified === 1,
      columns: columnsOut.slice(0, maxCols),
      timeDimension: o.timeDimension || (st ? parseJson<{ timeDimension?: string }>(st.config, {}).timeDimension ?? "" : ""),
      maskedColumns: masked,
      deniedColumns: denied,
    };
  });

  if (maskedOrDenied(tables)) notes.push("部分字段已被数据范围的列级规则隐藏或遮蔽");

  const metricTableId = new Map<string, string | null>();
  for (const m of pickedMetrics) {
    const st = semTables.find((s) => s.id === m.semanticTableId);
    metricTableId.set(m.id, st ? tables.find((t) => t.id === st.objectId)?.id ?? null : null);
  }

  return {
    datasourceId,
    datasourceName: params.datasourceName,
    dialect: params.dialect,
    tables,
    metrics: pickedMetrics
      .filter((m) => metricTableId.get(m.id) && !metricUsesDisabled(m))
      .map((m) => ({
        id: m.id,
        code: m.code,
        name: m.name,
        description: m.description,
        agg: m.agg,
        expression: m.expression,
        metricColumn: m.metricColumn,
        unit: m.unit,
        format: m.format,
        extraFilter: m.extraFilter,
        semanticTableId: metricTableId.get(m.id) ?? null,
      })),
    terms: termHits.map(({ g }) => ({
      term: g.term,
      definition: g.definition,
      synonyms: parseJson<string[]>(g.synonyms, []),
    })),
    synonyms: termRows
      .filter((t) => scoreText(sig, [{ text: t.term, weight: 2 }]) > 0)
      .map((t) => ({ term: t.term, targetType: t.targetType, targetRef: t.targetRef })),
    relations: relationContext(tables, relationRows),
    notes,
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

function maskedOrDenied(tables: TableContext[]): boolean {
  return tables.some((t) => t.maskedColumns.length > 0 || t.deniedColumns.length > 0);
}
