import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { users, roles, userRoles, scopes, datasourceGrants, datasources, objects } from "@/server/db/schema";
import { can, getSessionUser } from "@/server/auth";
import { parseJson } from "@/lib/utils";
import { ALL_PERMISSIONS, PERMISSIONS } from "@/server/validation";
import { AccessPage } from "./access-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "user:read")) redirect("/");

  const [us, rs, links, ss, grants, dss, objs] = await Promise.all([
    db.select().from(users),
    db.select().from(roles),
    db.select().from(userRoles),
    db.select().from(scopes),
    db.select().from(datasourceGrants),
    db.select().from(datasources),
    db.select().from(objects),
  ]);
  const dsName = new Map(dss.map((d) => [d.id, d.name]));
  const roleName = new Map(rs.map((r) => [r.id, r.name]));
  const userEmail = new Map(us.map((u) => [u.id, u.email]));

  return (
    <AccessPage
      canWrite={can(user, "user:write")}
      permissions={ALL_PERMISSIONS.map((p) => ({ key: p, label: PERMISSIONS[p] }))}
      currentUserId={user.id}
      users={us.map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        status: u.status,
        isAdmin: u.isAdmin === 1,
        roleIds: links.filter((l) => l.userId === u.id).map((l) => l.roleId),
        createdAt: u.createdAt,
      }))}
      roles={rs.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        description: r.description,
        permissions: parseJson<string[]>(r.permissions, []).filter((p) => (ALL_PERMISSIONS as string[]).includes(p)),
        isSystem: r.isSystem === 1,
        memberCount: links.filter((l) => l.roleId === r.id).length,
      }))}
      scopes={ss.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        rowRules: parseJson<{ datasourceId: string; table: string; column: string; operator: string; values: string[] }[]>(s.rowRules, []),
        columnRules: parseJson<{ datasourceId: string; table: string; column: string; action: string }[]>(s.columnRules, []),
      }))}
      grants={grants.map((g) => ({
        id: g.id,
        subjectType: g.subjectType,
        subjectId: g.subjectId,
        subjectName: g.subjectType === "user" ? userEmail.get(g.subjectId) ?? "?" : roleName.get(g.subjectId) ?? "?",
        datasourceId: g.datasourceId,
        datasourceName: dsName.get(g.datasourceId) ?? "?",
        tablePattern: g.tablePattern,
        effect: g.effect,
        scopeId: g.scopeId,
      }))}
      datasources={dss.map((d) => ({ id: d.id, name: d.name, type: d.type, tables: objs.filter((o) => o.datasourceId === d.id && !o.missing).length }))}
    />
  );
}
