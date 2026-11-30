/**
 * MCP 端点（Streamable HTTP）
 *
 *   POST /api/mcp
 *   Authorization: Bearer <token>
 *   Content-Type: application/json
 *
 * GET 用于能力探测（MCP 规范里 GET 是打开 SSE 流；ABI 不提供服务端主动推送，
 * 按规范应回 405 并在 Allow 里声明只支持 POST）。
 */
import { authenticate, unauthorized } from "@/server/mcp/auth";
import { handleRpc } from "@/server/mcp/server";

// 工具里有大查询，给足执行时间
export const maxDuration = 300;
// MCP 会话是有状态的（结果缓存），不能走静态优化
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth.ok) return unauthorized(auth.message);

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return jsonRpc(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "请求体不是合法 JSON" } });
  }

  // 客户端在 initialize 时上报 clientInfo，用于审计「谁在用 MCP」
  const clientInfo = (payload as { params?: { clientInfo?: { name?: string; version?: string } } } | null)?.params?.clientInfo ?? null;

  const response = await handleRpc(payload, {
    user: auth.user,
    clientInfo,
    credential:
      auth.kind === "pat" && auth.pat
        ? { kind: "pat", patName: auth.pat.name, patLast4: auth.pat.last4 }
        : { kind: "session" },
  });

  // 通知（notification）：按 MCP 规范回 202 且不返回 JSON-RPC 体
  if (response === null) {
    return new Response(null, { status: 202 });
  }
  return jsonRpc(200, response);
}

/** MCP 客户端偶尔会用 GET 探测 SSE 端点 */
export async function GET(req: Request) {
  const auth = await authenticate(req);
  if (!auth.ok) return unauthorized(auth.message);
  return new Response("ABI MCP 只支持 POST（Streamable HTTP，无服务端推送）", {
    status: 405,
    headers: { Allow: "POST", "Content-Type": "text/plain; charset=utf-8" },
  });
}

function jsonRpc(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
