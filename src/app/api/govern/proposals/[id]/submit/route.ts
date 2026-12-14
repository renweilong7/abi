/**
 * POST /api/govern/proposals/[id]/submit
 *
 * 把草稿冻结成待审批提案。
 *
 * 正常流程里 `govern_submit` 工具会调用同一个服务函数；这个端点是给
 * 「模型暂存后忘了提交 / 本轮结束」时用户手动提交用的，走 REST 不依赖当前进程。
 */
import { NextRequest } from "next/server";
import { requireUser } from "@/server/auth";
import { fail, handle, json } from "@/server/http";
import { getProposalView, submitDraft } from "@/server/govern/proposals";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { id } = await ctx.params;
    const body = await json<{ title?: string; summary?: string }>(req);
    const title = (body.title ?? "").trim();
    const summary = (body.summary ?? "").trim();
    if (!title) return fail(400, "请填写提案标题");
    if (!summary) return fail(400, "请填写变更理由");

    const result = await submitDraft(id, user, { title, summary });
    if ("empty" in result) {
      return Response.json({ ok: true, empty: true, preview: result.preview });
    }
    const view = await getProposalView(id, user);
    return Response.json({ ok: true, proposal: view });
  });
}
