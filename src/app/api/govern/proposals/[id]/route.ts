/**
 * 单个治理提案的读取
 *
 *   GET /api/govern/proposals/[id]    提案（含明细与冲突，卡片回放用）
 *
 * 审批动作在子路由里：
 *   POST /api/govern/proposals/[id]/apply
 *   POST /api/govern/proposals/[id]/reject
 *   POST /api/govern/proposals/[id]/revert
 *
 * 设计文档 §7.1。权限与归属统一由服务层校验（本人或管理员，且当前仍有 `catalog:write`）。
 */
import { NextRequest } from "next/server";
import { requireUser } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { discardDraft, getProposalView } from "@/server/govern/proposals";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { id } = await ctx.params;
    const view = await getProposalView(id, user);
    if (!view) return fail(404, "提案不存在或无权查看");
    return Response.json(view);
  });
}

/** 丢弃草稿（只有 draft 可删；已提交的提案只能取消 / 撤销） */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { id } = await ctx.params;
    await discardDraft(id, user);
    return Response.json({ ok: true });
  });
}
