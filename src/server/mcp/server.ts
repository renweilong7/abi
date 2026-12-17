/**
 * MCP JSON-RPC 服务器
 *
 * 实现 MCP 的 tools 能力（设计文档 §5）：
 *   - initialize      握手，声明协议版本与 capabilities.tools
 *   - notifications/initialized  客户端确认（无响应）
 *   - tools/list      列出全部已注册工具及其 JSON Schema（见 registry.ts 的 ALL_TOOLS）
 *   - tools/call      调用工具，结果包成 `content: [{type:"text"}]`
 *   - ping           保活
 *
 * 传输层只支持 Streamable HTTP 的 POST（无 SSE 流式），这在实现 MCP 的
 * 各类客户端里都可用；stdio 集成走 `scripts/mcp-stdio.ts`，两者共用本模块的 `handleRpc`。
 */
import { ALL_TOOLS, describeTools, getToolDef, runTool, zodToJsonSchema, type ToolDef } from "@/server/tools/registry";
import { buildToolContext } from "@/server/tools/context-builder";
import type { SessionUser } from "@/server/auth";
import type { ToolAuditEntry } from "@/server/tools/context";

/** 支持的协议版本（客户端请求哪个就回哪个；都不匹配时回我们最新的） */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

/* JSON-RPC 标准错误码 */
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export type McpSessionMeta = {
  user: SessionUser;
  clientInfo?: { name?: string; version?: string } | null;
  /**
   * 调用方凭证信息（写进审计）。
   * 外部 Agent 往往共用一个 PAT，出问题时必须能定位到「是哪个令牌在用」。
   */
  credential?: { kind: "pat" | "session" | "agent"; patName?: string; patLast4?: string } | null;
  /** 内部 Agent MCP profile：工具池、来源与轮次上下文由调用方注入 */
  origin?: "mcp" | "agent";
  conversationId?: string | null;
  turnId?: string | null;
  toolset?: ToolDef<any, any>[];
  instructions?: string;
  onToolAudit?: (entry: ToolAuditEntry) => void;
};

/**
 * 处理一条 JSON-RPC 请求（或批量请求）。
 *
 * 返回 `null` 表示这是一条通知（notification），HTTP 层应回 202 空响应。
 */
export async function handleRpc(payload: unknown, meta: McpSessionMeta): Promise<unknown | null> {
  // 批量请求（JSON-RPC 2.0 数组形式）：逐条处理，丢掉通知
  if (Array.isArray(payload)) {
    const out: unknown[] = [];
    for (const item of payload) {
      const r = await handleOne(item, meta);
      if (r !== null) out.push(r);
    }
    return out.length > 0 ? out : null;
  }
  return handleOne(payload, meta);
}

async function handleOne(payload: unknown, meta: McpSessionMeta): Promise<JsonRpcResponse | null> {
  const req = toRequest(payload);
  if (!req) {
    return error(null, INVALID_REQUEST, "请求不符合 JSON-RPC 2.0");
  }

  const isNotification = req.id === undefined;
  const id: JsonRpcId = req.id ?? null;

  try {
    switch (req.method) {
      case "initialize":
        return isNotification ? null : { jsonrpc: "2.0", id, result: initializeResult(req.params, meta.instructions) };

      case "notifications/initialized":
      case "notifications/cancelled":
      case "notifications/progress":
        return null;

      case "ping":
        return isNotification ? null : { jsonrpc: "2.0", id, result: {} };

      case "tools/list":
        return isNotification ? null : { jsonrpc: "2.0", id, result: { tools: describeToolset(meta.toolset) } };

      case "tools/call": {
        if (isNotification) return null;
        return await callTool(req, meta, id);
      }

      default:
        return isNotification ? null : error(id, METHOD_NOT_FOUND, `不支持的 method：${req.method}`);
    }
  } catch (e) {
    console.error("[mcp] 处理请求失败", req.method, e);
    return isNotification ? null : error(id, INTERNAL_ERROR, (e as Error).message ?? "内部错误");
  }
}

/** 校验 JSON-RPC 结构；不合格返回 null */
function toRequest(payload: unknown): JsonRpcRequest | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (p.jsonrpc !== "2.0" || typeof p.method !== "string") return null;
  if (p.id !== undefined && typeof p.id !== "string" && typeof p.id !== "number" && p.id !== null) return null;
  const params = p.params;
  if (params !== undefined && (typeof params !== "object" || params === null || Array.isArray(params))) return null;
  return {
    jsonrpc: "2.0",
    id: p.id as JsonRpcId | undefined,
    method: p.method,
    params: (params as Record<string, unknown> | undefined) ?? {},
  };
}

/** initialize 的返回体。导出给测试断言 instructions 的口径（不规定调用顺序）。 */
export function initializeResult(params: Record<string, unknown> | undefined, instructions?: string) {
  const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
  const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
  return {
    protocolVersion,
    capabilities: {
      // tools 支持列表变化通知；ABI 的工具集是编译期固定的，所以 listChanged=false
      tools: { listChanged: false },
    },
    serverInfo: { name: "abi-mcp", title: "ABI 数据治理问数", version: "1.0.0" },
    /**
     * instructions 只写「事实」与「绝对边界」，**不规定调用顺序**。
     *
     * 工具间的先后关系由其 description 各自声明前置契约（拿不准取值要探测、多表 JOIN 要先验证路径、
     * 写 SQL 前要看字段与默认筛选），但「这次该怎么编排」交给模型自行规划：
     * 用户问题已经足够具体时，模型可以直接跳到 execute_sql，不必为守顺序多跑几轮。
     * 走错时由运行时的 verdict / suggestions 纠正，比开头写死的固定流程更准确。
     */
    instructions:
      instructions ??
      ("ABI 是带数据治理的智能问数平台。所有查询都会自动套用当前账号的数据权限（行级过滤 / 列级脱敏 / 表级默认筛选），" +
        "不要试图绕过；SQL 只有 execute_sql 能执行。" +
        "各工具的 description 写明了自身的适用场景与前置条件，请据此自行规划调用顺序；" +
        "工具报错中的 verdict 与 suggestions 是修正依据。"),
  };
}

async function callTool(req: JsonRpcRequest, meta: McpSessionMeta, id: JsonRpcId): Promise<JsonRpcResponse> {
  const name = req.params?.name;
  if (typeof name !== "string" || !name) {
    return error(id, INVALID_PARAMS, "tools/call 缺少 name");
  }
  const tools = meta.toolset ?? ALL_TOOLS;
  const def = tools.find((t) => t.name === name);
  if (!def) {
    return error(id, INVALID_PARAMS, `未知工具：${name}。可用工具：${tools.map((t) => t.name).join(", ")}`);
  }
  const args = req.params?.arguments;
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
    return error(id, INVALID_PARAMS, "tools/call 的 arguments 必须是对象");
  }

  const ctx = await buildToolContext(meta.user, {
    origin: meta.origin ?? "mcp",
    conversationId: meta.conversationId ?? null,
    turnId: meta.turnId ?? null,
    clientInfo: meta.clientInfo ?? null,
    credential: meta.credential ?? null,
    onToolAudit: meta.onToolAudit,
  });

  const { result, durationMs } = await runTool(def, args ?? {}, ctx);
  /**
   * 工具级错误（校验失败 / 无权限 / 闸门拦截）按 MCP 约定**不报 JSON-RPC error**，
   * 而是 `isError: true` 的 tool result：这样 Agent 能看到错误文本并自行修正，
   * 而不是整条调用链被判为协议层失败。
   */
  if (!result.ok) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { error: { code: result.error.code, message: result.error.message, suggestions: result.error.suggestions ?? [] }, durationMs },
              null,
              2,
            ),
          },
        ],
        structuredContent: { error: result.error },
        isError: true,
      },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    result: {
      // 文本形态给所有客户端兜底（大量客户端只认 text）
      content: [{ type: "text", text: JSON.stringify(result.data) }],
      // 结构化结果给支持 structuredContent 的客户端（省一次 JSON.parse）
      structuredContent: result.data as Record<string, unknown>,
      isError: false,
      _meta: { durationMs },
    },
  };
}

function error(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** tools/list 的返回体：公开 MCP 用 ALL_TOOLS，内部 Agent profile 用传入的工具池 */
function describeToolset(tools?: ToolDef<any, any>[]) {
  if (!tools) return describeTools();
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: zodToJsonSchema(t.input),
  }));
}

/** 导出给测试：单个工具的 JSON Schema */
export function toolSchema(name: string): Record<string, unknown> | null {
  const def = getToolDef(name);
  return def ? zodToJsonSchema(def.input) : null;
}
