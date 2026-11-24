/**
 * 问数执行轨迹（Trace）
 *
 * 参考 DSH 的「轨迹」视图：把一次问数拆成带时间戳与耗时的 span 列表，
 * 每一步都记录输入/输出摘要、耗时、成功与否，而不是一个假的进度条。
 *
 * 与 query_runs 的关系：run 是「一次问数」的持久化单元，trace 挂在它的 payload 里，
 * 前端按 run 拉取（历史记录可回放）。
 */

export type TraceKind =
  | "auth" // 数据授权
  | "recall" // 治理上下文召回
  | "intent" // 提问意图分流（闲聊 / 平台问题 / 数据问题）
  | "reply" // 直接回答（闲聊与平台问题，不走 SQL）
  | "prompt" // 组装 prompt
  | "llm" // 模型调用
  | "plan" // 宽表计划（阶段 A）
  | "wide" // 拉宽 SQL 组装
  | "calc" // 宽表计算 SQL（阶段 B）
  | "fixup" // 标识符修复（中文别名加引号）
  | "guard" // SQL 闸门
  | "policy" // 权限改写
  | "execute" // 执行
  | "fallback"; // 回退说明

export type TraceStatus = "ok" | "warn" | "error" | "skipped";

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
  /** 展开后看到的明细：键值对或文本块 */
  detail?: { label: string; value: string; mono?: boolean }[];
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
  reply: { label: "回答", color: "bg-teal-600" },
  prompt: { label: "Prompt", color: "bg-violet-500" },
  llm: { label: "模型", color: "bg-brand-600" },
  plan: { label: "计划", color: "bg-violet-500" },
  wide: { label: "拉宽", color: "bg-teal-500" },
  calc: { label: "计算", color: "bg-indigo-500" },
  fixup: { label: "修复", color: "bg-orange-500" },
  guard: { label: "闸门", color: "bg-amber-500" },
  policy: { label: "权限", color: "bg-emerald-500" },
  execute: { label: "执行", color: "bg-emerald-600" },
  fallback: { label: "回退", color: "bg-slate-400" },
};
