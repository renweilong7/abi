import { redirect } from "next/navigation";
import Link from "next/link";
import {
  Database,
  Table2,
  BookOpen,
  ShieldCheck,
  Sparkles,
  Network,
  CheckCircle2,
  XCircle,
  Clock,
  Activity,
} from "lucide-react";
import { db } from "@/server/db";
import { datasources, objects, queryRuns, users } from "@/server/db/schema";
import { loadAllDefinitions } from "@/server/govern/business-definitions";
import { and, desc, sql, eq, inArray } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { PageHeader, StatCard, ProgressBar } from "@/components/ui/primitives";
import { formatNumber, formatRelative } from "@/lib/utils";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { domainOfMany } from "@/server/govern/field-assets";

export const dynamic = "force-dynamic";

export default async function OverviewPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  // 问数概况只展示当前用户自己的运行记录：非管理员不得看到他人的提问（与 /history 同口径）。
  // `audit:read` 是可单独授予的权限，不等于“可看全部用户”，所以这里按 isAdmin 判定。
  const runScope = user.isAdmin ? undefined : eq(queryRuns.userId, user.id);

  const [dsRows, objCount, defRows, recentRuns, , semCount, recentObj] =
    await Promise.all([
      db.select().from(datasources),
      db.select({ c: sql<number>`count(*)` }).from(objects).where(eq(objects.missing, 0)),
      loadAllDefinitions(),
      db.select().from(queryRuns).where(runScope).orderBy(desc(queryRuns.createdAt)).limit(8),
      db.select({ c: sql<number>`count(*)` }).from(users),
      db.select({ c: sql<number>`count(*)` }).from(objects).where(and(eq(objects.missing, 0), eq(objects.enabled, 1))),
      db.select().from(objects).where(eq(objects.missing, 0)).orderBy(desc(objects.popularity), desc(objects.certified)).limit(6),
    ]);

  // 最近治理表 → 业务域：与 browse_catalog / 数据中心同口径（由列标签单向推导）
  const recentDomains = await domainOfMany(recentObj.map((o) => o.id));

  // 数据范围可视化：统计当前用户可见表数
  let visible = 0;
  for (const d of dsRows) {
    const plan = await accessPlanFor(user, d.id, { datasourceDefaultScopeId: d.defaultScopeId });
    const rows = await db.select({ name: objects.name, schema: objects.schemaName }).from(objects).where(eq(objects.datasourceId, d.id));
    visible += rows.filter((r) => tableAllowed(plan, `${r.schema}.${r.name}`, r.name)).length;
  }

  /**
   * 业务口径统计：总数取**启用中**的口径（停用的不参与治理视图），
   * 认证数取其中状态为 `certified` 的（废弃的不算）。
   */
  const activeDefs = defRows.filter((d) => d.enabled);
  const certifiedDefs = activeDefs.filter((d) => d.status === "certified").length;

  const recentUsers = recentRuns.length
    ? await db.select().from(users).where(inArray(users.id, Array.from(new Set(recentRuns.map((r) => r.userId)))))
    : [];
  const userName = new Map(recentUsers.map((u) => [u.id, u.name]));
  const dsName = new Map(dsRows.map((d) => [d.id, d.name]));

  const successRate = recentRuns.length
    ? Math.round((recentRuns.filter((r) => r.status === "success").length / recentRuns.length) * 100)
    : 0;

  return (
    <div>
      <PageHeader
        title={`欢迎回来，${user.name}`}
        description="一个平台完成数据接入 → 治理 → 可信问数。治理资产会被自动带入每一次问数。"
        actions={
          can(user, "ask:use") && (
            <Link href="/chat" className="btn-primary">
              <Sparkles className="h-4 w-4" />
              开始问数
            </Link>
          )
        }
      />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="已接入数据源" value={dsRows.length} sub={`${dsRows.filter((d) => d.status === "ok").length} 个连接正常`} icon={<Database className="h-4 w-4" />} href={can(user, "source:read") ? "/sources" : undefined} />
        <StatCard
          label="已纳管表（可见 / 总数）"
          value={`${visible} / ${formatNumber(objCount[0]?.c)}`}
          sub={user.isAdmin ? "管理员可见全部" : "受数据集授权限制"}
          icon={<Table2 className="h-4 w-4" />}
          tone="violet"
          href={can(user, "source:read") ? "/sources" : undefined}
        />
        <StatCard
          label="已认证口径"
          value={activeDefs.length}
          sub={`其中 ${certifiedDefs} 条已认证`}
          icon={<BookOpen className="h-4 w-4" />}
          tone="amber"
          href={can(user, "metric:read") ? "/metrics" : undefined}
        />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* 治理资产 */}
        <section className="card xl:col-span-2">
          <div className="card-header">
            <div>
              <h2 className="card-title">治理资产概览</h2>
              <p className="mt-0.5 text-[12px] text-slate-500">业务口径承载业务含义与输入绑定；术语只承载解释，二者不混用</p>
            </div>
            <Network className="h-4 w-4 text-slate-300" />
          </div>
          <div className="grid grid-cols-2 divide-x divide-slate-100 sm:grid-cols-4">
            {[
              { label: "业务口径", value: activeDefs.length, href: "/metrics", icon: BookOpen, perm: "metric:read" },
              { label: "纳入问数召回的表", value: semCount[0]?.c ?? 0, href: "/sources", icon: Network, perm: "catalog:read" },
            ].map((x) => {
              const Icon = x.icon;
              const body = (
                <div className="px-4 py-3.5">
                  <div className="flex items-center gap-1.5 text-[12px] text-slate-500">
                    <Icon className="h-3.5 w-3.5" />
                    {x.label}
                  </div>
                  <p className="num mt-1.5 text-[22px] font-semibold leading-none text-slate-900">{formatNumber(Number(x.value))}</p>
                </div>
              );
              return can(user, x.perm as never) ? (
                <Link key={x.label} href={x.href} className="transition-colors hover:bg-slate-50">
                  {body}
                </Link>
              ) : (
                <div key={x.label}>{body}</div>
              );
            })}
          </div>

        </section>

        {/* 问数概况 */}
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">{user.isAdmin ? "问数概况" : "我的问数"}</h2>
            <Activity className="h-4 w-4 text-slate-300" />
          </div>
          <div className="px-4 py-3.5">
            <div className="flex items-end justify-between">
              <div>
                <p className="text-[12px] text-slate-500">
                  {user.isAdmin ? "全部用户" : "你"}最近 {recentRuns.length} 次问数成功率
                </p>
                <p className="num mt-1 text-[26px] font-semibold leading-none text-slate-900">
                  {recentRuns.length ? `${successRate}%` : "—"}
                </p>
              </div>
              <div className="flex items-center gap-3 text-[11.5px]">
                <span className="flex items-center gap-1 text-emerald-600">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {recentRuns.filter((r) => r.status === "success").length} 成功
                </span>
                <span className="flex items-center gap-1 text-amber-600">
                  <Clock className="h-3.5 w-3.5" />
                  {recentRuns.filter((r) => r.status === "blocked").length} 拦截
                </span>
                <span className="flex items-center gap-1 text-red-600">
                  <XCircle className="h-3.5 w-3.5" />
                  {recentRuns.filter((r) => r.status === "error").length} 失败
                </span>
              </div>
            </div>
          </div>
          <ul className="divide-y divide-slate-100 border-t border-slate-100">
            {recentRuns.length === 0 && (
              <li className="px-4 py-8 text-center text-[12.5px] text-slate-400">还没有问数记录，去试试「智能问数」</li>
            )}
            {recentRuns.slice(0, 6).map((r) => (
              <li key={r.id} className="flex items-start gap-2 px-4 py-2.5">
                <span
                  className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                    r.status === "success" ? "bg-emerald-500" : r.status === "blocked" ? "bg-amber-500" : "bg-red-500"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12.5px] text-slate-800">{r.question}</p>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    {user.isAdmin ? `${userName.get(r.userId) ?? ""} · ` : ""}
                    {dsName.get(r.datasourceId ?? "") ?? ""} · {formatRelative(r.createdAt)}
                  </p>
                </div>
                {user.isAdmin && can(user, "audit:read") && (
                  <Link href="/history" className="shrink-0 text-[11.5px] text-brand-700 hover:underline">
                    详情
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </section>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* 热门资产 */}
        <section className="card lg:col-span-2">
          <div className="card-header">
            <h2 className="card-title">常用数据资产</h2>
            <Link href="/sources" className="text-[12px] font-medium text-brand-700 hover:underline">
              查看全部
            </Link>
          </div>
          <div className="table-wrap rounded-none border-0">
            <table className="data-table">
              <thead>
                <tr>
                  <th>表</th>
                  <th>业务域</th>
                  <th className="text-right">行数</th>
                  <th className="text-right">问数次数</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {recentObj.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link href={`/metadata/${o.datasourceId}?table=${o.id}`} className="font-medium text-slate-900 hover:text-brand-700">
                        {o.displayName || o.name}
                      </Link>
                      <p className="font-mono text-[11px] text-slate-400">
                        {o.schemaName}.{o.name}
                      </p>
                    </td>
                    <td className="text-slate-500">{recentDomains.get(o.id)?.name || "—"}</td>
                    <td className="num text-right">{formatNumber(o.rowCount)}</td>
                    <td className="num text-right">{o.popularity}</td>
                    <td>{o.certified === 1 ? <span className="badge-amber">已认证</span> : <span className="badge-slate">普通</span>}</td>
                  </tr>
                ))}
                {recentObj.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-slate-400">
                      还没有纳管任何表，前往「数据源」登记一个库并扫描
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* 数据源状态 */}
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">数据源状态</h2>
            {can(user, "source:read") && (
              <Link href="/sources" className="text-[12px] font-medium text-brand-700 hover:underline">
                管理
              </Link>
            )}
          </div>
          <ul className="divide-y divide-slate-100">
            {dsRows.map((d) => (
              <li key={d.id} className="flex items-center gap-2.5 px-4 py-2.5">
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${d.status === "ok" ? "bg-emerald-500" : d.status === "error" ? "bg-red-500" : "bg-slate-300"}`} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12.5px] font-medium text-slate-800">{d.name}</p>
                  <p className="text-[11px] text-slate-400">
                    {d.type.toUpperCase()} · 最近扫描 {formatRelative(d.lastScanAt)}
                  </p>
                </div>
              </li>
            ))}
            {dsRows.length === 0 && (
              <li className="px-4 py-8 text-center text-[12.5px] text-slate-400">还没有数据源</li>
            )}
          </ul>
        </section>
      </div>

      <QuickStart />
    </div>
  );
}

function QuickStart() {
  const steps = [
    { n: 1, title: "接入数据源", desc: "MySQL / PostgreSQL / ClickHouse / SQLite", href: "/sources", perm: "source:write" },
    { n: 2, title: "扫描生成目录", desc: "自动识别表结构、敏感字段与业务域", href: "/sources", perm: "scan:run" },
    { n: 3, title: "沉淀治理资产", desc: "字段语义、时间维度、术语、业务口径与质量规则", href: "/metrics", perm: "metric:read" },
    { n: 4, title: "配置数据权限", desc: "角色授权 + 行级过滤 + 列级遮蔽", href: "/admin/users", perm: "user:write" },
  ];
  return (
    <section className="card mt-4 px-4 py-4">
      <p className="mb-3 text-[13px] font-medium text-slate-700">四步上线</p>
      <ol className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map((s) => (
          <li key={s.n} className="flex gap-2.5 rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2.5">
            <span className="num flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand-800 text-[11px] font-semibold text-white">
              {s.n}
            </span>
            <div className="min-w-0">
              <p className="text-[12.5px] font-medium text-slate-800">{s.title}</p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">{s.desc}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
