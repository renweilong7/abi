import { requireUser } from "@/server/auth";
import { handle } from "@/server/http";
import { listChartVersionsForUser } from "@/server/dashboard/service";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ chartId: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { chartId } = await ctx.params;
    return Response.json(await listChartVersionsForUser(user.id, chartId));
  });
}
