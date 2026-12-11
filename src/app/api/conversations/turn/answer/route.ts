/**
 * 回答 Agent 的提问，并**继续跑同一轮**（SSE）
 *
 *   POST /api/conversations/turn/answer
 *   { conversationId, turnId, questionId, answer }
 *
 * 为什么不是一个普通 JSON 接口：
 *   用户答完之后模型会接着往下查（可能好几十秒），这些进度必须继续推给同一个界面。
 *   所以这里把答复交给等待中的 `ask_user`，然后立刻返回一轮「继续执行」的 SSE 流
 *   （不带 `turn_start`：对用户来说这仍是同一轮的中间过程，不是新的一轮）。
 *
 * 错误语义：
 *   - 404 会话 / 轮次不存在
 *   - 409 该问题已失效（超时、已被别的标签页答掉、或者这一轮已经结束）
 *   - 410 问题还在等，但这一轮的进程已经不在了（服务重启）—— 前端应提示操作者
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { fail } from "@/server/http";
import { z } from "zod";
import { getPendingQuestion, submitAnswer } from "@/server/agent/ask-user";
import { getRunningTurn } from "@/server/agent/turn-registry";
import { getLiveSession } from "@/server/agent/turn-session";
import { getConversation, getTurn, normalizeMode } from "@/server/agent/turns";
import { resumeTurnStream } from "@/server/agent/turn-runner";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const input = z.object({
  conversationId: z.string().min(1, "缺少 conversationId"),
  turnId: z.string().min(1, "缺少 turnId"),
  questionId: z.string().min(1, "缺少 questionId"),
  answer: z.string().trim().min(1, "请输入回答").max(2000, "回答太长"),
});

export async function POST(req: NextRequest) {
  // 与 turn 路由同一口径：保留 HttpError 自己的状态码（403 ≠ 401）
  const user = await requirePermission("ask:use").catch((e) => e as Error);
  if (user instanceof Error) {
    return Response.json({ error: user.message }, { status: (user as { status?: number }).status ?? 401 });
  }

  const parsed = input.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? "参数不合法");
  const { conversationId, turnId, questionId, answer } = parsed.data;

  const conv = await getConversation(conversationId, user.id);
  if (!conv) return fail(404, "会话不存在");
  const turn = await getTurn(turnId, user.id);
  if (!turn || turn.conversationId !== conversationId) return fail(404, "轮次不存在");

  const running = getRunningTurn(conversationId);
  if (!running || running.turnId !== turnId) {
    /**
     * 本进程里找不到这一轮 —— 只会在服务重启后出现：内存里的等待随进程消失，
     * 用户看到的问题卡片是旧页面留下的。**先判断再交答复**：
     * 交出去若没人接，这次答复就白答了，调用方还会以为成功。
     */
    /**
     * 打一条诊断日志：这里失败时用户只看到一句「已中断」，而真正的原因可能是
     * 「进程里没有这一轮」「turnId 不匹配」或「模块状态被热更新重置」，不复盘很难分辨。
     */
    console.warn(
      `[turn/answer] 410 无进行中的轮次 conversation=${conversationId} turn=${turnId} ` +
        `running=${running ? running.turnId : "none"} live=${Boolean(getLiveSession(turnId))} ` +
        `pending=${getPendingQuestion(conversationId)?.id ?? "none"}`,
    );
    return fail(410, "这一轮的执行已经中断（服务可能重启过），请重新提问");
  }

  /**
   * 顺序要紧：**先交答复，再决定要不要接管执行**。
   *
   * `submitAnswer` 让等待中的 `ask_user` 立刻返回，模型随即在**同一个 session** 里
   * 继续往下跑。这一轮的事件由 `turn-bus` 广播：谁在跟流谁就能收到，
   * 所以本接口**不需要**、也**不应该**再执行一遍这一轮。
   */
  const accepted = submitAnswer(conversationId, questionId, answer, turnId);
  if (!accepted) {
    // 已经不在等这个答案：可能超时了、被另一个标签页答掉了，或者这一轮已经结束
    console.warn(
      `[turn/answer] 409 答复未被接受 conversation=${conversationId} turn=${turnId} question=${questionId} ` +
        `running=${running.turnId} pending=${getPendingQuestion(conversationId)?.id ?? "none"}`,
    );
    return fail(409, "这个问题已经失效（可能已超时、已回答，或本轮已结束）");
  }

  /**
   * 进程内还有活的 session ⇒ 答复已被吸收，原 `prompt()` 继续跑。
   *
   * 这里**绝对不能**再跑 `runTask`：那会建出第二个 session 与本轮抢上下文，
   * 正是修复前「模型重复提问 + 成果互相覆盖 + 轮次卡在 running」的根因。
   * 前端继续读它已经挂着的流即可（`GET /turn?stream=1` 或最初提问那条流）。
   */
  if (getLiveSession(turnId)) {
    return Response.json({ accepted: true, resuming: true });
  }

  /**
   * 进程重启过：内存里的 session 与等待都已消失，这一轮无法从当前上下文继续。
   *
   * 用落库的消息重建 session 续跑（慢路径）。注意**不再返回执行流**：
   * 执行由这个请求内部驱动，事件进总线，前端通过 `?stream=1` 跟。
   */
  const stream = await resumeTurnStream({
    userId: user.id,
    turnId,
    conversationId,
    user,
    signal: req.signal,
    // 续跑沿用会话的模式：治理轮次不能因为「续跑」突然拿到问数工具
    mode: normalizeMode(conv.mode),
    hasLiveSession: false,
  });

  if (!stream) return fail(410, "这一轮的执行已经中断（服务可能重启过），请重新提问");
  return stream;
}