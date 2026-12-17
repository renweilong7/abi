/**
 * MCP 工具注册器
 *
 * 每个工具 = 一个**决策意图** / 一个**安全边界**（设计文档 §2）。
 * 注册器只负责：Zod 校验 → 计时 → 审计 → 统一错误码，
 * 业务逻辑全部在各自的 handler 里，便于单测与替换。
 */
import type { z } from "zod";
import { ZodError } from "zod";
import { ToolError, type ToolContext, type ToolErrorCode } from "./context";

export type ToolResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ToolErrorCode; message: string; suggestions?: string[] } };

export type ToolExecutionOptions = {
  /** 用户点「停止」时由 Pi 传入；沙箱执行等长任务据此提前退出 */
  signal?: AbortSignal;
};

export type ToolDef<I = unknown, O = unknown> = {
  name: string;
  /** 给模型看的说明：什么时候该调、不要用它做什么 */
  description: string;
  /** 入参 schema（Zod），用于 MCP tools/list 的 inputSchema 与调用校验 */
  input: z.ZodType<I>;
  /** 是否需要写库 / 执行 SQL（审计与前端提示用） */
  mutates?: boolean;
  handler: (input: I, ctx: ToolContext, opts?: ToolExecutionOptions) => Promise<O>;
};

/** 工具结果 → 审计条目摘要 */
function summarize(result: ToolResult<unknown>): string {
  if (!result.ok) return `失败：${result.error.message.slice(0, 160)}`;
  const d = result.data as Record<string, unknown> | null;
  if (!d || typeof d !== "object") return "ok";
  const bits: string[] = [];
  if (Array.isArray((d as { datasources?: unknown[] }).datasources)) bits.push(`${(d.datasources as unknown[]).length} 个数据源`);
  if (Array.isArray((d as { tables?: unknown[] }).tables)) bits.push(`${(d.tables as unknown[]).length} 张表`);
  if (Array.isArray((d as { metrics?: unknown[] }).metrics)) bits.push(`${(d.metrics as unknown[]).length} 个指标`);
  if (Array.isArray((d as { edges?: unknown[] }).edges)) bits.push(`${(d.edges as unknown[]).length} 条关联`);
  if (typeof (d as { status?: string }).status === "string") bits.push(`status=${(d as { status: string }).status}`);
  if (typeof (d as { totalRows?: number }).totalRows === "number") bits.push(`${(d as { totalRows: number }).totalRows} 行`);
  if (typeof (d as { feasible?: boolean }).feasible === "boolean") bits.push((d as { feasible: boolean }).feasible ? "路径可行" : "路径不可行");
  if (typeof (d as { rows?: unknown }).rows === "number") bits.push(`${(d as { rows: number }).rows} 行`);
  if (typeof (d as { file?: unknown }).file === "string") bits.push(`文件 ${(d as { file: string }).file}`);
  if (Array.isArray((d as { files?: unknown }).files)) bits.push(`${(d as { files: unknown[] }).files.length} 个文件`);
  if (typeof (d as { downloadUrl?: string }).downloadUrl === "string") {
    const r = d as { runId?: string; knownRows?: number; artifactId?: string; filename?: string };
    if (typeof r.knownRows === "number") bits.push(`导出 ${r.runId ?? ""} 已知 ${r.knownRows} 行`);
    else if (typeof r.artifactId === "string") bits.push(`产物 ${r.filename ?? r.artifactId}`);
    else bits.push("可下载文件");
  }
  return bits.join("，") || "ok";
}

/**
 * 校验并执行一次工具调用。
 *
 * 不在这里做权限判断：每个工具的 handler 拿到 ctx 后自行用 `ctx.accessPlan()` 过滤。
 * 这样「权限过滤」永远贴着数据查询写，不会被注册器这层抽象疏漏。
 */
export async function runTool<I, O>(
  def: ToolDef<I, O>,
  rawInput: unknown,
  ctx: ToolContext,
  opts: ToolExecutionOptions = {},
): Promise<{ result: ToolResult<O>; durationMs: number; executedSql?: string }> {
  const startedAt = Date.now();
  const auditInput = sanitizeInput(rawInput);

  try {
    const input = def.input.parse(rawInput) as I;
    const data = await def.handler(input, ctx, opts);
    const durationMs = Date.now() - startedAt;
    const executedSql = (data as { executedSql?: string } | null)?.executedSql;
    const result: ToolResult<O> = { ok: true, data };
    ctx.audit({
      tool: def.name,
      input: auditInput,
      status: "ok",
      summary: summarize(result),
      durationMs,
      executedSql,
      datasourceId: (input as { datasourceId?: string } | null)?.datasourceId ?? null,
    });
    return { result, durationMs, executedSql };
  } catch (e) {
    const durationMs = Date.now() - startedAt;
    const err = normalizeError(e);
    ctx.audit({
      tool: def.name,
      input: auditInput,
      status: err.code === "guard_blocked" || err.code === "forbidden" ? "blocked" : "error",
      summary: summarize({ ok: false, error: err }),
      durationMs,
      datasourceId: (rawInput as { datasourceId?: string } | null)?.datasourceId ?? null,
      error: err.message,
    });
    return { result: { ok: false, error: err }, durationMs };
  }
}

function normalizeError(e: unknown): { code: ToolErrorCode; message: string; suggestions?: string[] } {
  if (e instanceof ToolError) return { code: e.code, message: e.message, suggestions: e.suggestions };
  if (e instanceof ZodError) {
    const first = e.issues[0];
    const path = first?.path?.join(".") ?? "";
    return { code: "invalid_input", message: `${path} ${first?.message ?? "参数不合法"}`.trim() };
  }
  return { code: "internal", message: (e as Error)?.message ?? "内部错误" };
}

/** 审计入参：截断长字段，避免把整条 SQL 之外的大对象塞进日志 */
function sanitizeInput(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return { value: String(raw).slice(0, 200) };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.length > 500) out[k] = `${v.slice(0, 500)}…（共 ${v.length} 字）`;
    else if (v !== null && typeof v === "object") out[k] = JSON.stringify(v).slice(0, 500);
    else out[k] = v;
  }
  return out;
}

/* ------------------------------------------------------------------ 注册表 */

import { listDatasourcesTool } from "./list-datasources";
import { searchAssetsTool } from "./search-assets";
import { browseCatalogTool } from "./browse-catalog";
import { getTableDetailTool } from "./get-table-detail";
import { getTableRelationsTool } from "./get-table-relations";
import { executeSqlTool } from "./execute-sql";
import { listQueryRunsTool } from "./list-query-runs";
import { exportDataTool } from "./export-data";

/**
 * 全部工具（顺序只影响 tools/list 的展示顺序：先概览、再探查、最后执行）。
 *
 * 展示顺序**不代表调用顺序**：模型按问题自行决定编排，工具之间只有各自
 * description 里声明的「前置契约」，没有固定的全局流程。
 *
 * 类型上它们各自不同，注册表统一收成 `ToolDef<any, any>`；
 * 单测与 Agent SDK 都通过 `toolNames()` / `getToolDef()` 访问，不直接 import 具体文件。
 */
export const ALL_TOOLS: ToolDef<any, any>[] = [
  listDatasourcesTool,
  searchAssetsTool,
  browseCatalogTool,
  getTableDetailTool,
  getTableRelationsTool,
  executeSqlTool,
  exportDataTool,
  listQueryRunsTool,
];

const BY_NAME = new Map(ALL_TOOLS.map((t) => [t.name, t]));

export function toolNames(): string[] {
  return ALL_TOOLS.map((t) => t.name);
}

export function getToolDef(name: string): ToolDef<any, any> | undefined {
  return BY_NAME.get(name);
}

/** MCP tools/list 的描述（不含 handler） */
export function describeTools() {
  return ALL_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: zodToJsonSchema(t.input),
  }));
}

/**
 * Zod → JSON Schema。
 *
 * MCP 协议要求 inputSchema 是 JSON Schema。Zod 4 自带 `toJSONSchema`，
 * 这里只做一层薄封装，保证 `$schema` 等额外字段不出现在 MCP 描述里
 * （部分客户端对未知字段敏感）。
 */
export function zodToJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  const fn = (schema as unknown as { toJSONSchema?: () => Record<string, unknown> }).toJSONSchema;
  if (typeof fn === "function") {
    const json = fn.call(schema);
    delete (json as Record<string, unknown>).$schema;
    return json;
  }
  // 兜底：按 Zod 未导出 toJSONSchema 的先验，退化成宽松对象
  return { type: "object", additionalProperties: true };
}
