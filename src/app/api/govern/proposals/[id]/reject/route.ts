import { NextRequest } from "next/server";
import { handle, json } from "@/server/http";
import { runProposalAction, type ProposalActionBody } from "@/server/govern/proposal-actions";

/**
 * POST /api/govern/proposals/[id]/reject —— 见 src/server/govern/proposal-actions.ts
 *
 * 权限与归属在服务层校验；这里只负责解析请求体并转交。
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const { id } = await ctx.params;
    const body = await json<ProposalActionBody>(req);
    return runProposalAction(id, "reject", body);
  });
}
