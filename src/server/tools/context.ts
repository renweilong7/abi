/**
 * MCP 工具层 · 共享类型
 *
 * 设计文档：docs/mcp-tools-design.md
 *
 * 这里只放**跨工具共享**的类型：工具上下文、审计、以及各方言的输出契约。
 * 每个工具自己的 Input / Output 类型放在对应文件里，Zod schema 统一在 schemas.ts。
 */
import type { Dialect, Driver, SourceType } from "@/server/connectors";
import type { SessionUser } from "@/server/auth";
import type { AccessPlan } from "@/server/policy/access";
import type { AskUserInput, AskUserOutput } from "@/server/agent/ask-user";

/**
 * 工具执行上下文。
 *
 * 由 MCP 层 / Agent SDK 层构造一次，同一轮对话里所有工具共享：
 *   - `user` / `plan` 由 Bearer token 解析而来，**工具内部不可改写**
 *   - `driver()` 按需打开数据源连接（连接池由 connectors/pool 复用）
 *   - `audit()` 写入审计日志（异步 fire-and-forget，绝不阻塞工具结果）
 */
export type ToolContext = {
  user: SessionUser;
  /** 本次请求来自哪里：MCP 外部 Agent / ABI 内置 Agent SDK / 评测脚本 / 看板取数 */
  origin: "mcp" | "agent" | "eval" | "dashboard";
  /** 可选的会话 ID（ABI 内置问数时会带上，用于把工具调用串成一次问数记录） */
  conversationId?: string | null;
  /** 当前轮次的用户原始输入（图表来源/审计标注用；没有会话的工具调用为空） */
  question?: string | null;
  /**
   * 可选的**轮次** ID（= `turns.id` / `runTask` 的 taskId）。
   *
   * 会话里一次追问会执行很多次 execute_sql（探查、明细、核对…），
   * 只靠 conversationId 分不出「哪一次是这一句问出来的」。台账 `query_runs.turn_id` 记它，
   * 资产面板才能按轮分组、标出「本轮主结果」。
   */
  turnId?: string | null;
  /** 客户端信息（MCP initialize 的 clientInfo），只用于审计 */
  clientInfo?: { name?: string; version?: string } | null;
  /**
   * 调用凭证的观测标签：`pat:<last4>` / `conv:<id>` / `user:<id>`。
   *
   * **只写进 `query_runs.scope_key` 供排查，不参与任何访问判定**：
   * 取消 saveAs 之后 runId 唯一确定一张结果表，收窄作用域只会制造
   * 「同一个 runId 换条令牌就 not_found」的困惑（见落地文档 §4.4）。
   */
  scopeKey?: string;
  /**
   * 向用户提问的通道（**只有 ABI 内置 Agent 有**）。
   *
   * MCP 调用里恒为 undefined：外部 Agent（Codex / Claude Code 等）自带提问能力，
   * 我们不再经 MCP 暴露 ask_user，免得同一个客户端里出现两个「问用户」的工具。
   * 见 `server/agent/ask-user.ts`。
   */
  ask?: (input: AskUserInput, signal?: AbortSignal) => Promise<AskUserOutput>;

  /** 取某个数据源的访问计划（含行/列规则），带进程内缓存 */
  accessPlan: (datasourceId: string) => Promise<AccessPlan>;
  /** 取某个数据源的连接（按需打开，同一数据源复用） */
  driver: (datasourceId: string) => Promise<{ driver: Driver; dialect: Dialect; name: string; type: SourceType }>;
  /** 写一条审计；实现方必须吞掉异常，审计失败不能影响业务 */
  audit: (entry: ToolAuditEntry) => void;
};

export type ToolAuditEntry = {
  tool: string;
  /** 脱敏后的入参摘要（不含 SQL 原文以外的敏感信息） */
  input: Record<string, unknown>;
  status: "ok" | "error" | "blocked";
  /** 一句话结果摘要 */
  summary: string;
  durationMs: number;
  /** execute_sql / probe_column_values 额外记录实际执行的 SQL */
  executedSql?: string;
  datasourceId?: string | null;
  error?: string;
};

/* ------------------------------------------------------------------ 通用输出片段 */

/** 命中原因（可解释性）：让 Agent 能说明「为什么是这张表 / 这个字段」 */
export type MatchReason = {
  /** 命中的是哪种资产 */
  kind: "name" | "displayName" | "alias" | "keyword" | "tag" | "comment" | "tableName" | "sample" | "metric";
  /** 词表里命中的那个词 */
  text: string;
  /** 问题文本里被命中的片段 */
  token: string;
  /** 命中强度：整词 1.0，部分命中 0.45~0.9 */
  strength: number;
};

/** 某一列的口径与访问级别 */
export type ColumnAccessLevel = "normal" | "masked";

/** 表详情里的列定义 */
export type ToolColumn = {
  name: string;
  displayName: string;
  dataType: string;
  semanticType: string;
  /** metric（指标列）| dimension（维度列）| none */
  role: string;
  comment: string;
  isPk: boolean;
  isNullable: boolean;
  aliases: string[];
  /** 被 mask 策略影响时为 "masked"，此时 stats 恒为 null、classification 置空 */
  accessLevel: ColumnAccessLevel;
  classification: string;
  stats: ColumnStats | null;
};

/** 列统计信息（来自元数据扫描） */
export type ColumnStats = {
  nullRatio?: number;
  distinct?: number;
  min?: string | number | null;
  max?: string | number | null;
  samples?: unknown[];
};

/** 表级默认筛选的一条（可直接拼进 WHERE） */
export type ToolDefaultFilter = {
  column: string;
  op: string;
  values: string[];
  /** 渲染好的 SQL 片段（不带别名） */
  sql: string;
};

/** 一次工具调用的错误（工具内部抛这个，由 MCP 层转成 isError 结果） */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly code: ToolErrorCode = "internal",
    readonly suggestions: string[] = [],
  ) {
    super(message);
  }
}

export type ToolErrorCode =
  | "not_found" // 资产不存在（表 / 指标 / runId）
  | "forbidden" // 无权限（grant 未覆盖 / 列被 deny）
  | "invalid_input" // 入参不合法
  | "guard_blocked" // SQL 未通过安全闸门
  | "execution_failed" // 源库执行报错
  | "internal"; // 其它
