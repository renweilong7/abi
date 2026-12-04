import { NextRequest } from "next/server";
import { requirePermission, requireUser, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { settingsInput } from "@/server/validation";
import { getSettings, saveSettings, RECALL_MAX_TABLES_MIN, RECALL_MAX_TABLES_MAX } from "@/server/settings";
import { logAudit } from "@/server/audit";

/** 读取当前系统设置 */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    // 只读：能看到问数界面的人都可以读（前端要显示当前 TopN）
    if (!can(user, "ask:use") && !can(user, "settings:write")) return fail(403, "没有权限");
    return Response.json({
      settings: await getSettings(),
      limits: { maxTables: { min: RECALL_MAX_TABLES_MIN, max: RECALL_MAX_TABLES_MAX } },
    });
  });
}

/** 保存系统设置（部分更新） */
export async function PUT(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("settings:write");
    const body = settingsInput.parse(await json(req));
    const before = await getSettings();
    const next = await saveSettings({ recall: body.recall }, user.email ?? user.id);
    await logAudit({
      userId: user.id,
      actorName: user.name ?? user.email,
      action: "settings.update",
      targetType: "settings",
      targetId: "app",
      detail: `检索 TopN：${before.recall.maxTables} → ${next.recall.maxTables}`,
    });
    return Response.json({ settings: next });
  });
}
