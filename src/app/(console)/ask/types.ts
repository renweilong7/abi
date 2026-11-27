/** 问数工作台共用类型（客户端与服务端契约） */
import type { Trace } from "./trace-types";

export type SourceItem = {
  id: string;
  name: string;
  type: string;
  status: string;
  tables: number;
  accessible: boolean;
};

export type ContextInfo = {
  datasourceId: string;
  datasourceName: string;
  tables: { id: string; name: string; displayName: string; certified: boolean }[];
  /** 召回置信度：仅作提示，不代表结果对错 */
  confidence: "high" | "medium" | "low";
  notes: string[];
};

export type PolicyInfo = {
  filters: { column: string; operator: string; values: string[]; scopeName: string; sql?: string }[];
  masks: { column: string; action: string; scopeName: string }[];
  /** 执行前被强制补上的表级默认筛选（表级治理配置，对所有访问者生效） */
  defaultFilters?: { table: string; sql: string }[];
};

/** 澄清选项（与 src/server/semantic/clarify.ts 一致） */
export type ClarifyOption = {
  value: string;
  label: string;
  hint?: string;
};

/** 结构化澄清请求：前端据此渲染可点选的卡片 */
export type ClarifyRequest = {
  question: string;
  options?: ClarifyOption[];
  allowfreeText?: boolean;
  multiple?: boolean;
  resumeAs?: "continue";
  from?: "plan" | "sql" | "recall";
};

export type AskResult = {
  status: "success" | "blocked" | "error" | "clarify" | "reply";
  conversationId: string;
  messageId?: string;
  question: string;
  sql?: string;
  guardedSql?: string;
  title?: string;
  thought?: string;
  explanation?: string;
  chart?: "line" | "bar" | "pie" | "table" | "kpi";
  xField?: string;
  yFields?: string[];
  columns?: { name: string; type: string }[];
  rows?: Record<string, unknown>[];
  rowCount?: number;
  durationMs?: number;
  context?: ContextInfo;
  policy?: PolicyInfo;
  warnings?: string[];
  error?: string;
  model?: string;
  tokens?: number;
  /** 直接对话回答（status = "reply"）：闲聊或平台问题，不来自任何查询 */
  reply?: string;
  /** 本轮分流结论 */
  intent?: "data" | "chitchat" | "meta";
  /** 结构化澄清（status = "clarify"） */
  clarify?: ClarifyRequest;
  /**
   * 多结果集：IR 里的表互相不连通时，引擎按连通性拆成多组分别查询。
   * 长度 > 1 时应按「多张表并列」展示，各结果集之间不做合并。
   */
  parts?: {
    tables: string[];
    columns: { name: string; type: string }[];
    rows: Record<string, unknown>[];
    rowCount: number;
    sql: string;
    /** 一行代表什么 */
    grain: string;
  }[];
  /** 执行轨迹 */
  trace?: Trace;
};

export type Conversation = { id: string; title: string; datasourceId: string | null; updatedAt: number; pinned: boolean };

export type PolicyPanel = {
  visibleTables: number;
  totalTables: number;
  unrestricted: boolean;
  scope: {
    scopes: {
      id: string;
      name: string;
      rowRules: { table: string; column: string; operator: string; values: string[] }[];
      columnRules: { table: string; column: string; action: string }[];
    }[];
  };
};
