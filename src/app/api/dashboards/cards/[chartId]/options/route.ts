import { NextRequest } from "next/server";
import { requireUser } from "@/server/auth";
import { ApiError, handle } from "@/server/http";
import { getChartFilterOptionsForUser } from "@/server/dashboard/service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ chartId: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { chartId } = await ctx.params;
    const key = new URL(req.url).searchParams.get("key");
    if (!key) throw new ApiError(400, "缺少筛选器 key");
    return Response.json(await getChartFilterOptionsForUser({ user, chartId, key }));
  });
}
