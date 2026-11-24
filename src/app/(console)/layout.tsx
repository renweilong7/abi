import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { roles } from "@/server/db/schema";
import { inArray } from "drizzle-orm";
import { getSessionUser } from "@/server/auth";
import { AppShell, type NavUser } from "@/components/layout/app-shell";

export default async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const rs = user.roleIds.length > 0 ? await db.select().from(roles).where(inArray(roles.id, user.roleIds)) : [];
  const navUser: NavUser = {
    id: user.id,
    name: user.name,
    email: user.email,
    isAdmin: user.isAdmin,
    permissions: user.permissions,
    roleNames: rs.map((r) => r.name),
  };

  return <AppShell user={navUser}>{children}</AppShell>;
}
