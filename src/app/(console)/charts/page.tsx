import { redirect } from "next/navigation";
import { getSessionUser, can } from "@/server/auth";
import { getDashboardPayload } from "@/server/dashboard/service";
import { DashboardClient } from "@/components/dashboard/dashboard-client";

export const dynamic = "force-dynamic";

export default async function ChartsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const canCreate = can(user, "ask:use");
  return (
    <DashboardClient
      initialPayload={await getDashboardPayload(user)}
      canCreate={canCreate}
      canAsk={canCreate}
      mode="library"
    />
  );
}
