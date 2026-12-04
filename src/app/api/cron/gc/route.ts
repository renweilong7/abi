/**
 * 结果工作区 GC 的定时触发端点
 *
 *   POST /api/cron/gc    清理过期的结果表
 *   GET  /api/cron/gc    查看当前占用（不清）
 *
 * 认证：需要 `settings:write` 权限（与「系统设置」同一权限点）——
 * 运维账号定期用 curl 调一下即可；不需要为它单开一套 token。
 *
 * 为什么还要这个端点：`execute_sql` 里的 lazy GC 只在有查询发生时才跑。
 * 多实例部署 + 流量低谷时，过期表可能一天都不被清。cron 是兜底。
 */
import { requirePermission } from "@/server/auth";
import { handle, fail } from "@/server/http";
import { gcExpiredRuns } from "@/server/workspace/gc";
import { listCacheTables } from "@/server/workspace/store";
import { workspaceStatus } from "@/server/workspace/pool";
import { logAudit } from "@/server/audit";

/** 查看占用 */
export async function GET() {
  return handle(async () => {
    await requirePermission("settings:write");
    const ws = await workspaceStatus();
    if (!ws.enabled) return Response.json({ enabled: false, reason: ws.reason });
    const tables = await listCacheTables();
    return Response.json({
      enabled: true,
      tables: tables.length,
      bytes: tables.reduce((n, t) => n + t.bytes, 0),
      sample: tables.slice(0, 20),
    });
  });
}

/** 执行 GC */
export async function POST() {
  return handle(async () => {
    const user = await requirePermission("settings:write");
    const ws = await workspaceStatus();
    if (!ws.enabled) return fail(503, `结果工作区未启用：${ws.reason}`);

    const result = await gcExpiredRuns({ limit: 500 });
    // 审计：清理不是无害操作（会删掉别人正在用的结果表），留痕
    await logAudit({
      userId: user.id,
      actorName: user.name ?? user.email,
      action: "workspace.gc",
      targetType: "workspace",
      targetId: "run_cache",
      detail: `清理 ${result.dropped} 张、失败 ${result.failed} 张`,
    }).catch(() => {});
    return Response.json(result);
  });
}
