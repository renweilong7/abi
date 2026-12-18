import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/server/auth";
import { ApiError, handle } from "@/server/http";
import { pinChart, unpinChart } from "@/server/dashboard/service";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ chartId: z.string().min(1) }).strict();

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message ?? "参数不合法");
    return Response.json(await pinChart(user.id, parsed.data.chartId));
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    const chartId = new URL(req.url).searchParams.get("chartId");
    if (!chartId) throw new ApiError(400, "缺少 chartId");
    return Response.json(await unpinChart(user.id, chartId));
  });
}
