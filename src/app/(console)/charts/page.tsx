import { redirect } from "next/navigation";
import { getSessionUser, can } from "@/server/auth";
import { getDashboardPayload } from "@/server/dashboard/service";
import { getSettings } from "@/server/settings";
import { DashboardClient } from "@/components/dashboard/dashboard-client";

export const dynamic = "force-dynamic";

export default async function ChartsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const canCreate = can(user, "ask:use");
  const [payload, settings] = await Promise.all([getDashboardPayload(user), getSettings()]);
  return (
    <DashboardClient
      initialPayload={payload}
      canCreate={canCreate}
      canAsk={canCreate}
      mode="library"
      defaultDatePreset={settings.dashboard.defaultDatePreset}
      maxDateSpanDays={settings.dashboard.maxDateSpanDays}
    />
  );
}
