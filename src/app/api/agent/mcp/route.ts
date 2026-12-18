/**
 * 内部 Agent MCP profile（只给沙箱里的 Pi worker 用）
 *
 * 与公开 `/api/mcp` 的区别：
 *   - 只接受会话级 agent token（不接受 PAT / 登录会话 token）；
 *   - token 必须对应一个**当前进行中的轮次**；
 *   - 工具池按轮次模式（ask / govern / chart）动态生成，包含只给内置侧的数据/产物桥。
 *
 * 这是 ABI 平台工具与沙箱内 Pi Agent 之间的边界；公开的 `/api/mcp` 保持不变。
 */
import { authenticateAgentIdentity } from "@/server/mcp/agent-auth";
import { buildAgentToolProfile } from "@/server/mcp/agent-tools";
import { handleRpc } from "@/server/mcp/server";
import { getRunningTurn } from "@/server/agent/turn-registry";
import type { ProposalToolApi } from "@/server/govern/proposal-api";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

function rpcError(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function isToolCallPayload(payload: unknown): boolean {
  const items = Array.isArray(payload) ? payload : [payload];
  return items.some((item) => {
    if (!item || typeof item !== "object") return false;
    return (item as { method?: unknown }).method === "tools/call";
  });
}

export async function POST(req: Request) {
  const identity = await authenticateAgentIdentity(req);
  if (!identity.ok) return rpcError(identity.status, identity.message);

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "请求体不是合法 JSON" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const { user, claims } = identity;
  const running = getRunningTurn(claims.conv);
  if (running) {
    if (running.user.id !== user.id) {
      return rpcError(403, "令牌与当前轮次不属于同一用户");
    }
    if ((running.input.mode ?? "ask") !== claims.mode) {
      return rpcError(403, "令牌模式与当前轮次不一致");
    }
    // 新 runner 会提前设置；没有时按当前轮次懒创建，保证 execute_sql 的 evidence 能收集
    running.executedDatasources ??= new Set();
  }
  // 工具执行必须有进行中的轮次；MCP initialize / tools/list / ping 在 worker 空闲时
  // 也可能发生，不能因为这些协议请求把常驻 worker 的 MCP 连接判死。
  if (isToolCallPayload(payload) && !running) {
    return rpcError(409, "当前会话没有进行中的轮次；请重新提问后再调用平台工具");
  }

  const getProposalApi = (): ProposalToolApi | undefined => {
    const active = getRunningTurn(claims.conv);
    if (!active || !active.emitEvent || !active.proposalSession) return undefined;
    if (active.user.id !== user.id || (active.input.mode ?? "ask") !== claims.mode) return undefined;
    return {
      session: active.proposalSession,
      emitProposal: (proposalId) =>
        active.emitEvent?.({ type: "proposal", proposalId, turnId: active.turnId }),
    };
  };

  const profile = buildAgentToolProfile({
    user,
    mode: claims.mode,
    getProposalApi,
  });

  const clientInfo =
    (payload as { params?: { clientInfo?: { name?: string; version?: string } } } | null)?.params?.clientInfo ?? null;

  const response = await handleRpc(payload, {
    user,
    clientInfo,
    credential: { kind: "agent" },
    origin: "agent",
    conversationId: claims.conv,
    turnId: running?.turnId ?? null,
    toolset: profile.tools,
    onToolAudit: (entry) => {
      if (
        running &&
        entry.tool === "execute_sql" &&
        entry.status === "ok" &&
        entry.datasourceId &&
        entry.datasourceId !== "workspace"
      ) {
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
  const identity = await authenticateAgentIdentity(req);
  if (!identity.ok) return rpcError(identity.status, identity.message);
  return new Response("ABI 内部 Agent MCP 只支持 POST（Streamable HTTP）", {
    status: 405,
    headers: { Allow: "POST", "Content-Type": "text/plain; charset=utf-8" },
  });
}
