/**
 * 内部 Agent MCP profile（只给沙箱里的 Pi worker 用）
 *
 * 与公开 `/api/mcp` 的区别：
 *   - 只接受会话级 agent token（不接受 PAT / 登录会话 token）；
 *   - token 必须对应一个**当前进行中的轮次**；
 *   - 工具池按轮次模式（ask / govern）动态生成，包含只给内置侧的数据/产物桥。
 *
 * 这是 ABI 平台工具与沙箱内 Pi Agent 之间的边界；公开的 `/api/mcp` 保持不变。
 */
import { authenticateAgent } from "@/server/mcp/agent-auth";
import { buildAgentToolProfile } from "@/server/mcp/agent-tools";
import { handleRpc } from "@/server/mcp/server";
import { getRunningTurn } from "@/server/agent/turn-registry";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

function rpcError(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function POST(req: Request) {
  const auth = await authenticateAgent(req);
  if (!auth.ok) return rpcError(auth.status, auth.message);

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "请求体不是合法 JSON" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { user, claims, running } = auth;
  // 新 runner 会提前设置；没有时按当前轮次懒创建，保证 execute_sql 的 evidence 能收集
  running.executedDatasources ??= new Set();
  const profile = buildAgentToolProfile({
    user,
    mode: claims.mode,
    proposalSession: running.proposalSession,
    emitProposal: running.emitEvent
      ? (proposalId) => running.emitEvent?.({ type: "proposal", proposalId, turnId: running.turnId })
      : undefined,
  });

  const clientInfo =
    (payload as { params?: { clientInfo?: { name?: string; version?: string } } } | null)?.params?.clientInfo ?? null;

  const response = await handleRpc(payload, {
    user,
    clientInfo,
    credential: { kind: "agent" },
    origin: "agent",
    conversationId: claims.conv,
    turnId: running.turnId,
    toolset: profile.tools,
    onToolAudit: (entry) => {
      if (entry.tool === "execute_sql" && entry.status === "ok" && entry.datasourceId && entry.datasourceId !== "workspace") {
        running.executedDatasources?.add(entry.datasourceId);
      }
    },
  });

  if (response === null) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(response), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function GET(req: Request) {
  const auth = await authenticateAgent(req);
  if (!auth.ok) return rpcError(auth.status, auth.message);
  return new Response("ABI 内部 Agent MCP 只支持 POST（Streamable HTTP）", {
    status: 405,
    headers: { Allow: "POST", "Content-Type": "text/plain; charset=utf-8" },
  });
}
