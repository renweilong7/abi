import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { auditLogs } from "@/server/db/schema";
import { desc } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { AuditPage } from "./audit-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "audit:read")) redirect(can(user, "settings:write") ? "/admin/settings" : "/");

  // 全局审计仅管理员可读；其他人看空表 + 提示去「问数记录」看自己的记录
  const logs = user.isAdmin ? await db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(200) : [];

  return (
    <AuditPage
      isAdmin={user.isAdmin}
      currentUserId={user.id}
      logs={logs.map((l) => ({ id: l.id, actorName: l.actorName, action: l.action, targetType: l.targetType, targetId: l.targetId, detail: l.detail, createdAt: l.createdAt }))}
    />
  );
}
