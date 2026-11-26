"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Database as DatabaseIcon, Search, ArrowRight, Layers, Table2, BadgeCheck, CheckCircle2, AlertCircle } from "lucide-react";
import { PageHeader, EmptyState, ProgressBar } from "@/components/ui/primitives";
import { cn } from "@/components/ui/cn";
import { formatRelative } from "@/lib/utils";

type PendingTable = {
  id: string;
  schema: string;
  name: string;
  displayName: string;
  domains: string[];
  inSemanticLayer: boolean;
  certified: boolean;
  columns: number;
  pending: number;
  configured: number;
};

export type DsItem = {
  id: string;
  name: string;
  type: string;
  status: string;
  lastScanAt: number | null;
  tables: number;
  totalColumns: number;
  configuredColumns: number;
  aliasDone: number;
  kwDone: number;
  tagDone: number;
  pendingTables: PendingTable[];
};

/**
 * 元数据配置入口（跨数据源）
 *
 * 这是一张**治理待办视图**：按数据源汇总"还有多少字段没配别名/关键词/标签"，
 * 并按待配置字段数倒序列出表，点进去直达该表的配置页。
 *
 * 与数据源页的分工：数据源页管接入/连接/扫描；本页只管元数据配齐没。
 */
export function MetadataHome({ items, deniedDatasources, canWrite }: { items: DsItem[]; deniedDatasources: number; canWrite: boolean }) {
  const [q, setQ] = useState("");
  const [onlyPending, setOnlyPending] = useState(true);

  const totals = useMemo(() => {
    let tables = 0;
    let columns = 0;
    let configured = 0;
    let pending = 0;
    for (const d of items) {
      tables += d.tables;
      columns += d.totalColumns;
      configured += d.configuredColumns;
      pending += d.pendingTables.reduce((n, t) => n + t.pending, 0);
    }
    return { tables, columns, configured, pending };
  }, [items]);

  const kw = q.trim().toLowerCase();

  const filtered = useMemo(
    () =>
      items
        .map((d) => {
          const hitDs = !kw || d.name.toLowerCase().includes(kw) || d.type.toLowerCase().includes(kw);
          const tables = d.pendingTables.filter((t) => {
            if (onlyPending && t.pending === 0) return false;
            if (!kw) return true;
            return hitDs || [t.name, t.displayName, ...t.domains].some((s) => s.toLowerCase().includes(kw));
          });
          return tables.length ? { ...d, pendingTables: tables } : null;
        })
        .filter((x): x is DsItem => x !== null),
    [items, kw, onlyPending],
  );

  return (
    <>
      <PageHeader
        title="元数据配置"
        description="跨数据源查看元数据配置进度，按待配置字段数排序，点表直达配置。接入与扫描请到「数据源」。"
      />

      {/* 总览 */}
      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          { label: "已授权数据源", value: items.length, sub: deniedDatasources > 0 ? `${deniedDatasources} 个不可见` : "全部可见" },
          { label: "表", value: totals.tables, sub: `${totals.columns} 个字段` },
          { label: "已配置字段", value: totals.configured, sub: totals.columns ? `${((totals.configured / totals.columns) * 100).toFixed(0)}% 完成` : "—" },
          { label: "待配置字段", value: totals.pending, sub: items.reduce((n, d) => n + d.pendingTables.filter((t) => t.pending > 0).length, 0) + " 张表有缺口" },
        ].map((s) => (
          <div key={s.label} className="card px-4 py-3">
            <p className="text-[12px] font-medium text-slate-500">{s.label}</p>
            <p className="num mt-1 text-[22px] font-semibold leading-none text-slate-900">{s.value}</p>
            <p className="mt-1.5 text-[11px] text-slate-400">{s.sub}</p>
          </div>
        ))}
      </div>

      {/* 筛选 */}
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            className="input input-icon h-9"
            placeholder="搜索数据源、表名、中文名或业务域"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="搜索数据源或表"
          />
        </div>
        <label className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-[12.5px] text-slate-600">
          <input type="checkbox" checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} className="h-3.5 w-3.5 accent-brand-800" />
          只看有待配置的表
        </label>
      </div>

      {filtered.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Layers className="h-5 w-5" />}
            title={items.length === 0 ? "没有可配置的数据源" : "没有匹配的待配置项"}
            description={
              items.length === 0
                ? "你的账号尚未获得任何数据源的表授权，或还没有接入数据源。"
                : onlyPending
                  ? "所有字段都已配置召回资产，或试试关闭「只看有待配置的表」。"
                  : "试试换个搜索词。"
            }
            action={
              items.length === 0 ? (
                <Link href="/sources" className="btn-secondary">
                  去数据源
                </Link>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((d) => {
            const pending = d.pendingTables.reduce((n, t) => n + t.pending, 0);
            return (
              <section key={d.id} className="card">
                <div className="card-header">
                  <div className="flex min-w-0 items-center gap-2">
                    <DatabaseIcon className="h-4 w-4 shrink-0 text-brand-700" />
                    <h2 className="truncate text-[14px] font-semibold text-slate-900">{d.name}</h2>
                    <span className="badge-slate shrink-0">{d.type}</span>
                    {d.status === "ok" ? <span className="badge-green shrink-0">连接正常</span> : <span className="badge-red shrink-0">连接异常</span>}
                    <span className="shrink-0 text-[11.5px] text-slate-400">
                      {d.tables} 表 · {d.totalColumns} 字段
                      {d.lastScanAt ? ` · 扫描于 ${formatRelative(d.lastScanAt)}` : " · 尚未扫描"}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {pending === 0 ? (
                      <span className="badge-green">
                        <CheckCircle2 className="h-3 w-3" />
                        已配齐
                      </span>
                    ) : (
                      <span className="badge-amber">
                        <AlertCircle className="h-3 w-3" />
                        {pending} 个字段待配置
                      </span>
                    )}
                    <Link href={`/metadata/${d.id}`} className="btn-secondary btn-sm">
                      进入配置
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                  </div>
                </div>

                {/* 三个属性的完成度 */}
                <div className="grid grid-cols-3 gap-3 border-b border-slate-100 px-4 py-2.5">
                  {[
                    { label: "别名", v: d.aliasDone },
                    { label: "关键词", v: d.kwDone },
                    { label: "标签", v: d.tagDone },
                  ].map((x) => (
                    <div key={x.label}>
                      <div className="flex items-center justify-between text-[11px] text-slate-500">
                        <span>{x.label}</span>
                        <span className="num">
                          {x.v}/{d.totalColumns}
                        </span>
                      </div>
                      <div className="mt-1">
                        <ProgressBar value={d.totalColumns ? (x.v / d.totalColumns) * 100 : 0} tone="brand" />
                      </div>
                    </div>
                  ))}
                </div>

                {/* 待配置的表：按缺口倒序 */}
                <ul className="divide-y divide-slate-100">
                  {d.pendingTables.slice(0, 12).map((t) => (
                    <li key={t.id}>
                      <Link
                        href={`/metadata/${d.id}?table=${t.id}`}
                        className="flex items-center gap-3 px-4 py-2 transition-colors hover:bg-slate-50"
                      >
                        <Table2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <div className="min-w-0 flex-1">
                          <p className="flex items-center gap-1.5">
                            <span className="truncate font-mono text-[12.5px] text-slate-900">{t.name}</span>
                            {t.certified && <BadgeCheck className="h-3 w-3 shrink-0 text-amber-600" />}
                            {t.inSemanticLayer && <span className="badge-slate shrink-0">问数</span>}
                          </p>
                          <p className="truncate text-[11px] text-slate-400">
                            {t.displayName || t.domains.join("、") || "未配置业务描述"}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {t.pending > 0 ? (
                            <span
                              className={cn(
                                "num rounded px-1.5 py-0.5 text-[11px] font-medium",
                                t.pending === t.columns ? "bg-amber-50 text-amber-700" : "bg-slate-100 text-slate-600",
                              )}
                              title={`${t.pending} / ${t.columns} 个字段未配置召回资产`}
                            >
                              {t.pending}/{t.columns} 待配
                            </span>
                          ) : (
                            <span className="badge-green">已配齐</span>
                          )}
                          <ArrowRight className="h-3.5 w-3.5 text-slate-300" />
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
                {d.pendingTables.length > 12 && (
                  <p className="border-t border-slate-100 px-4 py-2 text-center text-[11.5px] text-slate-400">
                    还有 {d.pendingTables.length - 12} 张表，
                    <Link href={`/metadata/${d.id}`} className="font-medium text-brand-700 hover:underline">
                      进入配置查看全部
                    </Link>
                  </p>
                )}
              </section>
            );
          })}
        </div>
      )}

      {canWrite && (
        <p className="mt-3 text-center text-[11.5px] text-slate-400">
          元数据配置的字段级录入在
          <Link href="/sources" className="mx-1 font-medium text-brand-700 hover:underline">
            数据源
          </Link>
          对应的「进入配置」中完成
        </p>
      )}
    </>
  );
}
