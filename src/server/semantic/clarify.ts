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

/* ------------------------------------------------------------------ 澄清预判 */

/** 参与判定的表摘要（只依赖召回结果，不碰数据库/模型） */
export type ClarifyTable = {
  name: string;
  displayName: string;
  comment: string;
  certified: boolean;
  score: number;
  /** 命中的列数（score > 0） */
  hitColumns: number;
};

/**
 * 判断「是否需要先向用户确认用哪张表」，以及给出可选项。
 *
 * 放在**产出 IR 之前**：召回了多张表且彼此难以区分时，先问清楚，
 * 比生成一份可能在错表上执行的计划更省事 —— 也避免用户在错误的表上看到"正确形状的错误数字"。
 *
 * 判定原则（宁可少问，不可滥问）：
 *   只在**真正的歧义**下触发，而不是"召回超过 1 张表"就问 —— 那样每个问题都要交互。
 *
 * 触发条件（同时满足才问）：
 *   ① 候选表 ≥ 2
 *   ② 置信度不是 high（high 表示 Top1 明显领先，模型有能力自己选）
 *   ③ 存在「难以区分」的表组：
 *        - 同分/近分（与 Top1 差距 < 15%），或
 *        - 同构表（名称只差后缀，如 xxx 与 xxx_third、ind_yyy 与 da_yyy）
 *   ④ 该表组的命中列有重叠（都在回答同一件事），否则用户一看就知道该选哪个
 *
 * 返回 null 表示不需要澄清，直接往下走。
 */
export function detectTableAmbiguity(args: {
  question: string;
  confidence: "high" | "medium" | "low";
  tables: ClarifyTable[];
}): ClarifyRequest | null {
  const { confidence, tables } = args;
  if (tables.length < 2) return null;
  if (confidence === "high") return null;

  // 用户的问题里如果已经点明了某张表（表名/中文名出现），就排除它 —— 不必再问
  const q = args.question.toLowerCase();
  const named = (t: ClarifyTable) =>
    (t.name && q.includes(t.name.toLowerCase())) ||
    (t.displayName && t.displayName.length >= 2 && q.includes(t.displayName.toLowerCase()));

  const sorted = [...tables].filter((t) => !named(t)).sort((a, b) => b.score - a.score);
  if (sorted.length < 2) return null;
  const top = sorted[0];
  if (top.score <= 0) return null; // 全零分：不是"选哪张"，而是"没找到"，交给模型澄清

  // ---- 近分组：与 Top1 分数接近
  const nearGroup = sorted.filter((t) => t.score >= top.score * 0.85);

  // ---- 同构组：名称只差后缀/前缀（da_x 与 ind_x、x 与 x_third）
  const stem = (n: string) =>
    n
      .toLowerCase()
      .replace(/^(public|dim|fact|ods|dwd|dws|ads|app)_/, "")
      .replace(/_(third|third_party|temp|bak|old|new|v\d+)$/, "");
  const topStem = stem(top.name);
  const isomorphic = sorted.filter((t) => t !== top && stem(t.name) === topStem);

  const group = Array.from(new Set([...nearGroup, ...isomorphic]));
  if (group.length < 2) return null;

  // ---- 目的：这些表是不是在回答同一件事（命中列重叠）
  // 用"至少两张表都有命中列"作为代理信号；列名不一定能拿到（这里只拿到计数）
  const withHits = group.filter((t) => t.hitColumns > 0);
  if (withHits.length < 2) return null;

  const options = group.slice(0, 5).map((t) => ({
    value: t.name,
    label: t.displayName && t.displayName !== t.name ? `${t.displayName}（${t.name}）` : t.name,
    hint: t.certified ? "已认证" : undefined,
  }));

  const why =
    isomorphic.length > 0 && new Set(isomorphic.map((t) => t.name)).size > 0
      ? "这几张表结构相近，名字只差一个后缀"
      : "这几张表的相关度很接近";

  return {
    question: `${why}，不确定该用哪一张来回答「${args.question}」。请选择，或直接说明用哪张表。`,
    options,
    allowfreeText: true,
    multiple: false,
    resumeAs: "continue",
    from: "recall",
  };
}
