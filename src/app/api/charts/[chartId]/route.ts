import { NextRequest } from "next/server";
import { requireUser } from "@/server/auth";
import { ApiError, handle } from "@/server/http";
import { chartEditInputSchema } from "@/server/dashboard/spec";
import { deleteChartForUser, editChartForUser } from "@/server/dashboard/service";

export const dynamic = "force-dynamic";

/** 手动编辑：标题/描述、图表编码、已有筛选器的配置。SQL 与口径引用仍由 Agent 维护 */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ chartId: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { chartId } = await ctx.params;
    const parsed = chartEditInputSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message ?? "参数不合法");
    }
    return Response.json(await editChartForUser({ user, chartId, input: parsed.data }));
  });
}

/** 删除图表（软删除；从看板移除固定，历史版本保留） */
export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ chartId: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { chartId } = await ctx.params;
    return Response.json(await deleteChartForUser({ user, chartId }));
  });
}
