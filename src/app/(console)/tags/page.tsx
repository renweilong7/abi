import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { fieldTags } from "@/server/db/schema";
import { loadAllColumns } from "@/server/fields/read";
import { can, getSessionUser } from "@/server/auth";
import { parseJson } from "@/lib/utils";
import { TagManager } from "./tag-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "catalog:read")) redirect("/");

  const [tags, cols] = await Promise.all([db.select().from(fieldTags), loadAllColumns()]);

  // 每个标签被多少个字段使用（用于删除前的风险评估）
  const usage = new Map<string, number>();
  for (const c of cols) {
    for (const k of parseJson<string[]>(c.tags, [])) usage.set(k, (usage.get(k) ?? 0) + 1);
  }

  return (
    <TagManager
      canWrite={can(user, "catalog:write")}
      tags={tags
        .map((t) => ({
          id: t.id,
          key: t.key,
          name: t.name,
          domain: t.domain,
          description: t.description,
          enabled: t.enabled === 1,
          sortOrder: t.sortOrder,
          usedBy: usage.get(t.key) ?? 0,
        }))
        .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "zh"))}
    />
  );
}
