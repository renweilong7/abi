import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { queryRuns, users } from "@/server/db/schema";
import { sql } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { SettingsPage } from "./settings-client";
import { ALL_PERMISSIONS } from "@/server/validation";
import { maskUrl } from "@/server/workspace/config";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  // 系统设置页只要求设置权限；审计日志已独立成页，不再用 audit:read 卡住设置入口
  if (!can(user, "settings:write")) redirect(can(user, "audit:read") ? "/admin/audit" : "/");

  const [runStats, userCount] = await Promise.all([
    db
      .select({ status: queryRuns.status, c: sql<number>`count(*)` })
      .from(queryRuns)
      .groupBy(queryRuns.status),
    db.select({ c: sql<number>`count(*)` }).from(users),
  ]);

  const dbUrl = process.env.ABI_DB_URL ?? process.env.DATABASE_URL ?? "";
  const database = dbUrl ? `PostgreSQL · ${maskUrl(dbUrl)}` : "PostgreSQL（未配置 ABI_DB_URL）";

  return (
    <SettingsPage
      canEditSettings={can(user, "settings:write")}
      system={{
        version: "0.1.0",
        node: process.version,
        database,
        secretConfigured: Boolean(process.env.ABI_SECRET),
        users: userCount[0]?.c ?? 0,
        permissions: ALL_PERMISSIONS.length,
        runs: Object.fromEntries(runStats.map((r) => [r.status, r.c])) as Record<string, number>,
      }}
    />
  );
}
