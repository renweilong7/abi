/** * 评测环境体检：确认治理配置真的生效了（每条都是后面用例的前提）。
 *
 *   npx tsx db/ecom/eval/check-env.ts（需先跑 setup.ts，平台库用 ABI_EVAL_SCHEMA）
 */
process.env.ABI_DB_SCHEMA = process.env.ABI_EVAL_SCHEMA ?? "eval_ecom";
export {};

const { db } = await import("../../../src/server/db");
const { datasources, users, userRoles } = await import("../../../src/server/db/schema");
const { eq } = await import("drizzle-orm");
const { buildToolContext } = await import("../../../src/server/tools/context-builder");
const { runTool, getToolDef } = await import("../../../src/server/tools/registry");
const { loadDefaultFilters } = await import("../../../src/server/govern/default-filter");

let bad = 0;
const check = (ok: boolean, label: string, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? "  —— " + detail : ""}`);
  if (!ok) bad++;
};

const sources = (await db.select().from(datasources)).filter((d) => d.type === "postgresql");
check(sources.length === 1, "平台库里只有一个 PG 数据源", sources.map((s) => s.name).join(","));
const ds = sources[0];

const { list } = await loadDefaultFilters(ds.id, "postgres");
check(list.length === 2, "表级默认筛选已配置", list.map((f) => `${f.name} => ${f.sql}`).join(" | "));

const allUsers = await db.select().from(users);
const ctxOf = async (email: string) => {
  const u = allUsers.find((x) => x.email === email)!;
  const roleIds = (await db.select().from(userRoles).where(eq(userRoles.userId, u.id))).map((r) => r.roleId);
  return buildToolContext({ id: u.id, email: u.email, name: u.name, isAdmin: u.isAdmin === 1, roleIds, permissions: [] }, { origin: "eval", enableAudit: false });
};
const browse = async (email: string) => {
  const { result } = await runTool(getToolDef("browse_catalog")!, { datasourceId: ds.id, limit: 50 }, await ctxOf(email));
  if (!result.ok) throw new Error(`${email}: ${result.error.message}`);
  return result.data as { page: { total: number }; items: { name: string }[]; totals: { tables: number }; domains?: { domain: string; count: number }[]; inaccessibleTableCount?: number };
};

const admin = await browse("admin@abi.local");
check(admin.page.total === 18, "admin 可见 18 张表", String(admin.page.total));
// browse_catalog 只浏览表（口径改由 search_assets 的 businessDefinitions[] 检索），totals 里不该再有 metrics
check(!("metrics" in admin.totals), "browse_catalog · totals 只有 tables（口径不在目录里浏览）", JSON.stringify(admin.totals));
const named = (admin.domains ?? []).filter((d) => d.domain !== "(未分类)").map((d) => d.domain).sort();
check(named.length >= 6, "业务域已从字段标签推导出来", named.join(","));

const analyst = await browse("analyst@abi.local");
check(!analyst.items.some((i) => i.name.startsWith("fact_")), "analyst 看不到任何 fact_* 表", analyst.items.filter((i) => i.name.startsWith("fact_")).map((i) => i.name).join(","));

const east = await browse("east@abi.local");
check(east.page.total === 18, "east（业务用户）能看到 18 张表", String(east.page.total));

const viewer = await browse("viewer@abi.local");
check(viewer.page.total === 0 && (viewer.inaccessibleTableCount ?? 0) > 0, "viewer 一张表也看不到", `可见 ${viewer.page.total}，不可访问 ${viewer.inaccessibleTableCount}`);

console.log(bad === 0 ? "\n环境体检通过" : `\n环境体检失败：${bad} 项`);
process.exit(bad === 0 ? 0 : 1);
