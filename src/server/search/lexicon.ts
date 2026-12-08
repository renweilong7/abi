/**
 * 实体词表（Gazetteer）
 *
 * 核心思路：**实体只可能来自词表**。
 * 词表里的每个词都来自人工维护的治理资产（列名 / 中文名 / 别名 / 关键词 / 标签 / 注释 / 表名），
 * 因此不会产生"周节""点出""价的"这类由字符滑窗切出来的伪实体。
 *
 * 匹配方向是**双向**的：
 *   a) 词表项 ⊂ 问题文本      → 整词命中，最强
 *   b) 问题 bigram ⊂ 词表项   → 部分命中，处理"词表只有『出清价』、用户说『出清均价』"
 *
 * 这是词典增强实体识别（Gazetteer-enhanced NER）的最小实现：
 *   - 不做编辑距离模糊匹配（拼写纠错交给前端输入提示）
 *   - 不做 embedding 语义召回（解决不了"词典里没这个词"，且不可解释）
 *
 * 设计文档：docs/recall-design.md §3
 */

/** 词表项类型：决定权重与输出方式 */
export type LexiconKind = "name" | "displayName" | "alias" | "keyword" | "tag" | "comment" | "tableName";

/** 一条词表记录 */
export type LexiconEntry = {
  /** 词本身（已 trim，长度 ≥ 2） */
  term: string;
  kind: LexiconKind;
  /** 归属：列 id、表 id、指标 id 或术语 id */
  targetId: string;
  /**
   * 归属对象。
   *
   * 早期只有 column / table；MCP 的 search_assets（T2）把**指标**与**业务术语**也纳入同一个词表，
   * 于是新增 metric 一种。
   *
   * 注意这两类在词表里的作用不同（见 docs/semantic-assets-concept.md）：
   *   - metric：命中后应带出完整口径（这是"能算"的资产）
   */
  targetType: "column" | "table" | "metric";
  /** 该词作为匹配依据时的基础权重 */
  weight: number;
  /** 标签类专用：业务域 */
  domain?: string;
};

/** 一次命中的结果 */
export type LexiconHit = {
  entry: LexiconEntry;
  /** 问题文本里被命中的那一段 */
  token: string;
  /** 命中方式：exact = 词表项整体出现在问题里；partial = 问题的 bigram 落在词表项里 */
  match: "exact" | "partial";
  /** 命中强度：exact = 1.0；partial = 按覆盖率折算（0.5~0.9） */
  strength: number;
};

/**
 * 部分匹配不设硬门槛，改用**连续衰减**。
 *
 * 试过两种硬门槛，都有问题：
 *   ① 比例门槛（片段/词表项 ≥ 0.5）—— 系统性排除长词表项：
 *      「节点出清价均值」(7字) 问题里最长只能命中「出清价」(3字)，0.43 被拒，
 *      而它恰恰是最精确的业务概念。
 *   ② 绝对长度门槛（片段 ≥ 3 字）—— 排除掉 2 字中文词：
 *      「最近的出清均价是啥」里「均价」只有 2 字，直接漏掉。
 *
 * 正确做法是不拦，而是让强度随覆盖率衰减：
 *   强度 = MIN + (MAX - MIN) × coverage²
 *   覆盖率 1.0 → 0.9；0.5 → 0.625；0.3 → 0.521
 * 短片段命中长词表项会得到较低强度，自然排不到前面；长片段命中短词表项接近满额。
 * 最终以**实际得分**决定胜负，而不是靠人为门槛。
 */
export const PARTIAL_STRENGTH_MIN = 0.45;
export const PARTIAL_STRENGTH_MAX = 0.9;
/** 2 字片段只允许与长度不超过该值的词表项做部分匹配，避免"金额"去撞一个 20 字的注释 */
export const PARTIAL_SHORT_TOKEN_MAX_TERM = 6;

/**
 * 构建词表：按词长倒序，保证「节点出清价」先于「出清价」被匹配到（最长优先）。
 */
export function buildLexicon(entries: LexiconEntry[]): LexiconEntry[] {
  const seen = new Set<string>();
  const out: LexiconEntry[] = [];
  for (const e of entries) {
    const term = (e.term ?? "").trim();
    if (term.length < 2) continue;
    // 同一个 (kind, targetId, term) 只保留一次
    const key = `${e.kind}|${e.targetId}|${term.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...e, term });
  }
  return out.sort((a, b) => b.term.length - a.term.length);
}

/**
 * 问题文本切分：只切**问题**，不切词表。
 *
 * 与旧 `tokenize` 的区别不在于切法，而在于**用途**：
 * 旧代码拿这些碎片去撞字段拼串，碎片会变成"实体"；
 * 这里碎片只用来**反向查找词表里哪些词出现在问题中**。
 */
export function splitQuestion(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  // 英文 / 数字：整词 + snake_case 拆词
  for (const w of lower.match(/[a-z0-9_]{2,}/g) ?? []) {
    tokens.add(w);
    for (const part of w.split(/[_\-.]+/)) if (part.length >= 2) tokens.add(part);
  }
  // 中文：滑窗 bigram / trigram（仅用于反向查找，不直接当实体）
  for (const run of lower.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    if (run.length === 1) continue;
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
    for (let i = 0; i < run.length - 2; i++) tokens.add(run.slice(i, i + 3));
  }
  return Array.from(tokens);
}

const STOP = new Set([
  "的", "了", "是", "在", "和", "与", "或", "有", "这个", "那个", "多少", "哪些", "什么", "怎么", "如何", "请问",
  "一下", "帮我", "给我", "看看", "查", "查询", "统计", "数据", "情况", "列表", "排名", "前", "后", "个", "张", "条",
  "按", "各", "每个", "分别", "以及", "还是", "可以", "我要", "想", "看", "表", "的的", "最近", "现在", "时候",
]);

/** 过滤停用词后的有效片段 */
export function significantTokens(tokens: string[]): string[] {
  return tokens.filter((t) => !STOP.has(t) && t.length >= 2);
}

/**
 * 在问题中查找词表命中。
 *
 * 复杂度 O(词表 × 问题长度)。词表规模在千级、问题在 30 字以内时，单次约数毫秒，
 * 无需 Aho-Corasick；若将来词表上万，再换自动机。
 */
export function matchLexicon(question: string, lexicon: LexiconEntry[]): LexiconHit[] {
  const lowerQ = question.toLowerCase();
  const frags = significantTokens(splitQuestion(question));
  const hits: LexiconHit[] = [];
  /** 已被整词命中的词表项，避免被部分匹配重复计分 */
  const exactDone = new Set<string>();
  /**
   * 已经整体消费掉的问题片段 —— **按目标隔离**（设计文档 §4.2 S4）。
   *
   * 旧实现用一条全局的 `consumed: boolean[]`：同一个词（如跨表都有的 `amount` 列）
   * 在问题里只出现一次时，第一张表的词表项把它消费掉，后面所有表就再也不命中，
   * 表现为「两表都有『金额』列，却只召回一张」。
   *
   * 现在的语义：
   *   - 同一个 targetId 内部仍按位置去重（「节点出清价」不应再给「出清价」重复加分）
   *   - 跨 target 互不消耗：同一段文本对每张表的评分依据都成立
   *
   * 代价：如果一张表有多个列都叫问到的同一个词，它们会一并命中 ——
   * 这属于同表内的正常歧义，由表级打分的 Top-4 求和天然克制，不会失控。
   */
  const consumedBy = new Map<string, boolean[]>();
  const consumedFor = (targetId: string): boolean[] => {
    let arr = consumedBy.get(targetId);
    if (!arr) {
      arr = new Array(lowerQ.length).fill(false);
      consumedBy.set(targetId, arr);
    }
    return arr;
  };

  const keyOf = (e: LexiconEntry) => `${e.kind}|${e.targetId}|${e.term.toLowerCase()}`;

  // ---------- a) 词表项 ⊂ 问题（整词命中，最长优先）
  for (const entry of lexicon) {
    const term = entry.term.toLowerCase();
    const consumed = consumedFor(entry.targetId);
    let idx = lowerQ.indexOf(term);
    while (idx >= 0) {
      const end = idx + term.length;
      const overlap = consumed.slice(idx, end).some(Boolean);
      if (!overlap) {
        for (let i = idx; i < end; i++) consumed[i] = true;
        exactDone.add(keyOf(entry));
        hits.push({ entry, token: question.slice(idx, end), match: "exact", strength: 1.0 });
      }
      idx = lowerQ.indexOf(term, idx + 1);
    }
  }

  // ---------- b) 问题片段 ⊂ 词表项（部分命中）
  for (const entry of lexicon) {
    if (exactDone.has(keyOf(entry))) continue;
    const term = entry.term.toLowerCase();
    let best: { token: string; strength: number } | null = null;

    for (const frag of frags) {
      if (frag.length >= term.length) continue;                    // 不比词表项短 → 交给 a)
      if (!term.includes(frag)) continue;
      // 片段必须真的出现在问题里，否则只是字符串巧合
      if (!lowerQ.includes(frag)) continue;
      // 2 字片段只能匹配较短的词表项：否则"金额"会去撞一段很长的注释文本
      if (frag.length === 2 && term.length > PARTIAL_SHORT_TOKEN_MAX_TERM) continue;
      const coverage = frag.length / term.length;
      const strength = PARTIAL_STRENGTH_MIN + (PARTIAL_STRENGTH_MAX - PARTIAL_STRENGTH_MIN) * coverage * coverage;
      if (!best || strength > best.strength) best = { token: frag, strength };
    }

    if (best) hits.push({ entry, token: best.token, match: "partial", strength: best.strength });
  }

  return hits;
}

/**
 * 问题里**没有**被任何词典项命中的中文片段。
 *
 * 用途：判断节点要回答「这些表和列能否回答这个问题」，光有「命中了什么」不够，
 * 还必须知道「**缺了什么**」—— 例如问了「华东区」但候选表里没有地区字段。
 * 这个信号由代码算出，比让模型自己逐列核对问题更可靠。
 *
 * 做法：复用 matchLexicon 的消费逻辑，把问题里未被覆盖的连续中文片段抽出来。
 * 只返回长度 ≥ 2 的片段；停用词（的/了/多少/统计…）不计入，否则噪音太多。
 */
export function unmatchedFragments(question: string, lexicon: LexiconEntry[]): string[] {
  const lowerQ = question.toLowerCase();
  // 重新走一遍整词匹配，标记被命中的位置（与 matchLexicon 的 a) 段同逻辑）
  const consumed = new Array(lowerQ.length).fill(false);
  for (const entry of lexicon) {
    const term = entry.term.toLowerCase();
    let idx = lowerQ.indexOf(term);
    while (idx >= 0) {
      const end = idx + term.length;
      if (!consumed.slice(idx, end).some(Boolean)) {
        for (let i = idx; i < end; i++) consumed[i] = true;
      }
      idx = lowerQ.indexOf(term, idx + 1);
    }
  }

  /**
   * 把未覆盖的连续片段再按「虚词」切开。
   *
   * 不切的话「上个月华东区的」会粘成一个片段，判断节点看不出这里面其实有两件事
   * （时间 + 地区）；切开后「上个月」「华东区」各自成项，缺哪个一目了然。
   */
  const CONNECTIVE = /(的|了|是|在|和|与|或|有多少|多少|哪些|什么|怎么|如何|请问|一下|帮我|给我|看看|查询|统计|按照|按|各个|各|每个|分别|以及|还是|可以|我要|想|看|最近|现在|时候|吗|呢|吧)/g;

  const out: string[] = [];
  const seen = new Set<string>();
  // 只在中文连续段上找未覆盖区间：英文/数字通常是指标代号或过滤值，不作为「缺失语义」
  for (const m of question.matchAll(/[\u4e00-\u9fa5]+/g)) {
    const run = m[0];
    const base = m.index ?? 0;
    let start = -1;
    const push = (frag: string) => {
      for (const piece of frag.split(CONNECTIVE)) {
        const t = piece.trim();
        if (t.length >= 2 && !STOP.has(t) && !seen.has(t)) {
          seen.add(t);
          out.push(t);
        }
      }
    };
    for (let i = 0; i <= run.length; i++) {
      const uncovered = i < run.length && !consumed[base + i];
      if (uncovered && start < 0) start = i;
      if (!uncovered && start >= 0) {
        push(run.slice(start, i));
        start = -1;
      }
    }
  }
  return out;
}

/**
 * 把命中按目标聚合。
 *
 * 注意：**同一个词表项被多条片段命中时只取最高强度**——matchLexicon 已经保证每条词表项只产出一条，
 * 这里再做一次兜底合并，避免未来改动引入重复计分。
 */
export function groupHits(hits: LexiconHit[]): Map<string, LexiconHit[]> {
  const map = new Map<string, LexiconHit[]>();
  for (const h of hits) {
    const arr = map.get(h.entry.targetId) ?? [];
    const dup = arr.findIndex((x) => x.entry.kind === h.entry.kind && x.entry.term === h.entry.term);
    if (dup >= 0) {
      if (h.strength > arr[dup].strength) arr[dup] = h;
    } else {
      arr.push(h);
    }
    map.set(h.entry.targetId, arr);
  }
  return map;
}

/* ---------------------------------------------------------------- 配置页搜索 */

/** 配置页用的一个命中理由（可高亮） */
export type MetadataMatchReason = {
  /** 命中的字段维度：表名 / 中文名 / 注释 / 别名 / 关键词 / 标签 */
  kind: LexiconKind;
  /** 词表里命中的那个词 */
  term: string;
  /** 问题中被命中的片段 */
  token: string;
  strength: number;
};

export type MetadataSearchInput = {
  table: { name: string; displayName?: string | null; comment?: string | null; description?: string | null };
  columns: {
    id: string;
    name: string;
    displayName?: string | null;
    comment?: string | null;
    aliases?: string[];
    keywords?: string[];
    tags?: string[];
  }[];
};

export type MetadataSearchResult = {
  /** 命中表的理由（非空 = 表本身命中，应展示该表下全部字段） */
  tableReasons: MetadataMatchReason[];
  /** 每个字段的命中理由（只含命中的字段） */
  columnReasons: Map<string, MetadataMatchReason[]>;
  score: number;
};

/**
 * 让配置页的搜索与**问数时的召回**用同一套词表匹配。
 *
 * 为什么不用 `String.includes`：
 *   配置页原来只认「字面上包含」。可治理人员填的**别名 / 关键词 / 标签**，
 *   正是问数时真正生效的召回依据 —— 在配置页搜不到它们，就没法验证「我配的别名到底有没有用」。
 *
 * 与 `search_assets` 的差别：这里不做跨表归一化打分与 TopK 截断，
 * 因为配置页要的是「树形定位 + 命中理由高亮」，而不是排序后的候选列表。
 */
/** 把配置页的「表 + 字段」转成词表条目（供树形搜索与未匹配片段共用，保证口径一致） */
export function buildMetadataLexicon(
  input: MetadataSearchInput,
  opts: { tagDomains?: Map<string, string> } = {},
): { lexicon: LexiconEntry[]; tableId: string } {
  const entries: LexiconEntry[] = [];
  const push = (term: string | null | undefined, kind: LexiconKind, targetId: string, targetType: "table" | "column", weight: number) => {
    const t = (term ?? "").trim().toLowerCase();
    if (t.length < 2) return;
    entries.push({ term: t, kind, targetId, targetType, weight });
  };

  const tableId = `t:${input.table.name}`;
  push(input.table.name, "tableName", tableId, "table", 1);
  push(input.table.displayName, "displayName", tableId, "table", 1);
  push(input.table.comment, "comment", tableId, "table", 0.5);
  push(input.table.description, "comment", tableId, "table", 0.5);

  for (const c of input.columns) {
    const cid = `c:${c.id}`;
    push(c.name, "name", cid, "column", 1);
    push(c.displayName, "displayName", cid, "column", 1);
    push(c.comment, "comment", cid, "column", 0.5);
    for (const a of c.aliases ?? []) push(a, "alias", cid, "column", 1.2);
    for (const k of c.keywords ?? []) push(k, "keyword", cid, "column", 1.1);
    for (const tg of c.tags ?? []) {
      entries.push({
        term: tg.trim().toLowerCase(),
        kind: "tag",
        targetId: cid,
        targetType: "column",
        weight: 0.8,
        /**
         * 不再从标签反查业务域：域是表级的（objects.domain_id），
         * 标签只描述字段的业务含义。这个字段只用于展示，不参与打分，去掉不影响召回。
         */
      });
    }
  }
  return { lexicon: buildLexicon(entries), tableId };
}

export function searchMetadataTree(
  question: string,
  input: MetadataSearchInput,
  opts: { tagDomains?: Map<string, string> } = {},
): MetadataSearchResult {
  const { lexicon, tableId } = buildMetadataLexicon(input, opts);
  const hits = matchLexicon(question, lexicon);

  const tableReasons: MetadataMatchReason[] = [];
  const columnReasons = new Map<string, MetadataMatchReason[]>();
  let score = 0;

  for (const h of hits) {
    const w = h.entry.weight * h.strength;
    score += w;
    const reason: MetadataMatchReason = { kind: h.entry.kind, term: h.entry.term, token: h.token, strength: h.strength };
    if (h.entry.targetId === tableId) {
      tableReasons.push(reason);
    } else if (h.entry.targetId.startsWith("c:")) {
      const id = h.entry.targetId.slice(2);
      const arr = columnReasons.get(id) ?? [];
      arr.push(reason);
      columnReasons.set(id, arr);
    }
  }

  // 理由去重（同一个 term 被同一片段多次命中也只留一条，避免 UI 上重复高亮）
  const dedupe = (list: MetadataMatchReason[]) => {
    const seen = new Set<string>();
    return list.filter((r) => {
      const k = `${r.kind}|${r.term}|${r.token}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  return { tableReasons: dedupe(tableReasons), columnReasons: new Map([...columnReasons].map(([k, v]) => [k, dedupe(v)])), score };
}
