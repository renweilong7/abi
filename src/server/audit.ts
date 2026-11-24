import { db } from "@/server/db";
import { auditLogs } from "@/server/db/schema";
import { newId, nowSeconds } from "@/lib/utils";

export async function logAudit(entry: {
  userId?: string | null;
  actorName?: string;
  action: string;
  targetType?: string;
  targetId?: string;
  detail?: string;
  ip?: string;
}) {
  await db.insert(auditLogs).values({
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
