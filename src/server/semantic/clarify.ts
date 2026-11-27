/**
 * 澄清请求（Human-in-the-loop）
 *
 * 背景：过去「需要澄清」只是一句话，用户看完只能自己重新组织问题再发一遍，
 * 模型这一轮的召回 / 宽表计划全部作废。改成 HITL 之后：
 *   1. 后端把澄清产出为**结构化**的 ClarifyRequest（问题 + 选项）
 *   2. 前端渲染成卡片，用户点选或补充后直接继续
 *   3. 后端把这轮已算出的召回上下文 / 宽表计划复用，不重跑前面的阶段
 *
 * 设计要点：选项必须是**模型能落地成 IR 的维度**（表、口径、时间范围、过滤值），
 * 而不是开放式闲聊追问 —— 否则用户答完仍然要再猜一次。
 */

export type ClarifyOption = {
  /** 选项值：直接回传给后端，拼进后续 IR / prompt */
  value: string;
  /** 展示文案 */
  label: string;
  /** 可选的一句话说明（为什么推荐 / 影响什么） */
  hint?: string;
};

export type ClarifyRequest = {
  /** 澄清的问题本身，展示在卡片标题下 */
  question: string;
  /** 可选项；为空表示只能自由输入 */
  options?: ClarifyOption[];
  /** 是否允许用户输入自定义答案（默认 true） */
  allowfreeText?: boolean;
  /** 选项是否可多选（如「要看哪些指标」） */
  multiple?: boolean;
  /**
   * 澄清完之后，原问题拼接这份答案的方式。
   * continue：把答案作为补充信息，连同原问题一起重跑数据链路（默认）
   */
  resumeAs?: "continue";
  /** 触发澄清的位置，用于前端展示与后端统计 */
  from?: "plan" | "sql" | "recall";
};

/** 用户对澄清的作答 */
export type ClarifyAnswer = {
  /** 选中的选项 value（多选时多个） */
  selected: string[];
  /** 自由补充文本 */
  text?: string;
};

/* ------------------------------------------------------------------ 解析 */

/**
 * 把模型给的 clarify 字段归一化成 ClarifyRequest。
 *
 * 两种情况：
 *   - 字符串（旧契约 / 模型不听话）：包成只有问题的澄清，不允许选项
 *   - 对象：校验 question / options / multiple，选项去重并限量
 */
export function normalizeClarify(
  raw: unknown,
  fallback: string,
  from: ClarifyRequest["from"] = "sql",
): ClarifyRequest {
  if (typeof raw === "string" && raw.trim()) {
    return { question: raw.trim(), allowfreeText: true, resumeAs: "continue", from };
  }
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const question = typeof o.question === "string" && o.question.trim() ? o.question.trim() : fallback;
    const seen = new Set<string>();
    const options: ClarifyOption[] = [];
    if (Array.isArray(o.options)) {
      for (const item of o.options) {
        if (!item || typeof item !== "object") continue;
        const it = item as Record<string, unknown>;
        const value = typeof it.value === "string" ? it.value.trim() : "";
        const label = typeof it.label === "string" ? it.label.trim() : value;
        if (!value || seen.has(value)) continue;
        seen.add(value);
        options.push({
          value,
          label: label || value,
          hint: typeof it.hint === "string" && it.hint.trim() ? it.hint.trim() : undefined,
        });
        if (options.length >= 6) break;
      }
    }
    return {
      question,
      options: options.length ? options : undefined,
      multiple: o.multiple === true,
      allowfreeText: true,
      resumeAs: "continue",
      from,
    };
  }
  return { question: fallback, allowfreeText: true, resumeAs: "continue", from };
}

/**
 * 把用户在澄清卡片上的作答拼回原问题。
 *
 * 为什么拼进 question 而不是构造新的调用链：
 *   澄清发生在召回之后，本轮已经算出了候选表 / 宽表计划。
 *   把答案并入问题后，下游按「补充了信息的问题」重新走一遍，语义最直接，
 *   也与「用户自己在输入框里补充一句」完全等价 —— 不引入第二套上下文通道。
 */
export function withClarifyAnswer(
  question: string,
  answer?: { selected?: string[]; text?: string } | null,
): string {
  if (!answer) return question;
  const bits: string[] = [];
  const selected = (answer.selected ?? []).map((s) => String(s).trim()).filter(Boolean);
  const text = (answer.text ?? "").trim();
  if (selected.length) bits.push(selected.join("、"));
  if (text) bits.push(text);
  if (bits.length === 0) return question;
  // 用括号补充的形式，保留原问题作为主干，模型能对上原意图
  return `${question}（${bits.join("；")}）`;
}

/* ------------------------------------------------------------------ 判断节点 */

/**
 * 判断节点（subgraph 的「能不能回答」判定）
 *
 * 与 `detectTableAmbiguity` 的区别：那是**规则**预判（分数接近 / 名字只差后缀），
 * 抢在模型之前替它决定；这里把判断交给**模型**，规则只作为兜底移除。
 *
 * 判断节点只看「问题 + 候选表/列能否回答」，**不产出 IR**、不做任何承诺。
 * 单独判断而非与 IR 生成合并，是因为一旦开始写 IR，模型会倾向于「说服自己信息够了」。
 */
export type Judgment = {
  /** 信息是否足够回答这个问题 */
  sufficient: boolean;
  /** 不足时向用户提出的澄清问题（可带可点选选项） */
  questions?: ClarifyRequest;
  /** 哪些语义成分没有着落（用于生成澄清问题，也传给 IR 阶段避免模型编造字段） */
  missing?: string[];
};

/** 判断节点输入：候选表与列的摘要 + 未命中的问题片段 + 已答问答 */
export type JudgeInput = {
  question: string;
  tables: {
    name: string;
    displayName: string;
    comment: string;
    certified: boolean;
    score: number;
    /** 该表参与召回的列名（含命中标注） */
    columns: { name: string; displayName: string; hit: boolean }[];
  }[];
  /** 问题里没匹配到任何列的片段 */
  unmatched: string[];
  /** 本轮之前已经问过、用户已答的澄清问答 */
  answered: { question: string; answer: string }[];
  /** 是否已是第 N 次提问（末轮要提示模型这是最后一次） */
  round: number;
  maxRounds: number;
};

export const JUDGE_SYSTEM = `你是企业数据问数系统里的「可回答性判断器」。系统已经根据用户的问题检索出了一批候选表和字段，
你的任务只有一个：判断**这些表和字段，够不够回答用户的问题**。

判断方法（逐项核对，不要跳步）：
1. 把用户的问题拆成若干**语义成分**：要看的指标/度量、分组维度、时间范围、过滤条件。
2. 逐个成分去候选表/字段里找对应项：
   - 指标/度量：有没有可聚合的数值字段（如 amount、price、cnt）
   - 分组维度：有没有对应的维度字段（如 region、category、node_name）
   - 时间范围：有没有时间字段（如 info_date、create_time）
   - 过滤条件：值能否落到某个字段上
3. 系统会额外给出「问题里没有匹配到任何字段的片段」，这些是**最可能缺失的成分**，重点核对。

判定标准（宁可少问，不可乱问）：
- 只要有任何一个**关键语义成分**在候选表/字段里找不到对应项 → sufficient = false，并说明缺什么
- 所有成分都有着落（哪怕是不同表里的字段，后续可以由系统关联）→ sufficient = true
- 字段存在但含义不完全对应时（如 name 字段实际存的是编码），也算「不够」，应要求澄清

澄清问题的要求：
- 一次只问一件事，问最关键的那个缺口
- 给出 2~5 个**可以直接点选**的选项，选项必须是具体的表名/字段名/取值，不要问「你想查什么」这种空话
- 用户可能不了解技术细节，选项 label 要用业务语言

只输出 JSON：
{
  "sufficient": true | false,
  "missing": ["缺失的语义成分描述"],
  "questions": null | {
    "question": "一句话说清缺什么",
    "options": [{"value": "回填值", "label": "业务语言选项", "hint": "可选说明"}],
    "multiple": false
  }
}`;

/** 把判断节点的原始 JSON 归一化为 Judgment（容忍模型不听话的各种形态） */
export function normalizeJudgment(raw: unknown, fallbackQuestion: string): Judgment {
  const o = (raw ?? {}) as Record<string, unknown>;
  const sufficient = o.sufficient === true;
  const missing = Array.isArray(o.missing)
    ? o.missing.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 6)
    : [];

  // 足够时不带澄清问题，避免模型两边都填造成歧义
  if (sufficient) return { sufficient: true, missing };

  const q = o.questions;
  const questions = q ? normalizeClarify(q, fallbackQuestion, "recall") : normalizeClarify(null, fallbackQuestion, "recall");
  return { sufficient: false, missing, questions };
}
