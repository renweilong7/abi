import { NextRequest } from "next/server";
import { requireUser } from "@/server/auth";
import { handle } from "@/server/http";
import { chartDataRequestSchema } from "@/server/dashboard/spec";
import { executeChartForUser } from "@/server/dashboard/service";
import { ApiError } from "@/server/http";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ chartId: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { chartId } = await ctx.params;
    const parsed = chartDataRequestSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      throw new ApiError(400, parsed.error.issues[0]?.message ?? "参数不合法");
    }
    const data = await executeChartForUser({
      user,
      chartId,
      filters: parsed.data.filters,
      timeZone: parsed.data.timeZone ?? null,
      bucket: parsed.data.bucket,
      refresh: parsed.data.refresh,
    });
    return Response.json(data);
  });
}
