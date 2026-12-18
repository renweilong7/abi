import { NextRequest } from "next/server";
import { requirePermission, requireUser, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { settingsInput } from "@/server/validation";
import {
  dashboardDateSettingsValid,
  getSettings,
  saveSettings,
  RECALL_MAX_TABLES_MIN,
  RECALL_MAX_TABLES_MAX,
} from "@/server/settings";
import {
  DATE_PRESET_LABELS,
  DASHBOARD_MAX_DATE_SPAN_DAYS_MAX,
  DASHBOARD_MAX_DATE_SPAN_DAYS_MIN,
  QUERY_MAX_ROWS_MAX,
  QUERY_MAX_ROWS_MIN,
} from "@/lib/query-limits";
import { logAudit } from "@/server/audit";

/** 读取当前系统设置 */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    // 只读：能看到问数界面的人都可以读（前端要显示当前 TopN）
    if (!can(user, "ask:use") && !can(user, "settings:write")) return fail(403, "没有权限");
    return Response.json({
      settings: await getSettings(),
      limits: {
        maxTables: { min: RECALL_MAX_TABLES_MIN, max: RECALL_MAX_TABLES_MAX },
        queryMaxRows: { min: QUERY_MAX_ROWS_MIN, max: QUERY_MAX_ROWS_MAX },
        dashboardMaxDateSpanDays: {
          min: DASHBOARD_MAX_DATE_SPAN_DAYS_MIN,
          max: DASHBOARD_MAX_DATE_SPAN_DAYS_MAX,
        },
      },
    });
  });
}

/** 保存系统设置（部分更新） */
export async function PUT(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("settings:write");
    const body = settingsInput.parse(await json(req));
    const before = await getSettings();
    const nextDefaultPreset = body.dashboard?.defaultDatePreset ?? before.dashboard.defaultDatePreset;
    const nextMaxSpan = body.dashboard?.maxDateSpanDays ?? before.dashboard.maxDateSpanDays;
    if (!dashboardDateSettingsValid(nextDefaultPreset, nextMaxSpan)) {
      return fail(400, "默认日期范围的最大跨度不能超过最大日期跨度，请调整后再保存");
    }
    const next = await saveSettings({ recall: body.recall, query: body.query, dashboard: body.dashboard }, user.email ?? user.id);
    const details: string[] = [];
    if (body.recall) details.push(`检索 TopN：${before.recall.maxTables} → ${next.recall.maxTables}`);
    if (body.query?.maxRows !== undefined) {
      details.push(`全局行数上限：${before.query.maxRows} → ${next.query.maxRows}`);
    }
    if (body.dashboard) {
      details.push(
        `看板默认日期：${DATE_PRESET_LABELS[before.dashboard.defaultDatePreset] ?? before.dashboard.defaultDatePreset} → ${
          DATE_PRESET_LABELS[next.dashboard.defaultDatePreset] ?? next.dashboard.defaultDatePreset
        }；最大跨度：${before.dashboard.maxDateSpanDays} → ${next.dashboard.maxDateSpanDays} 天`,
      );
    }
    await logAudit({
      userId: user.id,
      actorName: user.name ?? user.email,
      action: "settings.update",
      targetType: "settings",
      targetId: "app",
      detail: details.join("；") || "设置未变更",
    });
    return Response.json({ settings: next });
  });
}
