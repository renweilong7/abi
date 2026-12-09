/**
 * T2 · search_assets
 *
 * 意图：统一语义搜索 —— 把用户给出的**关键词 / 关键词短语**映射到治理资产。
 *
 * 匹配范式（docs/search-assets-recall-implementation-plan.md §5）：
 *   - 输入是**模型已提取好的关键词数组** `keywords[]`，不是自然语言整句；
 *   - 每个关键词与每个词典条目做**直接短语比较**，方向固定为「关键词 ⊂ 词典条目」；
 *   - 不做中文 bigram/trigram 滑窗，不从输入静默生成碎片（"2 字重叠"不得产生候选）。
 *
 * 输出三类证据，分数**互不混排**：
 *   - `tables[]`：普通表候选，score = Σ(该表对每个关键词的**最强单条**证据 × IDF)（§6.1/§6.2）
 *   - `businessDefinitions[]`：业务口径，有自己的 `definitionScore`（docs/business-definitions-design.md §3）——
 *     **口径命中的分数不转移给任何表**：命中「竞价空间」不说明某张表更相关。
 *     口径不是可执行物，它只说「business 上这个词怎么定义、数据从哪些列来」
 *   - `keywordMatches[]`：逐关键词命中状态，是「未命中」判断的**唯一来源**
 *
 * 一个工具返回表与业务口径两类资产，而不是拆成 search_tables / search_definitions：
 * Agent 无法预判业务概念落在哪个注册表，拆开只会让它盲猜式地连调（设计文档 §2）。
 */
import { z } from "zod";
import { loadRecallableDefinitions } from "@/server/govern/business-definitions";
import { loadVisibleScopeMulti } from "./access-scope";
import { domainByObject, loadDomains } from "@/server/govern/field-assets";
import { columnRuleAction } from "./policy";
import type { ColumnRule } from "@/server/db/schema";
import { ToolError, type ToolContext } from "./context";

/* ================================================================== 入参 */

export const searchAssetsInput = z
  .object({
    keywords: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        "推荐参数：模型从问题里提取的关键词 / 关键词短语数组，每项是一个完整词条（如 [\"退货率\",\"品类\"]）。" +
          "不做分词，数组元素不会被再做拆分。",
      ),
    query: z
      .string()
      .optional()
      .describe(
        "【兼容期】旧参数：当作**一个完整关键词**参与匹配，不按空格或字符拆词。" +
          "与 keywords 互斥；新调用请改用 keywords。",
      ),
    domains: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        "按业务域过滤（domainId 或稳定 key，多个取并集）。省略 = 全部域 + 未归类表；" +
          "传入时只返回所选域的表，未归类表不会被隐式归入。",
      ),
    datasourceIds: z
      .array(z.string())
      .min(1)
      .optional()
      .describe("按数据源过滤（多个取并集）。与 domains 同时传入时取交集。"),
    datasourceId: z
      .string()
      .optional()
      .describe("【兼容期】旧参数：等同 datasourceIds: [值]；与 datasourceIds 互斥。"),
    topK: z.number().int().min(1).max(50).optional().describe("候选表总量上限，默认 10"),
  })
  .strict()
  /**
   * 「keywords 与 query 至少给一个」只能靠 refine 表达，**不能**用 `.min(1)` 把 keywords 改成必填：
   * JSON Schema 里 required 字段的数量会改变模型的行为（它会把 keywords 当成必填并开始硬拆），
   * 而兼容期还必须接受只有 query 的旧调用。具体冲突判定在 `normalizeSearchInput` 里。
   */
  .refine((v) => (v.keywords?.length ?? 0) > 0 || (v.query ?? "").trim().length > 0, {
    message: "必须提供 keywords（推荐）或旧参数 query，二者至少一个",
    path: ["keywords"],
  });

export type SearchAssetsInput = z.input<typeof searchAssetsInput>;

/** 归一化后的检索条件（旧参数已折叠成新参数） */
export type NormalizedSearchInput = {
  keywords: string[];
  domains?: string[];
  datasourceIds: string[];
  /** 调用方是否显式指定了数据源（省略时用全部可访问数据源） */
  datasourceSpecified: boolean;
  topK: number;
};

/* ================================================================== 输出类型 */

/** 命中字段类型（§6.1 的权重表就是按它给的） */
export type MatchField =
  | "tableName"
  | "tableDisplayName"
  | "tableAlias"
  | "tableKeyword"
  | "tableComment"
  | "columnName"
  | "columnDisplayName"
  | "columnAlias"
  | "columnTag"
  | "columnKeyword"
  | "columnComment"
  | "definitionName"
  | "definitionAlias"
  | "definitionKeyword"
  | "definitionTag"
  | "definitionText";

export type MatchMode = "exact" | "phrase_contains";

/** 一条命中证据：说明「哪个关键词、命中了哪条治理资产、用什么模式」 */
export type SearchMatchReason = {
  keyword: string;
  field: MatchField;
  /** 命中的词典条目原文（治理资产上配置的那个词） */
  matchedTerm: string;
  matchMode: MatchMode;
  /** exact = 1.0；phrase_contains = 0.85 */
  strength: number;
  /** 证据对应的字段名（字段级命中时给出，表级命中省略） */
  columnName?: string;
  /**
   * 补充证据：同一关键词在**注释**里也被提到（权重 0.5，不参与计分）。
   * 注释不能单独建立关联（§6.1），只在这条强证据成立后作为印证附加。
   */
  supports?: SearchMatchReason[];
};

export type SearchKeywordMatch = {
  keyword: string;
  /**
   * matched：至少一张表有强证据（表名 / 字段 / 标签 / 关键词类），或命中一条业务口径
   * weak_match：只被注释类证据支撑（§6.1「注释不能单独形成强候选」）
   * unmatched：本次范围内没有任何表或业务口径命中
   */
  status: "matched" | "weak_match" | "unmatched";
  matchedTableCount: number;
  /** 命中了多少条业务口径（已下发的那种） */
  matchedDefinitionCount: number;
  /**
   * 命中了口径、但**没有下发**的数量。不给名称、不给字段、不给来源，
   * 只让 Agent 知道「这里有东西，只是你的权限不够」——否则它会一直换词重试。
   * 成因见 §3：输入字段超出访问范围，或绑定已失效（治理配置问题）。
   */
  withheldDefinitionCount: number;
};

export type SearchAssetTable = {
  objectId: string;
  datasourceId: string;
  schemaName: string;
  /** 物理表名（写 SQL 用这个） */
  name: string;
  displayName: string;
  description: string;
  /** 表级业务域名（空串 = 未归类，与 browse_catalog / get_table_detail 同口径） */
  domain: string;
  certified: boolean;
  /** 这张表命中了哪些输入关键词（部分命中一目了然，防止把"只命中电量"误读成"持仓电价都命中"） */
  matchedKeywords: string[];
  /** 每个已命中关键词的**最强一条**证据（与计分口径一致，不再堆叠重复证据） */
  matchReasons: SearchMatchReason[];
  /** 命中的字段摘要（按该字段最强证据排序，最多 5 条） */
  matchedColumns: {
    name: string;
    displayName: string;
    semanticType: string;
    role: string;
    matchReasons: SearchMatchReason[];
  }[];
  /** **相对分**：本次候选里的最高分记为 1。只用于同次候选之间比较 */
  score: number;
  /** **绝对分**：本次匹配算法给出的 tableScore（仅对 tables[] 有意义，不要与 businessDefinitions[].rawScore 比） */
  rawScore: number;
};

/**
 * 命中一条业务口径时返回的形状（docs/business-definitions-design.md §3）。
 *
 * 它**不是**可执行的东西：没有公式、没有 SQL、也不存在「引用这个名字就能查到数」。
 * 给出的信息只服务于一件事：让 Agent 看懂这条口径在说什么、数据从哪来，
 * 然后自己写 SQL（按 `inputs[]` 里的真实表与列）。
 */
export type SearchAssetDefinition = {
  id: string;
  name: string;
  /** 业务定义原文。平台不解析它，模型据此理解含义与计算步骤 */
  definition: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  /** draft | certified | deprecated */
  status: string;
  /** 规则版本（人工维护的文本；空串 = 未标注） */
  version: string;
  /** 生效时间（Unix 秒；0 = 未设置）。只是提示，平台不据此自动启停 */
  effectiveFrom: number;
  owner: string;
  /**
   * 维护者尚未确认这条口径（典型情况：从旧派生指标机械迁移过来）。
   * 使用时应在回答里说明「该口径尚待复核」，不要当作已认证结论。
   */
  reviewNeeded: boolean;
  /**
   * 输入绑定：定义里的变量 → **真实存在的原生字段**。
   *
   * 只包含当前用户有权访问的字段（无权 / 已失效的绑定会让整条口径不下发，见 §3）。
   * 表名、数据源名都是现场解析的展示信息；写 SQL 时用 `tableName` + `fieldName`。
   */
  inputs: {
    alias: string;
    fieldId: string;
    fieldName: string;
    fieldDisplayName: string;
    objectId: string;
    tableName: string;
    tableDisplayName: string;
    datasourceId: string;
    datasourceName: string;
    dataType: string;
  }[];
  /** 关键定位：这条口径的输出粒度与分组建议（从定义文本与字段粒度推断，仅供提示） */
  grainHint: string;
  /** 每个已命中关键词的最强一条证据 */
  matchReasons: SearchMatchReason[];
  /** **口径分**：只与其它口径比较，不与 tables[].rawScore 比 */
  rawScore: number;
  /** businessDefinitions[] 内部的相对分（最高 = 1） */
  score: number;
};

export type SearchAssetsOutput = {
  /** 本次实际检索范围：让 Agent 知道该不该省略 domains 再兜底搜一次 */
  scope: {
    datasourceIds: string[];
    domains: { id: string; key: string; name: string }[];
    /** 是否包含未归类表（只有省略 domains 时才为 true） */
    includesUnclassified: boolean;
    /** 范围内的可检索表数（IDF 的分母，也是「这个范围有多大」的量纲） */
    tableCount: number;
  };
  tables: SearchAssetTable[];
  /**
   * 命中的业务口径 —— 与 tables[] **分数不混排**，类型也完全不同。
   *
   * 它告诉模型「业务上这个词是怎么定义的」，而不是「用这个就能查到数」。
   * 输入字段在当前用户访问范围之外的口径不会出现在这里（见 keywordMatches.withheldDefinitionCount）。
   */
  businessDefinitions: SearchAssetDefinition[];
  /** 逐关键词命中状态：未命中的关键词在这里，agent 据此决定换词 / 换域 / 全局兜底 */
  keywordMatches: SearchKeywordMatch[];
  /** 【兼容字段】严格等于 keywordMatches 里 status=unmatched 的关键词 */
  unmatchedTokens: string[];
  /** 是否还有未展示的候选（表或业务口径被 topK 截断） */
  truncated: boolean;
};

/* ================================================================== 权重常量（§6.1） */

/**
 * 普通表候选的字段信号权重（§6.1）。
 *
 * 这几个数字是**校准起点**，不是真理：后续用回归集（docs/agent-intelligence-roadmap.md
 * §2.3 S-1 的评测集）按 Recall@K 调，调的时候只动这里，不要散落到逻辑里。
 */
export const TABLE_FIELD_WEIGHTS: Record<MatchField, number> = {
  tableName: 3.0,
  tableDisplayName: 3.0,
  tableAlias: 3.0,
  tableKeyword: 1.5,
  tableComment: 0.5,
  columnName: 2.0,
  columnDisplayName: 2.0,
  columnAlias: 2.0,
  columnTag: 2.5,
  columnKeyword: 1.5,
  columnComment: 0.5,
  /*
   * 业务口径的字段信号权重 —— 只用于口径自己的 definitionScore，**不转移给任何表**。
   * 名称 / 别名 / 关键词是「人工刻意配置的召回入口」，权重与同类的表字段对齐；
   * 定义正文权重低：它很长，几乎什么词都能在里头找到，靠它单独命中一票只算弱证据。
   */
  definitionName: 3.0,
  definitionAlias: 3.0,
  definitionKeyword: 1.5,
  definitionTag: 2.5,
  definitionText: 0.5,
};

/**
 * 弱证据：只能「补充证据」，不能单独形成强候选（决定 weak_match）。
 *
 * 注释类证据来自 §6.1；业务口径的**定义正文**同理——它可能写了几百字，
 * 任何常见词都能在里面找到，靠它单独命中一票不能说明「这条口径就是在讲这个」。
 */
const COMMENT_FIELDS = new Set<MatchField>(["tableComment", "columnComment"]);

/** 匹配强度（§5.2） */
export const EXACT_STRENGTH = 1.0;
export const PHRASE_CONTAINS_STRENGTH = 0.85;

/* ================================================================== 规范化与匹配（§5.2） */

/**
 * 轻量规范化：Unicode NFKC、转小写、trim、合并连续空白、统一常见全角 / 半角标点。
 *
 * 保留中文、英文字母、数字和标识符里的 `_`。
 * 不做：分词、词干化、编辑距离、n-gram —— 否则会重新引入"碎片命中"这个已确认要修的问题。
 */
export function normalizeTerm(raw: string): string {
  let s = raw.normalize("NFKC").toLowerCase().trim();
  // 全角标点 → 半角（NFKC 已处理大部分，这里兜底 NFKC 不覆盖的几个）
  s = s.replace(/[、，。；：！？（）【】《》“”‘’·]/g, (ch) =>
    ({ "、": ",", "，": ",", "。": ".", "；": ";", "：": ":", "！": "!", "？": "?", "（": "(", "）": ")",
       "【": "[", "】": "]", "《": "<", "》": ">", "“": '"', "”": '"', "‘": "'", "’": "'", "·": "." })[ch] ?? ch,
  );
  // 空白统一成单个空格（含全角空格 U+3000）
  s = s.replace(/[\s\u3000]+/g, " ").trim();
  return s;
}

/**
 * 单个关键词 vs 单个词典条目。
 *
 * 方向**固定为「关键词 ⊂ 词典条目」**（§5.2）：
 *   - exact：规范化后完全相等 → 1.0
 *   - phrase_contains：关键词作为连续子串出现在词典条目里 → 0.85
 *   - 其它一律不命中。**反向不成立**——词典里的短词出现在更长输入里不算命中，
 *     否则「出清量价」会只因包含常见词「电价」而拿到分。
 */
export function matchKeywordToTerm(keyword: string, term: string): { mode: MatchMode; strength: number } | null {
  const k = normalizeTerm(keyword);
  const t = normalizeTerm(term);
  if (k.length < 1 || t.length < 1) return null;
  if (k === t) return { mode: "exact", strength: EXACT_STRENGTH };
  if (t.includes(k)) return { mode: "phrase_contains", strength: PHRASE_CONTAINS_STRENGTH };
  return null;
}

/**
 * 入参归一化：把旧参数折叠成新参数，并在冲突 / 空值时抛 `invalid_input`（§3.1）。
 *
 * 注意：这只做**字段形状兼容**。旧 `query` 里用空格拼的多个词不会被拆开，
 * 因为新语义下「一个 keywords 元素 = 一个完整词条」。
 */
export function normalizeSearchInput(input: SearchAssetsInput): NormalizedSearchInput {
  const rawKeywords = input.keywords;
  const hasKeywords = Array.isArray(rawKeywords) && rawKeywords.length > 0;
  const hasQuery = typeof input.query === "string" && input.query.trim().length > 0;

  if (hasKeywords && hasQuery) {
    throw new ToolError("keywords 与 query 不能同时提供：query 是兼容期旧参数", "invalid_input", [
      "改用 keywords: [...]（每个元素是一个完整关键词）",
    ]);
  }
  if (!hasKeywords && !hasQuery) {
    throw new ToolError("必须提供 keywords（旧调用可继续用 query，但只按一个完整短语匹配）", "invalid_input", [
      "例：keywords: [\"退货率\", \"品类\"]",
    ]);
  }

  const keywords = hasKeywords
    ? rawKeywords!.map((k) => k.trim()).filter((k) => k.length > 0)
    : [input.query!.trim()];
  if (keywords.length === 0) {
    throw new ToolError("keywords 里没有任何有效词条（每个元素 trim 后不能为空）", "invalid_input");
  }
  // 去重（保持顺序），同一个词重复传不该被重复计分
  const seen = new Set<string>();
  const unique = keywords.filter((k) => {
    const n = normalizeTerm(k);
    if (seen.has(n)) return false;
    seen.add(n);
    return true;
  });

  if (input.domains && input.domains.length === 0) {
    throw new ToolError("domains 传了空数组：全局搜索请**省略**该参数，而不是传空数组", "invalid_input");
  }
  if (input.datasourceIds && input.datasourceIds.length === 0) {
    throw new ToolError("datasourceIds 传了空数组：全局搜索请**省略**该参数，而不是传空数组", "invalid_input");
  }
  if (input.datasourceIds && input.datasourceId) {
    throw new ToolError("datasourceIds 与 datasourceId 不能同时提供：datasourceId 是兼容期旧参数", "invalid_input", [
      "改用 datasourceIds: [\"...\"]",
    ]);
  }
  const datasourceSpecified = Boolean(input.datasourceIds?.length || input.datasourceId);
  const datasourceIds = input.datasourceIds?.map((d) => d.trim()).filter(Boolean) ?? (input.datasourceId ? [input.datasourceId] : []);

  return {
    keywords: unique,
    domains: input.domains?.map((d) => d.trim()).filter(Boolean),
    datasourceIds,
    datasourceSpecified,
    topK: input.topK ?? 10,
  };
}

/* ================================================================== 主流程 */

export async function searchAssets(input: SearchAssetsInput, ctx: ToolContext): Promise<SearchAssetsOutput> {
  const norm = normalizeSearchInput(input);
  const { keywords, topK } = norm;

  /* ---------------------------------------------------------------- 范围：数据源 + 域（§4） */

  /**
   * 先算出当前用户可访问、纳入问数的表 —— **在过滤之前不读任何资产**（§4.1）。
   *
   * - 不指定数据源 = 全部可访问数据源；指定多个 = 白名单并集（一次批量算，不逐 id 重读）
   * - 授权口径只有 `access-scope.ts` 一处实现，这里不为多值再写一套 grant 判断
   *   （两套必然漂移，这是 `objects.domain` 被删的同类教训）
   */
  const scope = await loadVisibleScopeMulti(ctx, norm.datasourceSpecified ? norm.datasourceIds : undefined);

  const datasourceIds = scope.datasourceIds;
  const plans = scope.plans;
  const visibleById = scope.visibleById;
  const visible = scope.visible;
  const visibleIds = scope.visibleIds;
  const visibleColumns = scope.visibleColumns;
  const tagMap = scope.tagMap;

  if (visible.length === 0) {
    return emptyResult({ datasourceIds, domains: [], includesUnclassified: !norm.domains, tableCount: 0 }, keywords);
  }

  /**
   * 域解析（§4.3）：每项兼容解析 domainId 或 key；未知值报 invalid_input，
   * 错误信息只说「未知的域」，**不泄露任何资产名**。
   */
  const domainOf = await domainByObject([...visibleIds]);

  let chosenDomains: { id: string; key: string; name: string }[] | null = null;
  if (norm.domains?.length) {
    const known = await loadDomains(false);
    const byId = new Map(known.map((d) => [d.id, d]));
    const byKey = new Map(known.map((d) => [d.key, d]));
    const picked: { id: string; key: string; name: string }[] = [];
    const unknown: string[] = [];
    for (const raw of norm.domains) {
      const hit = byId.get(raw) ?? byKey.get(raw);
      if (!hit) unknown.push(raw);
      else if (!picked.some((p) => p.id === hit.id)) picked.push({ id: hit.id, key: hit.key, name: hit.name });
    }
    if (unknown.length) {
      throw new ToolError(`未知的业务域：${unknown.join("、")}`, "invalid_input", [
        "域 id 与 key 见 list_datasources 的 domains[]（key 形如 trade / aftersales）",
        "不确定属于哪个域时省略 domains，直接全局检索",
      ]);
    }
    chosenDomains = picked;
  }

  /**
   * 域过滤（§4.5）：
   *   - 省略 domains → 全部已归域 + 未归类表
   *   - 传入 domains → 只保留所选域的表；未归类表**不会**被隐式塞进某个域
   * `domainOf` 只包含「生效域」：显式指定的域，或从数据源继承的默认域（停用域视为未归类）。
   */
  const chosenIds = chosenDomains ? new Set(chosenDomains.map((d) => d.id)) : null;
  const inScope = visible.filter((o) => (chosenIds ? chosenIds.has(domainOf.get(o.id)?.id ?? "") : true));
  const inScopeIds = new Set(inScope.map((o) => o.id));

  if (inScope.length === 0) {
    return emptyResult(
      {
        datasourceIds,
        domains: chosenDomains ?? [],
        includesUnclassified: !chosenDomains,
        tableCount: 0,
      },
      keywords,
    );
  }

  const enabledCols = visibleColumns.filter((c) => c.enabled === 1 && inScopeIds.has(c.objectId));

  /* ---------------------------------------------------------------- 列级权限 */

  const actionFor = (objectId: string, columnName: string): "mask" | "deny" | null => {
    const o = visibleById.get(objectId);
    if (!o) return null;
    const plan = plans.get(o.datasourceId);
    if (!plan) return null;
    const rules: ColumnRule[] = plan.scope.scopes.flatMap((s) => s.columnRules);
    return columnRuleAction(rules, o.datasourceId, o.name, o.schemaName, columnName);
  };
  const matchableCols = enabledCols.filter((c) => actionFor(c.objectId, c.name) !== "deny");

  /* ---------------------------------------------------------------- 业务口径（独立于表候选） */

  /**
   * 业务口径的召回**与表候选互不影响**：
   *   - 口径没有「归属表」，它的输入可以横跨多表 / 多库，甚至包含本次范围之外的域，
   *     所以不能从 `loadFieldsOfTables(范围内表)` 里取；
   *   - 口径的分数**不转移给任何表**（与旧指标同一纪律）：命中「竞价空间」不代表某张表更相关。
   *
   * 权限过滤（§3）：**只下发输入全部可访问的口径**。任何一条绑定的字段 / 表 / 数据源
   * 不在当前用户的访问范围内，整条口径都不下发 —— 只要返回其中一个输入，
   * 就等于泄露了一张表的列名与库名。不下发的数量记在 keywordMatches 里，让 Agent 知道
   * 是「权限不够」而不是「库里没有」，别一直换词重试。
   */
  const allDefinitions = await loadRecallableDefinitions();

  /* ---------------------------------------------------------------- 词典（每个关键词 × 每个条目） */

  type Entry = {
    field: MatchField;
    term: string;
    /** 归属：普通表 = 表 id；业务口径 = 口径 id */
    ownerId: string;
    target: "table" | "definition";
    /** 字段级命中时的字段名 */
    columnName?: string;
  };
  const entries: Entry[] = [];

  const push = (field: MatchField, term: string | null | undefined, ownerId: string, target: "table" | "definition", columnName?: string) => {
    const t = (term ?? "").trim();
    if (t.length < 2) return;
    entries.push({ field, term: t, ownerId, target, columnName });
  };
  const pushMany = (field: MatchField, terms: string[], ownerId: string, target: "table" | "definition", columnName?: string) => {
    for (const t of terms) push(field, t, ownerId, target, columnName);
  };

  for (const o of inScope) {
    push("tableName", o.name, o.id, "table");
    push("tableDisplayName", o.displayName, o.id, "table");
    pushMany("tableAlias", parseJson<string[]>(o.aliases, []), o.id, "table");
    pushMany("tableKeyword", parseJson<string[]>(o.keywords, []), o.id, "table");
    push("tableComment", o.comment, o.id, "table");
    push("tableComment", o.description, o.id, "table");
  }
  for (const c of matchableCols) {
    push("columnName", c.name, c.objectId, "table", c.name);
    push("columnDisplayName", c.displayName, c.objectId, "table", c.name);
    pushMany("columnAlias", parseJson<string[]>(c.aliases, []), c.objectId, "table", c.name);
    pushMany("columnKeyword", parseJson<string[]>(c.keywords, []), c.objectId, "table", c.name);
    for (const key of parseJson<string[]>(c.tags, [])) {
      const t = tagMap.get(key);
      if (t?.enabled) push("columnTag", t.name, c.objectId, "table", c.name);
    }
    push("columnComment", c.comment, c.objectId, "table", c.name);
  }
  /**
   * 业务口径的词典条目（§3「先采用名称、别名、关键词、定义文本的词项匹配」）。
   *
   * 定义正文按**行**切条：一条口径的定义常是多段文字（含义 / 步骤 / 例外），
   * 整段拿来匹配只会得到一条又长又没用的 matchedTerm；按行切还能让人一眼看到命中的是哪一句。
   */
  for (const d of allDefinitions) {
    push("definitionName", d.name, d.id, "definition");
    pushMany("definitionAlias", d.aliases, d.id, "definition");
    pushMany("definitionKeyword", d.keywords, d.id, "definition");
    for (const key of d.tags) {
      const t = tagMap.get(key);
      if (t?.enabled) push("definitionTag", t.name, d.id, "definition");
    }
    for (const line of d.definition.split(/\n+/)) push("definitionText", line, d.id, "definition");
  }

  /* ---------------------------------------------------------------- 逐关键词 × 逐条目的命中 */

  /** 某个关键词对某张表 / 某条业务口径的最强一条证据 */
  type BucketHit = { reason: SearchMatchReason; weight: number; supports?: SearchMatchReason[] };

  /**
   * 注释（comment / description）**不能单独建立关联**（§6.1「注释不能依靠短片段单独形成强候选」）。
   *
   * 实测这确实是个真问题：问「持仓」时，`long_positions`（显示名「中长期持仓量」）里的「持仓」
   * 只出现在**列注释**「中长期持仓电量」中 —— 键名是 `electricity`、无别名、无关键词。
   * 如果允许注释单独命中，每张有「中长期持仓X」列的表都会凭一条注释进入候选，
   * 而模型无法从结果里看出「这张表的持仓只是个口径说明，不是它的主题」。
   *
   * 做法：注释类的命中先记账，只有该表对该关键词**已经有强证据**时才参与
   * （参与方式就是与强证据比权重 —— 权重 0.5 永远赢不过 0.5 以上的强字段，所以实际效果是纯强化/留存证据）。
   * 结果是：有强证据的表，注释仍会出现在 matchReasons 里作为补充说明；
   * 只有注释的表根本不会成为候选，`weak_match` 也因此只剩一种含义 ——
   * 「范围内确实有表提到这个词，但都只出现在注释里」。
   */

  /** tableId → (keyword → 最强**强证据**) */
  const tableBest = new Map<string, Map<string, BucketHit>>();
  /** tableId → (keyword → 最强注释证据)，等强证据确认后再合并 */
  const commentBest = new Map<string, Map<string, BucketHit>>();
  /** tableId → (columnName → reasons) */
  const colReasons = new Map<string, Map<string, SearchMatchReason[]>>();
  /** definitionId → (keyword → 最强证据) */
  const definitionBest = new Map<string, Map<string, BucketHit>>();

  for (const e of entries) {
    for (const kw of keywords) {
      const m = matchKeywordToTerm(kw, e.term);
      if (!m) continue;
      const weight = TABLE_FIELD_WEIGHTS[e.field] * m.strength;
      const reason: SearchMatchReason = {
        keyword: kw,
        field: e.field,
        matchedTerm: e.term,
        matchMode: m.mode,
        strength: m.strength,
        ...(e.columnName ? { columnName: e.columnName } : {}),
      };

      if (e.target === "definition") {
        const bucket = definitionBest.get(e.ownerId) ?? new Map<string, BucketHit>();
        const prev = bucket.get(kw);
        if (!prev || weight > prev.weight) bucket.set(kw, { reason, weight });
        definitionBest.set(e.ownerId, bucket);
        continue;
      }

      const isComment = COMMENT_FIELDS.has(e.field);
      const target = isComment ? commentBest : tableBest;
      // 普通表：同一关键词在这张表上可能命中很多处（多列 / 多条注释），只留加权后最强的一条（§6.2.2）
      const bucket = target.get(e.ownerId) ?? new Map<string, BucketHit>();
      const prev = bucket.get(kw);
      if (!prev || weight > prev.weight) bucket.set(kw, { reason, weight });
      target.set(e.ownerId, bucket);

      if (e.columnName && !isComment) {
        const perCol = colReasons.get(e.ownerId) ?? new Map<string, SearchMatchReason[]>();
        const list = perCol.get(e.columnName) ?? [];
        // 列级只留每个关键词的最强证据，避免同一列的多条同义条目堆叠
        const idx = list.findIndex((r) => r.keyword === kw);
        if (idx >= 0) {
          if (weight > TABLE_FIELD_WEIGHTS[list[idx].field] * list[idx].strength) list[idx] = reason;
        } else list.push(reason);
        perCol.set(e.columnName, list);
        colReasons.set(e.ownerId, perCol);
      }
    }
  }

  /**
   * 合并注释证据：只有该表对该关键词已有强证据时才并进来。
   *
   * 注释权重恒低于强证据权重，所以它**不改变分数**，只作为 `supports` 附加在最强证据上，
   * 让模型看到「表名 + 注释」共同印证，而不是被一条注释单独带进候选。
   */
  for (const [tableId, cBest] of commentBest) {
    const strong = tableBest.get(tableId);
    if (!strong) continue;
    for (const [kw, hit] of cBest) {
      const best = strong.get(kw);
      if (!best) continue;
      best.supports = [...(best.supports ?? []), hit.reason];
    }
  }

  /* ---------------------------------------------------------------- IDF（§6.2.4） */

  const N = inScope.length;
  const idfOf = (kw: string): number => {
    // df(k)：范围内至少有一个词典条目命中该关键词的不同表数
    let df = 0;
    for (const [, bucket] of tableBest) if (bucket.has(kw)) df++;
    return idf(kw, df, N);
  };
  const idfCache = new Map<string, number>();
  const idfFor = (kw: string) => {
    let v = idfCache.get(kw);
    if (v === undefined) {
      v = idfOf(kw);
      idfCache.set(kw, v);
    }
    return v;
  };

  /* ---------------------------------------------------------------- 表级打分 */

  type Scored = {
    o: (typeof inScope)[number];
    score: number;
    best: Map<string, BucketHit>;
  };
  const scored: Scored[] = [];
  for (const o of inScope) {
    const best = tableBest.get(o.id);
    if (!best || best.size === 0) continue; // 没有任何有效证据 → 不返回（§6.2.7）
    let score = 0;
    for (const [kw, hit] of best) score += hit.weight * idfFor(kw);
    scored.push({ o, score: Number(score.toFixed(4)), best });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // 完全同分时：认证表优先（只做 tie-breaker，不加分，§6.2.5），再按表名稳定排序
    if (a.o.certified !== b.o.certified) return b.o.certified - a.o.certified;
    return a.o.name.localeCompare(b.o.name);
  });

  const maxTableScore = Math.max(0, ...scored.map((t) => t.score));
  const truncatedTables = scored.length > topK;
  const tables: SearchAssetTable[] = scored.slice(0, topK).map((t) => {
    const reasons = [...t.best.values()]
      .sort((a, b) => b.weight - a.weight)
      .map((x) => (x.supports?.length ? { ...x.reason, supports: x.supports } : x.reason));
    const perCol = colReasons.get(t.o.id) ?? new Map<string, SearchMatchReason[]>();
    const matchedColumns = [...perCol.entries()]
      .map(([name, rs]) => {
        const c = matchableCols.find((x) => x.objectId === t.o.id && x.name === name);
        const bestW = Math.max(...rs.map((r) => TABLE_FIELD_WEIGHTS[r.field] * r.strength));
        return {
          name,
          displayName: c?.displayName || name,
          semanticType: c?.semanticType ?? "unknown",
          role: c?.role ?? "none",
          matchReasons: rs,
          bestW,
        };
      })
      .sort((a, b) => b.bestW - a.bestW)
      .slice(0, 5)
      .map(({ bestW: _bestW, ...rest }) => rest);

    return {
      objectId: t.o.id,
      datasourceId: t.o.datasourceId,
      schemaName: t.o.schemaName,
      name: t.o.name,
      displayName: t.o.displayName || t.o.name,
      description: t.o.description || t.o.comment,
      domain: domainOf.get(t.o.id)?.name ?? "",
      certified: t.o.certified === 1,
      matchedKeywords: [...t.best.keys()],
      matchReasons: reasons,
      matchedColumns,
      score: maxTableScore > 0 ? Number((t.score / maxTableScore).toFixed(3)) : 0,
      rawScore: t.score,
    };
  });

  /* ---------------------------------------------------------------- 业务口径（§3） */

  /**
   * 一条口径在当前用户面上是否**完整可访问**。
   *
   * 判据逐层收严，任何一层不过就整条不下发：
   *   ① 绑定本身能解析（字段 / 表 / 数据源都还在）—— 失效绑定是治理问题，不能当依据；
   *   ② 字段未对当前用户 deny（列级规则把这一列藏起来，等同于无权看）；
   *   ③ 表在访问范围内，且纳入问数（`objects.enabled`）—— 与表候选同一套判定；
   *   ④ 数据源在本次 `datasourceIds` 范围内（硬过滤，与表候选一致）；
   *   ⑤ 限定 `domains` 时，至少一张输入表落在所选域内 —— 同样「硬过滤」，
   *      否则按域搜索会冒出域外口径。
   */
  const definitionAccess = (d: (typeof allDefinitions)[number]) => {
    const inputs = d.inputs;
    if (inputs.length === 0) return { ok: false as const, why: "unbound" as const };
    const broken = inputs.find((i) => !i.resolved);
    if (broken) return { ok: false as const, why: "broken" as const };
    const denied = inputs.find((i) => actionFor(i.objectId, i.fieldName) === "deny");
    if (denied) return { ok: false as const, why: "denied" as const };
    const invisible = inputs.find((i) => !visibleIds.has(i.objectId));
    if (invisible) return { ok: false as const, why: "denied" as const };
    if (norm.datasourceSpecified && inputs.some((i) => !datasourceIds.includes(i.datasourceId))) {
      return { ok: false as const, why: "range" as const };
    }
    if (chosenIds) {
      const anyInDomain = inputs.some((i) => chosenIds.has(domainOf.get(i.objectId)?.id ?? ""));
      if (!anyInDomain) return { ok: false as const, why: "range" as const };
    }
    return { ok: true as const };
  };

  /**
   * 口径的粒度提示：只影响「模型怎么理解这条口径的输出形状」，不参与打分。
   *
   * 平台**不存**输出粒度（§2.3）：粒度由模型按用户问题与字段治理信息决定。
   * 这里只做两件确定性的事：跨表就提醒 JOIN 尺度，有日期 / 时间字段就提醒按时间分组。
   */
  const grainHintOf = (d: (typeof allDefinitions)[number]): string => {
    const tables = new Set(d.inputs.map((i) => i.objectId));
    const bits: string[] = [];
    if (tables.size > 1) {
      bits.push(`输入跨 ${tables.size} 张表，JOIN 前先确认关联键与基数，避免扇出重复计数`);
    }
    const timeCols = d.inputs.filter((i) => i.dataType === "timestamp").map((i) => i.fieldName);
    if (timeCols.length) bits.push(`时间列：${timeCols.join("、")}（时间范围按用户问题自行收敛）`);
    return bits.join("；");
  };

  type DefinitionRow = SearchAssetDefinition;
  const definitionRows: DefinitionRow[] = [];
  /** 命中了、但因权限 / 范围 / 绑定失效而没有下发的口径数（逐关键词统计用） */
  const withheld: { id: string; keyword: string; why: "broken" | "unbound" | "denied" | "range" }[] = [];

  for (const d of allDefinitions) {
    const best = definitionBest.get(d.id);
    if (!best || best.size === 0) continue;

    const access = definitionAccess(d);
    if (!access.ok) {
      for (const kw of best.keys()) withheld.push({ id: d.id, keyword: kw, why: access.why });
      continue;
    }

    const reasons = [...best.values()].sort((a, b) => b.weight - a.weight).map((x) => x.reason);
    const rawScore = Number([...best.entries()].reduce((sum, [kw, hit]) => sum + hit.weight * idfFor(kw), 0).toFixed(4));

    definitionRows.push({
      id: d.id,
      name: d.name,
      definition: d.definition,
      aliases: d.aliases,
      keywords: d.keywords,
      tags: d.tags,
      status: d.status,
      version: d.version,
      effectiveFrom: d.effectiveFrom,
      owner: d.owner,
      reviewNeeded: d.reviewNeeded,
      inputs: d.inputs.map((i) => ({
        alias: i.alias,
        fieldId: i.fieldId,
        fieldName: i.fieldName,
        fieldDisplayName: i.fieldDisplayName,
        objectId: i.objectId,
        tableName: i.tableName,
        tableDisplayName: i.tableDisplayName,
        datasourceId: i.datasourceId,
        datasourceName: i.datasourceName,
        dataType: i.dataType,
      })),
      grainHint: grainHintOf(d),
      matchReasons: reasons,
      rawScore,
      score: 0, // 下面统一归一化
    });
  }

  definitionRows.sort((a, b) => b.rawScore - a.rawScore);
  const truncatedDefinitions = definitionRows.length > topK;
  const maxDefinitionScore = Math.max(0, ...definitionRows.map((d) => d.rawScore));
  const businessDefinitions = definitionRows.slice(0, topK).map((d) => ({
    ...d,
    score: maxDefinitionScore > 0 ? Number((d.rawScore / maxDefinitionScore).toFixed(3)) : 0,
  }));

  /* ---------------------------------------------------------------- keywordMatches（唯一未命中来源） */

  const shownDefinitionIds = new Set(businessDefinitions.map((d) => d.id));
  const keywordMatches: SearchKeywordMatch[] = keywords.map((kw) => {
    const hitTables = [...tableBest.entries()].filter(([, b]) => b.has(kw));
    const matchedTableCount = hitTables.length;

    /**
     * 口径计数只统计**实际下发**的（含被 topK 截掉的），
     * 否则 Agent 会看到「matchedDefinitionCount=2」却一条都没有，以为自己解析错了。
     */
    const hitDefinitions = [...definitionBest.entries()].filter(([id, b]) => b.has(kw) && (shownDefinitionIds.has(id) || definitionRows.some((d) => d.id === id)));
    const matchedDefinitionCount = hitDefinitions.length;
    const withheldDefinitionCount = withheld.filter((w) => w.keyword === kw).length;

    let status: SearchKeywordMatch["status"];
    if (matchedTableCount === 0 && matchedDefinitionCount === 0) {
      status = "unmatched";
    } else {
      // 强证据 = 除注释外的任何字段；只有注释 / 定义正文撑着的证据算 weak（§6.1 / §7）
      const strongTable = hitTables.some(([, b]) => !COMMENT_FIELDS.has(b.get(kw)!.reason.field));
      const strongDefinition = hitDefinitions.some(([, b]) => !COMMENT_FIELDS.has(b.get(kw)!.reason.field));
      status = strongTable || strongDefinition ? "matched" : "weak_match";
    }
    return { keyword: kw, status, matchedTableCount, matchedDefinitionCount, withheldDefinitionCount };
  });

  return {
    scope: {
      datasourceIds,
      domains: chosenDomains ?? [],
      includesUnclassified: !chosenDomains,
      tableCount: N,
    },
    tables,
    businessDefinitions,
    keywordMatches,
    unmatchedTokens: keywordMatches.filter((k) => k.status === "unmatched").map((k) => k.keyword),
    truncated: truncatedTables || truncatedDefinitions,
  };
}

/* ================================================================== 辅助 */

/** IDF：把泛词的影响压下去，但封顶在 [1, 2] 之间，避免小样本产生极大分数（§6.2.4） */
export function idf(_keyword: string, df: number, N: number): number {
  if (N <= 0) return 1;
  const raw = Math.log((N + 1) / (df + 1)) / Math.log(N + 1);
  return 1 + Math.min(1, Math.max(0, raw));
}

function emptyResult(scope: SearchAssetsOutput["scope"], keywords: string[]): SearchAssetsOutput {
  return {
    scope,
    tables: [],
    businessDefinitions: [],
    keywordMatches: keywords.map((k) => ({
      keyword: k,
      status: "unmatched" as const,
      matchedTableCount: 0,
      matchedDefinitionCount: 0,
      withheldDefinitionCount: 0,
    })),
    unmatchedTokens: keywords,
    truncated: false,
  };
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const searchAssetsTool = {
  name: "search_assets",
  description:
    "统一的语义检索：把**关键词 / 关键词短语**映射到治理资产，一次返回 表候选 / 业务口径 / 逐词命中状态。" +
    "keywords 传模型从问题里提取的词条数组（如 [\"退货率\",\"品类\"]），不要再传整句——本工具不切词，每个元素按完整词条匹配。" +
    "tables[] 只是候选索引（不含字段与默认筛选），matchedKeywords 说明这张表命中了哪几个词，" +
    "matchReasons 说明命中的是哪个治理资产（表名/字段/标签/关键词/注释）以及匹配方式。" +
    "businessDefinitions[] 是**业务口径**（如「竞价空间 = A + B」）：只命中口径时 tables[] 可以为空，" +
    "按口径的 inputs[]（真实表名 / 列名 / 数据源）自己去 get_table_detail 与写 SQL —— " +
    "口径名称**不能**直接写进 SQL，平台不做任何名称替换；口径分与表分不可比。" +
    "keywordMatches.withheldDefinitionCount > 0 表示命中了口径但你的权限不够（不附名称与字段），不要换词反复重试。" +
    "keywordMatches 给出每个关键词的匹配状态：unmatched = 本次范围内没有对应资产（换词或省略 domains 全局兜底），" +
    "weak_match = 只有注释类证据，可信度低。" +
    "domains / datasourceIds 是范围过滤（不是加分项）：不确定属于哪个域时省略，不要瞎猜。",
  input: searchAssetsInput,
  handler: searchAssets,
};
