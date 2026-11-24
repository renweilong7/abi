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
  metrics: { name: string; code: string; expression: string }[];
  terms: { term: string; definition: string }[];
  notes: string[];
};

export type PolicyInfo = {
  filters: { column: string; operator: string; values: string[]; scopeName: string }[];
  masks: { column: string; action: string; scopeName: string }[];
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
