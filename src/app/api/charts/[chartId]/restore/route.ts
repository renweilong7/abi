import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth";
import { ApiError, handle } from "@/server/http";
import { restoreChartVersionForUser } from "@/server/dashboard/service";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ version: z.number().int().min(1) }).strict();

export async function POST(req: NextRequest, ctx: { params: Promise<{ chartId: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { chartId } = await ctx.params;
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message ?? "参数不合法");
    return Response.json(await restoreChartVersionForUser({ user, chartId, version: parsed.data.version }));
  });
}
