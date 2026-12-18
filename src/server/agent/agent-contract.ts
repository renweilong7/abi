/**
 * ABI Agent 的事件 / 参数 / 结果契约。
 *
 * 旧 app 内 Pi SDK 运行时已经删除；本文件只保留被沙箱 Pi worker、TaskRunner、
 * TaskFolder 和前端契约共用的纯类型与数据转换函数，不依赖 Pi SDK。
 */
import type { SessionUser } from "@/server/auth";
import type { ConversationMode } from "./turns";
import type { TaskScope } from "./run-stream";

/**
 * 一次 Agent 运行的事件。
 *
 * 两类消费者：
 *   1. 执行过程（任务台的步骤时间线）—— 关心「现在到哪一步了」
 *   2. 轨迹面板（DSH 风格的调用详情）—— 关心「模型说了什么、工具收到什么、返回什么」
 * 后者要求比前者细：模型调用的起止、每次助手消息的完整内容、工具入参与返回原文。
 */
export type AgentEvent =
  /** 模型流式增量（用于实时正文） */
  | { type: "text"; text: string }
  /**
   * 一次模型调用开始。
   *
   * Pi 在 `agent_start` / `turn_start` 时不暴露「请求已发出」的精确时刻，
   * 但一条助手消息的开始（`message_start` 且 role=assistant）就等于一次模型调用开始 ——
   * 有了它，轨迹上才能画出「模型」泳道并给出真实耗时。
   */
  | { type: "llm_start"; index: number }
  /** 一次模型调用结束（拿到完整回复） */
  | {
      type: "llm_end";
      index: number;
      durationMs: number;
      /** 这次回复的完整文本（工具调用轮次里通常是空或一句话） */
      text: string;
      /** 该次回复发起的工具调用名列表 */
      toolCalls: string[];
      /** token 用量（Pi 在消息里带 usage 时才有） */
      usage?: { input?: number; output?: number };
    }
  /** 一条完整的助手消息（轨迹的行内容与时间线都靠它） */
  | { type: "assistant_message"; text: string; toolCalls: string[] }
  | { type: "tool_start"; tool: string; args: unknown; toolCallId?: string }
  | {
      type: "tool_end";
      tool: string;
      ok: boolean;
      durationMs?: number;
      preview?: string;
      /**
       * 工具返回的**完整** JSON 文本。
       *
       * 只给 preview 不够用：preview 截断在 500 字，工具结果里的 rows / columns
       * 往往在后面，任务台要它来渲染数据表与图表。由服务端内部消费，不进前端事件。
       */
      resultText?: string;
      /** 工具入参原文（轨迹详情需要与返回配对展示） */
      args?: unknown;
      toolCallId?: string;
    }
  /**
   * 模型向用户提问（`ask_user`）。UI 渲染成一张问题卡片，用户答复后经由
   * `POST /api/conversations/turn/answer` 交回等待中的工具调用，本轮继续。
   */
  | {
      type: "question";
      id: string;
      turnId: string | null;
      question: string;
      options?: string[];
      allowCustom: boolean;
      kind: "clarify" | "confirm";
      context?: string;
    }
  /**
   * 模型提交了一份治理提案（`govern_*` / `govern_submit`）。前端据此立刻把卡片渲染在对话流里，
   * 不必等整轮结束再刷新。
   *
   * 提案的完整内容（明细、冲突、当前状态）由 `GET /api/govern/proposals/[id]` 拉取，
   * 这里只带 id —— 事件流应当轻，卡片状态则会随审批变化，不适合塞进事件。
   */
  | { type: "proposal"; proposalId: string; turnId: string | null }
  /** 用户已回答 / 问题已失效（超时、停止、本轮结束） */
  | {
      type: "question_closed";
      id: string;
      turnId: string | null;
      answer?: string;
      reason?: "timeout" | "aborted" | "run_ended" | "unavailable";
    }
  | { type: "run_end"; ok: boolean; aborted?: boolean }
  | { type: "error"; message: string };

export type AgentToolTrace = {
  tool: string;
  args: unknown;
  ok: boolean;
  durationMs?: number;
  /** 结果预览（前 500 字），供轨迹面板展示 */
  preview?: string;
  /** 结构化结果（仅在 captureFullTrace 时收集） */
  detail?: ToolRunDetail;
};

export type RunAgentParams = {
  user: SessionUser;
  /** 用户消息 */
  message: string;
  /**
   * 用户显式收窄的范围（可选）。缺省 = 全部可问范围，由模型自己挑库。
   *
   * 这里只影响系统提示词里的「检索范围」一句，**不影响任何工具的实际执行**：
   * 执行落哪个库永远是 `execute_sql` 入参里的 `datasourceId`。
   */
  scope?: TaskScope | null;
  conversationId?: string | null;
  /**
   * 轮次 ID（= `turns.id`，与 runTask 的 taskId 相同）。
   *
   * 写进工具上下文 → `query_runs.turn_id`，资产面板据此把「这一句提问跑过的查询」
   * 聚成一组，并标出哪一个是本轮主结果。
   */
  turnId?: string | null;
  /**
   * 历史轮次（由调用方从 `turns` 表读出，见 `loadConversationHistory`）。
   *
   * Pi worker 的 session 是持久化的；这里只在 Pi session 为空（例如老会话迁移、
   * session 文件丢失）时，作为首条 prompt 的历史摘要兜底。
   */
  history?: { question: string; answer: string; sql?: string; tables?: string[] }[];
  /**
   * 会话模式：ask（智能问数）| govern（资产治理）| chart（AI 建图）。
   *
   * 决定内部 MCP 工具池与提示词：治理模式拿不到 execute_sql 等问数工具，
   * 问数模式拿不到治理工具。
   */
  mode?: ConversationMode;
  /** 是否记录工具完整输出（评测/轨迹面板需要）。默认只留预览，避免把大结果集留在内存里 */
  captureFullTrace?: boolean;
  /** 事件回调：做流式展示 */
  onEvent?: (event: AgentEvent) => void;
  /** 取消信号（用户点「停止」） */
  signal?: AbortSignal;
};

/** 工具返回里 UI 渲染需要的字段（不收集大结果集，只留摘要与内联行） */
export type ToolRunDetail = {
  tool: string;
  status?: "success" | "error";
  executedSql?: string;
  rows?: Record<string, unknown>[];
  columns?: { name: string; type: string }[];
  totalRows?: number;
  appliedRewrites?: unknown;
  error?: { message: string; verdict?: string; hints?: string[] };
  warnings?: string[];
};

export type RunAgentResult = {
  /** 最终回答（Markdown 原文；前端按 Markdown 渲染） */
  text: string;
  /** 本次用到的模型 */
  model: string;
  /** 模型原始名（如 deepseek-flash），用于 UI 角标 */
  modelId: string;
  toolTrace: AgentToolTrace[];
  /** 工具调用里有用的渲染字段（取「最近一次成功的 execute_sql」） */
  toolDetail?: ToolRunDetail;
  /** 本次运行的总耗时 */
  durationMs: number;
  aborted: boolean;
  /**
   * 本次运行**真正执行过查询**的数据源（按首次出现顺序，`execute_sql` 收口）。
   *
   * 「提问前不选库」之后，一轮用了哪些库只能在跑的过程中知道；
   * 任务层把它并进 `evidence.datasources`，会话里据此「必要时显示来源」。
   */
  executedDatasources: { id: string }[];
};

export class AgentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/** 当前时间（给提示词做日期锚点） */

/* ------------------------------------------------------------------ 辅助 */

/* ------------------------------------------------------------------ 辅助 */

/** 把历史轮次拼成一段「此前对话」，放在当前问题前面 */
export function withHistory(
  history: { question: string; answer: string; sql?: string; tables?: string[] }[],
  message: string,
): string {
  if (history.length === 0) return message;
  const lines: string[] = ["## 此前的对话（供参考，不要重复上一轮的结论）"];
  for (const [i, t] of history.entries()) {
    lines.push(`### 第 ${i + 1} 轮`);
    if (t.question) lines.push(`用户：${t.question}`);
    lines.push(`助手：${t.answer}`);
    if (t.sql) lines.push(`当时执行的 SQL：\n\`\`\`sql\n${t.sql}\n\`\`\``);
    if (t.tables?.length) lines.push(`涉及的表：${t.tables.join("、")}`);
  }
  lines.push("", "## 本轮问题", message);
  return lines.join("\n");
}

/**
 * 从工具返回的 JSON 文本里挑出 UI 要用的字段。
 *
 * 工具统一返回 JSON 字符串（content[0].text），这里只取渲染需要的部分：
 * execute_sql 的记录里包含 executedSql / rows / columns / appliedRewrites，
 * 其它工具只借它的 warnings 与 error。解析失败就返回 undefined —— 展示层的问题
 * 绝不能反过来影响 Agent 运行。
 */
export function pickToolDetail(tool: string, text: string): ToolRunDetail | undefined {
  if (!text) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;

  // 工具错误：MCP / Pi 都把错误包装成 { error: {...} }
  const err = d.error as { message?: string; verdict?: string; hints?: string[] } | undefined;
  if (err && typeof err.message === "string") {
    return { tool, status: "error", error: { message: err.message, verdict: err.verdict, hints: err.hints } };
  }

  if (tool !== "execute_sql") {
    const warnings = Array.isArray(d.warnings) ? (d.warnings as string[]) : undefined;
    return warnings?.length ? { tool, warnings } : undefined;
  }

  return {
    tool,
    status: d.status === "error" ? "error" : "success",
    executedSql: typeof d.executedSql === "string" ? d.executedSql : undefined,
    rows: Array.isArray(d.rows) ? (d.rows as Record<string, unknown>[]) : undefined,
    columns: Array.isArray(d.columns) ? (d.columns as { name: string; type: string }[]) : undefined,
    totalRows: typeof d.totalRows === "number" ? d.totalRows : undefined,
    appliedRewrites: d.appliedRewrites,
    warnings: Array.isArray(d.warnings) ? (d.warnings as string[]) : undefined,
  };
}

/* ------------------------------------------------------------------ 消息解析 */

/**
 * 从模型回复里取纯文本。
 *
 * Pi 的 `message.content` 在不同提供方/轮次下形态不一：
 *   - 字符串
 *   - `[{ type: "text", text: "..." }, { type: "toolCall", ... }]`
 * 这里统一取「所有 text 片段拼接」，忽略图片与工具调用块。
 */
export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const p = part as { type?: string; text?: unknown };
        if (typeof p.text === "string") return p.text;
      }
      return "";
    })
    .join("");
}

/** 从模型回复里取工具调用（名称 + 入参） */
export function extractToolCalls(content: unknown): { name: string; args: unknown }[] {
  if (!Array.isArray(content)) return [];
  const out: { name: string; args: unknown }[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; name?: string; input?: unknown; args?: unknown; arguments?: unknown };
    if (p.type !== "toolCall" && p.type !== "tool_call" && p.type !== "function_call") continue;
    if (typeof p.name !== "string") continue;
    out.push({ name: p.name, args: p.input ?? p.args ?? p.arguments });
  }
  return out;
}

/** 读取 token 用量（字段名在不同提供方下不一致，尽量兼容） */
export function readUsage(usage: unknown): { input?: number; output?: number } | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const input = num(u.input) ?? num(u.inputTokens) ?? num(u.prompt_tokens) ?? num(u.promptTokens);
  const output = num(u.output) ?? num(u.outputTokens) ?? num(u.completion_tokens) ?? num(u.completionTokens);
  if (input === undefined && output === undefined) return undefined;
  return { input, output };
}
