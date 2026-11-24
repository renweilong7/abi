import { db } from "@/server/db";
import { metrics } from "@/server/db/schema";
import { requireUser } from "@/server/auth";
import { handle } from "@/server/http";

/** 轻量指标清单，供编辑表单与“示例问题”使用 */
export async function GET() {
  return handle(async () => {
    await requireUser();
    const rows = await db.select().from(metrics);
    return Response.json(rows.map((m) => ({ id: m.id, code: m.code, name: m.name, status: m.status })));
  });
}
