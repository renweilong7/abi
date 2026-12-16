/**
 * 最终回答的文本处理（服务端与前端共用）。
 *
 * 为什么单独成文件：历史上 Agent 被要求输出 JSON（`{summary, explanation, chart…}`），
 * 前端再把 summary / explanation 分别塞进两个 `<p>`。这个约定已经废弃，但库里还留着
 * 两种旧数据：
 *   1. 旧 JSON 信封（模型用中文全角逗号也能把 `JSON.parse` 弄挂）；
 *   2. `summary = 原文前 300 字`、`explanation = 剩下的部分` 的降级切分。
 * 新数据只存一份 Markdown 正文（`outcome.answer`）。渲染与历史都要经过这里，
 * 才能既不丢旧数据、也不让旧的 300 字切分继续把 Markdown 撕成两半。
 *
 * 这里不依赖 marked / React / drizzle：前后端都能直接 import。
 */

export type AnswerOutcomeLike = {
  /** 新协议：完整 Markdown 正文 */
  answer?: string;
  /** 旧协议 / 会话列表用的一句话摘要 */
  summary?: string;
  /** 旧协议：摘要之外的展开说明（可能与前 300 字切分混用） */
  explanation?: string;
};

export type ParsedFinalAnswer = {
  /** 完整 Markdown 正文 */
  answer: string;
  /** 会话列表 / 历史里用的一行纯文本摘要 */
  summary: string;
  /** 命中了旧 JSON 信封（用于兼容判断） */
  legacyEnvelope: boolean;
};

export type AnswerEnvelope = { summary: string; explanation: string };

/* ------------------------------------------------------------------ 旧 JSON 信封 */

/**
 * 宽松 JSON 解析：先按标准 JSON 解析，失败后修复模型最常犯的三类错误再试一次。
 *
 *   - 中文全角逗号 / 冒号被当成 JSON 分隔符（`"explanation":"…"，"chart":`）
 *   - 字符串里出现真实换行 / Tab（模型忘了转义）
 *   - 尾随逗号
 *
 * 只修字符串**之外**的标点；字符串内部的中文原样保留。
 * 修不好就返回 null —— 宁可把原文当 Markdown 显示，也不猜内容。
 */
export function parseJsonLoose(text: string): unknown {
  const raw = text.replace(/^\uFEFF/, "");
  try {
    return JSON.parse(raw);
  } catch {
    /* 继续尝试修复 */
  }

  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") continue;
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    // 全角标点当成 JSON 分隔符用：只有字符串之外才可能是这种错误
    if (ch === "，" || ch === "：") {
      out += ch === "，" ? "," : ":";
      continue;
    }
    // 尾随逗号：`,` 后面只有空白和 `}` / `]`
    if (ch === ",") {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j]!)) j++;
      if (raw[j] === "}" || raw[j] === "]") continue;
      out += ch;
      continue;
    }
    out += ch;
  }

  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/** 从一段文本里尝试读出旧协议的 `{ summary, explanation }` 信封 */
export function detectAnswerEnvelope(text: string): AnswerEnvelope | null {
  const raw = (text ?? "").trim();
  if (!raw) return null;
  const candidates: string[] = [raw];
  const fence = raw.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  if (fence?.[1]) candidates.push(fence[1].trim());
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1));

  for (const candidate of candidates) {
    const parsed = parseJsonLoose(candidate);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    const summary = typeof obj.summary === "string" ? obj.summary : "";
    const explanation = typeof obj.explanation === "string" ? obj.explanation : "";
    if (summary.trim() || explanation.trim()) {
      return { summary: summary.trim(), explanation: explanation.trim() };
    }
  }
  return null;
}

function envelopeToMarkdown(env: AnswerEnvelope): string {
  return [env.summary, env.explanation].filter(Boolean).join("\n\n");
}

/* ------------------------------------------------------------------ Markdown → 纯文本 */

/** 从 Markdown 里抽一行可读的纯文本，供会话列表 / 历史摘要使用 */
export function plainPreview(markdown: string, max = 160): string {
  const text = (markdown ?? "")
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/* ------------------------------------------------------------------ 最终回答 */

/**
 * 解析模型最终输出。
 *
 * 新协议：模型直接输出 Markdown，原样收下，只派生出列表摘要。
 * 旧协议：如果模型（或历史回放）仍输出 JSON 信封，则转成 Markdown 显示，不让用户看到裸 JSON。
 */
export function parseFinalAnswer(text: string): ParsedFinalAnswer {
  const raw = (text ?? "").trim();
  if (!raw) return { answer: "", summary: "", legacyEnvelope: false };
  const env = detectAnswerEnvelope(raw);
  if (env) {
    const answer = envelopeToMarkdown(env);
    return { answer, summary: plainPreview(env.summary || env.explanation), legacyEnvelope: true };
  }
  return { answer: raw, summary: plainPreview(raw), legacyEnvelope: false };
}

/**
 * 取得一轮最终回答的 Markdown。
 *
 * 新数据直接用 `answer`。旧数据按存在形态回填：
 *   - `summary` 正好 300 字 + 有 `explanation`：是旧的「前 300 字 / 其余」硬切，
 *     合并后再尝试解析 JSON 信封（修掉中文逗号），修不好就把两段接回原文；
 *   - 否则把 summary 当结论、explanation 当补充说明，中间留一个空行。
 */
export function finalAnswerMarkdown(outcome: AnswerOutcomeLike | null | undefined): string {
  if (!outcome) return "";
  const answer = (outcome.answer ?? "").trim();
  if (answer) return answer;
  const rawSummary = outcome.summary ?? "";
  const rawExplanation = outcome.explanation ?? "";
  const summary = rawSummary.trim();
  const explanation = rawExplanation.trim();
  if (!summary && !explanation) return "";

  // 判据用未 trim 的原值：旧逻辑的 summary 恰好是原文前 300 个字符
  if (rawSummary.length === 300 && rawExplanation) {
    // 不用 trimmed 值拼接：300 字的切口可能正好落在空格或换行上
    const joined = `${rawSummary}${rawExplanation}`;
    const env = detectAnswerEnvelope(joined);
    return env ? envelopeToMarkdown(env) : joined.trim();
  }

  const env = detectAnswerEnvelope(summary);
  if (env && !explanation) return envelopeToMarkdown(env);
  if (explanation) return `${summary}\n\n${explanation}`.trim();
  return summary;
}

/** 一行纯文本摘要（给会话列表 / 历史用） */
export function answerPreview(outcome: AnswerOutcomeLike | null | undefined, max = 160): string {
  const markdown = finalAnswerMarkdown(outcome);
  if (!markdown) return "";
  return plainPreview(markdown, max);
}
