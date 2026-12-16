import { db } from "@/server/db";
import { auditLogs } from "@/server/db/schema";
import { newId, nowSeconds } from "@/lib/utils";
import type { DbHandle } from "@/server/govern/audit-meta";

/**
 * 写一条审计日志。
 *
 * `handle` 可选：AI 提案的 apply / revert 要在**事务内**写审计
 * （变更与它的审计必须同生共死 —— 半条审计比没有审计更误导人），
 * 而事务内的写必须走同一个连接，所以由调用方把 `tx` 传进来。
 * 不传就是全局 `db`，与以前的行为完全一致。
 */
export async function logAudit(
  entry: {
    userId?: string | null;
    actorName?: string;
    action: string;
    targetType?: string;
    targetId?: string;
    detail?: string;
    ip?: string;
  },
  handle: DbHandle = db,
) {
  await handle.insert(auditLogs).values({
    id: newId("aud"),
    userId: entry.userId ?? null,
    actorName: entry.actorName ?? "",
    action: entry.action,
    targetType: entry.targetType ?? "",
    targetId: entry.targetId ?? "",
    detail: entry.detail ?? "",
    ip: entry.ip ?? "",
    createdAt: nowSeconds(),
  });
}
