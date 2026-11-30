/**
 * 问数执行轨迹（Trace）
 *
 * 参照 DSH 的「轨迹」视图：把一次问数拆成带时间戳与耗时的 span 列表，
 * 每一步都记录输入/输出、耗时、成功与否，而不是一个假的进度条。
 *
 * 位置说明：本文件原先放在 `app/(console)/ask/` 下，属于**客户端目录**却承担了
 * 服务端契约的职责（`server/semantic/trace.ts` 反过来 import 它）。旧问数 UI 删除后
 * 搬到这里：轨迹是服务端产出的数据契约，不是某个页面的私有类型。
 */

export type TraceKind =
  | "auth" // 数据授权
  | "recall" // 治理上下文召回
  | "intent" // 提问意图分流（闲聊 / 平台问题 / 数据问题）
  | "clarify" // 澄清预判（产出 IR 之前确认用哪张表）
  | "reply" // 直接回答（闲聊与平台问题，不走 SQL）
  | "prompt" // 组装 prompt
  | "llm" // 模型调用
  | "plan" // 宽表计划（阶段 A）
  | "wide" // 拉宽 SQL 组装
  | "calc" // 宽表计算 SQL（阶段 B；已停用，仅保留以兼容历史轨迹回放）
  | "qualify" // 表名库限定（裸表名补全为 库.表）
  | "retry" // 执行失败后的重试生成
  | "fixup" // 标识符修复（中文别名加引号）
  | "guard" // SQL 闸门
  | "policy" // 权限改写
  | "execute" // 执行
  | "fallback"; // 回退说明

export type TraceStatus = "ok" | "warn" | "error" | "skipped";

/** 展示用的键值明细（老字段，新代码改用 output.input / output.output） */
export type TraceDetail = { label: string; value: string; mono?: boolean };

/**
 * 一步的「输出」。
 *
 * 分成三段是为了让 UI 能按「关键指标 → 表格 → 原文」分层渲染，
 * 而不是把一大堆字符串糊在一起：
 *   - metrics  一行一个的统计（耗时、召回表数、token …）
 *   - tables   结构化表格（召回的候选表、宽表列 …）
 *   - sections 文本块（SQL、prompt、命中词、说明 …）
 */
export type TraceSection = {
  label: string;
  value: string;
  mono?: boolean;
  /** tone=warn 用于提示类内容（回退原因、被排除项），error 用于失败信息 */
  tone?: "default" | "muted" | "warn" | "error" | "success";
  /** 默认折叠（长文本，如完整 prompt） */
  collapsed?: boolean;
};

export type TraceTable = {
  label: string;
  columns: string[];
  rows: (string | number | null)[][];
  /** 行高亮：按行下标强调某几行（如召回第一名） */
  highlight?: number[];
  /** 单元格着色：key 形如 `${row}:${col}`，用于分数的高低色 */
  tones?: Record<string, TraceSection["tone"]>;
  /** 表格下方的一行说明 */
  note?: string;
};

export type TraceOutput = {
  summary?: string;
  metrics?: { label: string; value: string; tone?: TraceSection["tone"] }[];
  tables?: TraceTable[];
  sections?: TraceSection[];
  /**
   * 真正发给模型的消息列表（role + content），**按条**保存而不是拼成一段文本。
   *
   * 为什么单独一个字段：过去把 system 与对话拼成「【系统提示词】…【对话】…」的一坨，
   * 容易让人误读成「只发了一条拼接好的 prompt」，也分不清哪段是谁说的话。
   * 这里保存的就是 chat() 的入参，UI 一条一条渲染。
   */
  messages?: TraceMessage[];
};

/** 发给模型的一条消息（与 OpenAI chat/completions 的 messages 一一对应） */
export type TraceMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type TraceSpan = {
  id: string;
  kind: TraceKind;
  /** 展示标题，如「召回治理上下文」 */
  title: string;
  status: TraceStatus;
  /** 相对开始时刻（ms） */
  startMs: number;
  /** 耗时（ms） */
  durationMs: number;
  /** 一句话结果摘要，直接显示在时间轴上 */
  summary?: string;
  /** 结构化输出（新） */
  output?: TraceOutput;
  /** 老字段：扁平键值明细；有 output 时不显示，仅为历史记录兼容 */
  detail?: TraceDetail[];
  /** 本步的输入（新建的 span 在 start 时传入，既有 span 通过 input 补记） */
  input?: TraceOutput;
  /** 模型调用的 token 数 */
  tokens?: number;
};

export type Trace = {
  /** 总耗时 */
  totalMs: number;
  /** 是否走了两阶段宽表流程 */
  twoStage: boolean;
  spans: TraceSpan[];
};

export const TRACE_KIND_META: Record<TraceKind, { label: string; color: string }> = {
  auth: { label: "授权", color: "bg-slate-400" },
  recall: { label: "召回", color: "bg-sky-500" },
  intent: { label: "分流", color: "bg-cyan-500" },
  clarify: { label: "澄清", color: "bg-amber-500" },
  reply: { label: "回答", color: "bg-teal-600" },
  prompt: { label: "Prompt", color: "bg-violet-500" },
  llm: { label: "模型", color: "bg-brand-600" },
  plan: { label: "计划", color: "bg-violet-500" },
  wide: { label: "拉宽", color: "bg-teal-500" },
  calc: { label: "计算", color: "bg-indigo-500" },
  qualify: { label: "库名", color: "bg-sky-600" },
  retry: { label: "重试", color: "bg-rose-500" },
  fixup: { label: "修复", color: "bg-orange-500" },
  guard: { label: "闸门", color: "bg-amber-500" },
  policy: { label: "权限", color: "bg-emerald-500" },
  execute: { label: "执行", color: "bg-emerald-600" },
  fallback: { label: "回退", color: "bg-slate-400" },
};

/** 把老字段 detail 归一成新结构，让新老记录共用一套渲染 */
export function spanOutput(span: TraceSpan): TraceOutput | undefined {
  if (span.output) return span.output;
  if (span.detail?.length) {
    return {
      summary: span.summary,
      sections: span.detail.map((d) => ({ label: d.label, value: d.value, mono: d.mono })),
    };
  }
  return undefined;
}

/** 本步是否值得展开（有输入或输出，或老记录带明细） */
export function spanHasIO(span: TraceSpan): boolean {
  return Boolean(span.input || span.output || span.detail?.length);
}

/** 统计某一步的输入输出规模，用在折叠状态下的提示上 */
export function ioSummary(span: TraceSpan): string {
  const out = spanOutput(span);
  const n = (x?: TraceOutput) => (x ? (x.metrics?.length ?? 0) + (x.tables?.length ?? 0) + (x.sections?.length ?? 0) : 0);
  const parts: string[] = [];
  if (span.input) parts.push(`输入 ${n(span.input)} 项`);
  if (out) parts.push(`输出 ${n(out)} 项`);
  return parts.join(" · ");
}
