import { requireUser } from "@/server/auth";
import { handle } from "@/server/http";
import { getDashboardPayload } from "@/server/dashboard/service";

export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    return Response.json(await getDashboardPayload(user));
  });
}
