/**
 * MCP 鉴权：Bearer token → SessionUser
 *
 * 支持两种凭证：
 *   1. **个人访问令牌**（`abi_pat_…`）—— 推荐。可列举、可吊销、可设有效期，供外部 Agent 长期使用
 *   2. 会话 token（登录 Cookie 的值）—— 兼容既有用法，方便临时调试
 *
 * 安全约定：
 *   - 不接受 query string 传 token（会进访问日志、浏览器历史）
 *   - 用户被停用（status != active）时 token 立即失效（每次请求都查库）
 *   - 鉴权失败只返回 401 + `WWW-Authenticate: Bearer`；但**吊销 / 过期要明确区分**，
 *     否则用户不知道自己该续期还是该重新生成
 *   - 审计里带上「是哪个 PAT 在调用」（名称 + 末 4 位），能定位到具体凭证
 */
import type { SessionUser } from "@/server/auth";
import { loadUserByToken } from "@/server/auth";
import { isPersonalToken, verifyPersonalToken, type PatRecord } from "@/server/personal-tokens";

export type AuthOutcome =
  | {
      ok: true;
      user: SessionUser;
      token: string;
      /** 凭证类型：PAT 还是会话 */
      kind: "pat" | "session";
      /** PAT 的元信息（会话凭证为 null），用于审计 */
      pat: PatRecord | null;
    }
  | { ok: false; message: string; /** 供客户端判断该续期还是重新生成 */ reason?: "missing" | "invalid" | "expired" | "revoked" | "user_inactive" };

export async function authenticate(request: Request): Promise<AuthOutcome> {
  const header = request.headers.get("authorization") ?? request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return {
      ok: false,
      reason: "missing",
      message: "缺少 Bearer token：请在请求头带 Authorization: Bearer <token>",
    };
  }
  const token = match[1].trim();

  // ---- 个人访问令牌
  if (isPersonalToken(token)) {
    const result = await verifyPersonalToken(token);
    if (!result.ok) {
      const messages: Record<typeof result.reason, string> = {
        invalid: "个人访问令牌无效",
        expired: "个人访问令牌已过期，请在 ABI「访问令牌」页面重新生成",
        revoked: "个人访问令牌已被吊销",
        user_inactive: "令牌所属账号已被禁用",
      };
      return { ok: false, reason: result.reason, message: messages[result.reason] };
    }
    return { ok: true, user: result.user, token, kind: "pat", pat: result.token };
  }

  // ---- 会话 token（兼容旧用法）
  const user = await loadUserByToken(token);
  if (!user) return { ok: false, reason: "invalid", message: "token 无效或已过期" };
  return { ok: true, user, token, kind: "session", pat: null };
}

/** 401 响应：带 WWW-Authenticate，便于客户端识别需要重新授权 */
export function unauthorized(message: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": 'Bearer realm="abi-mcp"',
      ...extraHeaders,
    },
  });
}
