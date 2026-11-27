import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { auditLogs, queryRuns, users } from "@/server/db/schema";
import { desc, sql } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { SettingsPage } from "./settings-client";
import { ALL_PERMISSIONS } from "@/server/validation";
import { formatBytes } from "@/lib/utils";
import { existsSync, statSync } from "node:fs";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "audit:read")) redirect("/");

  const [logs, runStats, userCount] = await Promise.all([
    user.isAdmin ? db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(200) : Promise.resolve([]),
    db
      .select({ status: queryRuns.status, c: sql<number>`count(*)` })
      .from(queryRuns)
      .groupBy(queryRuns.status),
    db.select({ c: sql<number>`count(*)` }).from(users),
  ]);

  const dbFile = process.env.ABI_DB_FILE ?? "data/abi.db";
  let dbSize: number | null = null;
  try {
    if (existsSync(dbFile)) dbSize = statSync(dbFile).size;
  } catch {
    dbSize = null;
  }

  return (
    <SettingsPage
      isAdmin={user.isAdmin}
      currentUserId={user.id}
      canEditSettings={can(user, "settings:write")}
      logs={logs.map((l) => ({ id: l.id, actorName: l.actorName, action: l.action, targetType: l.targetType, targetId: l.targetId, detail: l.detail, createdAt: l.createdAt }))}
      system={{
        version: "0.1.0",
        node: process.version,
        dbFile,
        dbSize: dbSize === null ? null : formatBytes(dbSize),
        secretConfigured: Boolean(process.env.ABI_SECRET),
        users: userCount[0]?.c ?? 0,
        permissions: ALL_PERMISSIONS.length,
        runs: Object.fromEntries(runStats.map((r) => [r.status, r.c])) as Record<string, number>,
      }}
    />
  );
}
