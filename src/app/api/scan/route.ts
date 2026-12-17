import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { scanDatasource } from "@/server/govern/scan";
import { logAudit } from "@/server/audit";
import { migrate } from "@/server/db/migrate";

// 元数据扫描可能需要遍历多张表并做采样，放宽超时
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("scan:run");
    const body = await json<{ datasourceId?: string; profile?: boolean }>(req);
    if (!body.datasourceId) return fail(400, "缺少 datasourceId");
    await migrate();
    const summary = await scanDatasource(body.datasourceId, { profile: Boolean(body.profile) });
    await logAudit({
      userId: user.id,
      actorName: user.name,
      action: "scan.run",
      targetType: "datasource",
      targetId: body.datasourceId,
      detail: `发现 ${summary.tablesFound} 表，新增 ${summary.tablesAdded}，画像 ${summary.profiledTables}${summary.chartsInvalidated ? `，看板失效 ${summary.chartsInvalidated} 张` : ""}`,
    });
    return Response.json(summary);
  });
}
