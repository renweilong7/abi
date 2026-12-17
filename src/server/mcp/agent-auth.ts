/**
 * 内部 Agent 鉴权：把沙箱里 Pi worker 带的会话级 token 还原成
 * 「用户 + 当前进行中的轮次」。
 *
 * 与公开 MCP 的 PAT 鉴权不是一回事：
 *   - token 只按会话签发，短时有效（见 agent-token.ts）；
 *   - 真正的工具执行必须**当前会话有一个进行中的轮次**，防止沙箱里的 shell 在轮次
 *     之外拿着旧 token 继续调平台；
 *   - 但 MCP 的 initialize / tools/list / ping 在 worker 空闲时也可能发生，
 *     这些协议请求只需要身份，不需要轮次；否则常驻 worker 的空闲重连会被拒绝。
 *   - 不接受 PAT / 浏览器会话 token。
 */
import { loadUserById, type SessionUser } from "@/server/auth";
import { verifyAgentToken, type AgentTokenClaims } from "@/server/agent/agent-token";
import { getRunningTurn, type RunningTurn } from "@/server/agent/turn-registry";

export type AgentAuthError = { ok: false; status: number; message: string };

export type AgentIdentity = {
  ok: true;
  user: SessionUser;
  claims: AgentTokenClaims;
};

export type AgentAuthResult =
  | (AgentIdentity & { running: RunningTurn })
  | AgentAuthError;

export async function authenticateAgentIdentity(request: Request): Promise<AgentIdentity | AgentAuthError> {
  const header = request.headers.get("authorization") ?? request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return { ok: false, status: 401, message: "缺少 Bearer token（内部 Agent 会话令牌）" };
  }
  const claims = verifyAgentToken(match[1].trim());
  if (!claims) {
    return { ok: false, status: 401, message: "内部 Agent 令牌无效或已过期" };
  }
  const user = await loadUserById(claims.sub);
  if (!user) {
    return { ok: false, status: 401, message: "令牌所属账号不存在或已停用" };
  }
  return { ok: true, user, claims };
}

/** 需要执行工具/模型调用时使用：身份必须对应一个当前进行中的轮次。 */
export async function authenticateAgent(request: Request): Promise<AgentAuthResult> {
  const identity = await authenticateAgentIdentity(request);
  if (!identity.ok) return identity;
  const { user, claims } = identity;
  const running = getRunningTurn(claims.conv);
  if (!running) {
    return {
      ok: false,
      status: 409,
      message: "当前会话没有进行中的轮次；请重新提问后再调用平台工具",
    };
  }
  if (running.user.id !== user.id) {
    return { ok: false, status: 403, message: "令牌与当前轮次不属于同一用户" };
  }
  const runningMode = running.input.mode ?? "ask";
  if (runningMode !== claims.mode) {
    return { ok: false, status: 403, message: "令牌模式与当前轮次不一致" };
  }
  return { ok: true, user, claims, running };
}
