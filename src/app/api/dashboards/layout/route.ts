import { NextRequest } from "next/server";
import { requireUser } from "@/server/auth";
import { ApiError, handle } from "@/server/http";
import { layoutSaveSchema } from "@/server/dashboard/spec";
import { saveLayout } from "@/server/dashboard/service";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    const parsed = layoutSaveSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError(400, parsed.error.issues[0]?.message ?? "参数不合法");
    return Response.json(await saveLayout(user, parsed.data));
  });
}
