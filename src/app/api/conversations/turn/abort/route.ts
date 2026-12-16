/**
 * 主动中止一轮执行（SSE）
 *
 *   POST /api/conversations/turn/abort
 *   { conversationId, turnId }
 *
 * ## 为什么需要这个接口
 *
 * 早期实现把 HTTP 请求的 `req.signal` 直接当成了「本轮是否要中止」的信号 ——
 * 但这两件事的语义完全不同：
 *
 *   - 用户点了「停止」            → 应该中止本轮
 *   - 刷新页面 / 切标签页 / 断网   → **不应该**中止，这一轮还要继续跑
 *     （`turn-registry` 承诺「刷新回来能接上」，把连接断开当成中止就自相矛盾了）
 *
 * 所以「中止」必须是一个**显式动作**，由前端在用户点停止时调用这里；
 * 而 `req.signal` 只用来停止向那个已经断开的连接写 SSE。
 *
 * 中止之后：
 *   - `ask_user` 里挂着的等待会被 settle 成 `aborted`（模型拿到明确原因，不会凭空继续）
 *   - 会话的 SSE 流以 `failed/aborted` 收尾并落库，轮次不会卡在 running
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail } from "@/server/http";
import { z } from "zod";
import { getConversation, getTurn } from "@/server/agent/turns";
import { abortRunningTurn } from "@/server/agent/turn-registry";

export const dynamic = "force-dynamic";

const input = z.object({
  conversationId: z.string().min(1, "缺少 conversationId"),
  turnId: z.string().min(1, "缺少 turnId"),
});

export async function POST(req: NextRequest) {
  const user = await requirePermission("ask:use").catch((e) => e as Error);
  if (user instanceof Error) {
    return Response.json({ error: user.message }, { status: (user as { status?: number }).status ?? 401 });
  }

  const parsed = input.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? "参数不合法");
  const { conversationId, turnId } = parsed.data;

  const conv = await getConversation(conversationId, user.id);
  if (!conv) return fail(404, "会话不存在");
  const turn = await getTurn(turnId, user.id);
  if (!turn || turn.conversationId !== conversationId) return fail(404, "轮次不存在");

  /**
   * 幂等：这一轮已经结束 / 进程重启过 → 返回 200 而不是报错。
   *
   * 「停止」按钮是用户着急时会连点的动作，第二次点不该弹一个红色错误。
   */
  const aborted = abortRunningTurn(conversationId, turnId);
  return Response.json({ aborted });
}
