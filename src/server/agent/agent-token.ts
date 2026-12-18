/**
 * 内置 Agent 的会话级能力令牌
 *
 * 沙箱里的 Pi worker 需要调用 ABI 的内部 MCP / LLM 代理，但不能拿用户的个人访问令牌
 * （PAT）：PAT 是长期的、可在沙箱 shell 里被读到的，泄露后能一直调用平台。
 *
 * 这里签发一个**按会话绑定、短时有效**的 HMAC token：
 *   - sub  = 用户 id
 *   - conv = 会话 id（同一个会话的长驻 Pi worker 复用它）
 *   - mode = ask / govern / chart（token 只对当前模式有效）
 *   - exp  = 过期时间（默认跟随沙箱会话最长寿命）
 *
 * 真正是否允许一次工具/模型调用，还要由接收端检查「这个会话当前是否有一个进行中的轮次」
 * （见 mcp/agent-auth.ts）；没有进行中的轮次时旧 token 不能继续调平台。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { secret } from "@/server/crypto";

export const AGENT_TOKEN_PREFIX = "abi_agent_";
// 略长于沙箱容器最长寿命（2h），保证常驻 worker 在同一容器生命周期内 token 不会先过期
const DEFAULT_TTL_SECONDS = 3 * 60 * 60;

export type AgentMode = "ask" | "govern" | "chart";

export type AgentTokenClaims = {
  v: 1;
  /** 用户 id（与登录会话的 sub 同义） */
  sub: string;
  /** 会话 id：一个会话的 Pi worker 使用同一个 token */
  conv: string;
  mode: AgentMode;
  iat: number;
  exp: number;
  /** 仅用于日志/审计定位；不是数据库凭证 */
  jti: string;
};

function ttlSeconds(): number {
  const raw = process.env.ABI_AGENT_TOKEN_TTL_SECONDS;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_TTL_SECONDS;
}

function sign(data: string): string {
  return createHmac("sha256", secret()).update(`${AGENT_TOKEN_PREFIX}${data}`).digest("base64url");
}

export function createAgentToken(params: {
  userId: string;
  conversationId: string;
  mode: AgentMode;
  /** 测试用：可覆盖有效期（秒），负数用于验证过期 */
  ttlSeconds?: number;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const claims: AgentTokenClaims = {
    v: 1,
    sub: params.userId,
    conv: params.conversationId,
    mode: params.mode,
    iat: now,
    exp: now + (params.ttlSeconds ?? ttlSeconds()),
    jti: randomBytes(8).toString("hex"),
  };
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${AGENT_TOKEN_PREFIX}${body}.${sign(body)}`;
}

export function verifyAgentToken(token: string): AgentTokenClaims | null {
  if (!token.startsWith(AGENT_TOKEN_PREFIX)) return null;
  const rest = token.slice(AGENT_TOKEN_PREFIX.length);
  const at = rest.indexOf(".");
  if (at <= 0 || at === rest.length - 1) return null;
  const body = rest.slice(0, at);
  const sig = rest.slice(at + 1);
  if (sig.includes(".")) return null;

  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let claims: AgentTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as AgentTokenClaims;
  } catch {
    return null;
  }
  if (
    claims?.v !== 1 ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    typeof claims.conv !== "string" ||
    !claims.conv ||
    (claims.mode !== "ask" && claims.mode !== "govern" && claims.mode !== "chart") ||
    typeof claims.exp !== "number" ||
    claims.exp <= Math.floor(Date.now() / 1000)
  ) {
    return null;
  }
  return claims;
}
