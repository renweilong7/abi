"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Database as DatabaseIcon,
  Folder,
  Table2,
  Search,
  BadgeCheck,
  ShieldAlert,
  Clock,
  Ruler,
  ShieldCheck,
  ChevronRight,
  Loader2,
  ScanSearch,
  Sparkles,
  ArrowUpRight,
  Layers,
} from "lucide-react";
import { PageHeader, EmptyState, Badge, ProgressBar } from "@/components/ui/primitives";
import { cn } from "@/components/ui/cn";
import { api, useToast } from "@/components/ui/toast";
import { formatNumber, formatRelative } from "@/lib/utils";
import { DATASOURCE_META, type DatasourceType } from "@/server/validation";

type Table = {
  id: string;
  schema: string;
  name: string;
  kind: string;
  displayName: string;
  comment: string;
  description: string;
  domain: string;
  sensitivity: string;
  certified: boolean;
  rowCount: number | null;
  timeDimension: string;
  columnCount: number;
  sensitiveColumns: number;
  qualityRules: number;
  metricCount: number;
  inSemanticLayer: boolean;
};

const SENS: Record<string, { label: string; tone: "slate" | "blue" | "amber" | "red" }> = {
  public: { label: "公开", tone: "blue" },
  internal: { label: "内部", tone: "slate" },
  confidential: { label: "机密", tone: "amber" },
  restricted: { label: "受限", tone: "red" },
};

export function DatasourceDetail({
  datasource,
  tables,
  totalTables,
  canAsk,
  canScan,
}: {
  datasource: {
    id: string;
    name: string;
    type: string;
    description: string;
    status: string;
    statusMessage: string;
    lastScanAt: number | null;
    host: string;
    port: number;
    database: string;
    scopes: string[];
    unrestricted: boolean;
  };
  tables: Table[];
  totalTables: number;
  canAsk: boolean;
  canScan: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [activeSchema, setActiveSchema] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [onlyUnconfigured, setOnlyUnconfigured] = useState(false);
  const [scanning, setScanning] = useState(false);

  const meta = DATASOURCE_META[datasource.type as DatasourceType];

  // 库/Schema 层级（表详情路径的第一层）
  const libraries = useMemo(() => {
    const map = new Map<string, { schema: string; tables: Table[]; configured: number }>();
    for (const t of tables) {
      const node = map.get(t.schema) ?? { schema: t.schema, tables: [], configured: 0 };
      node.tables.push(t);
      if (isConfigured(t)) node.configured++;
      map.set(t.schema, node);
    }
    return Array.from(map.values()).sort((a, b) => a.schema.localeCompare(b.schema));
  }, [tables]);

  const currentSchema = activeSchema && libraries.some((l) => l.schema === activeSchema) ? activeSchema : null;
  const current = currentSchema ? libraries.find((l) => l.schema === currentSchema)! : null;

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const pool = current ? current.tables : tables;
    return pool.filter((t) => {
      if (onlyUnconfigured && isConfigured(t)) return false;
      if (!kw) return true;
      return (
        t.name.toLowerCase().includes(kw) ||
        t.displayName.toLowerCase().includes(kw) ||
        t.comment.toLowerCase().includes(kw) ||
        t.description.toLowerCase().includes(kw)
      );
    });
  }, [tables, current, q, onlyUnconfigured]);

  async function rescan(profile: boolean) {
    setScanning(true);
    try {
      const r = await api<{ tablesFound: number; tablesAdded: number; profiledTables: number }>("/api/scan", {
        method: "POST",
        body: JSON.stringify({ datasourceId: datasource.id, profile }),
      });
      toast.push({
        kind: "success",
        title: "扫描完成",
        description: `发现 ${r.tablesFound} 张表，新增 ${r.tablesAdded}${profile ? `，画像 ${r.profiledTables} 张` : ""}`,
      });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "扫描失败", description: (e as Error).message });
    } finally {
      setScanning(false);
    }
  }

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-2">
        <Link href="/sources" className="inline-flex items-center gap-1 text-[12.5px] text-slate-500 hover:text-slate-800">
          <ArrowLeft className="h-3.5 w-3.5" />
          数据源
        </Link>
        <div className="flex items-center gap-1.5">
          {canScan && (
            <>
              <button type="button" className="btn-secondary btn-sm" onClick={() => rescan(false)} disabled={scanning}>
                {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                重新扫描
              </button>
              <button type="button" className="btn-secondary btn-sm" onClick={() => rescan(true)} disabled={scanning} title="扫描并采样画像">
                {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                扫描并画像
              </button>
            </>
          )}
        </div>
      </div>

      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            <DatabaseIcon className="h-5 w-5 text-brand-700" />
            {datasource.name}
            <span className="badge-slate">{meta?.label ?? datasource.type}</span>
            {datasource.status === "ok" ? <span className="badge-green">连接正常</span> : <span className="badge-red">连接异常</span>}
          </span>
        }
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-mono text-[12px] text-slate-400">
              {datasource.type === "sqlite" ? datasource.host : `${datasource.host}:${datasource.port}${datasource.database ? ` / ${datasource.database}` : ""}`}
            </span>
            <span>{datasource.description}</span>
            <span>最近扫描 {formatRelative(datasource.lastScanAt)}</span>
            {datasource.unrestricted ? <span className="badge-blue">全量可见</span> : <span className="badge-amber">受数据授权限制</span>}
          </span>
        }
        actions={
          <Link href={`/metadata/${datasource.id}`} className="btn-primary">
            <Layers className="h-4 w-4" />
            元数据配置
          </Link>
        }
      />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-[300px_1fr]">
        {/* 左：库 / Schema */}
        <aside className="space-y-3">
          <section className="card overflow-hidden">
            <div className="card-header py-2.5">
              <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
                <Layers className="h-4 w-4 text-slate-400" />
                库 / Schema
              </h2>
              <span className="num text-[11.5px] text-slate-400">{libraries.length}</span>
            </div>
            <ul className="max-h-[60vh] divide-y divide-slate-100 overflow-y-auto">
              <li>
                <button
                  type="button"
                  onClick={() => setActiveSchema(null)}
                  className={cn(
                    "flex w-full items-center gap-2 px-3 py-2 text-left text-[12.5px] transition-colors",
                    currentSchema === null ? "bg-brand-50/70 text-brand-800" : "text-slate-700 hover:bg-slate-50",
                  )}
                >
                  <Folder className="h-3.5 w-3.5 shrink-0 opacity-60" />
                  <span className="min-w-0 flex-1 truncate font-medium">全部表</span>
                  <span className="num shrink-0 text-[11.5px] text-slate-400">{tables.length}</span>
                </button>
              </li>
              {libraries.map((l) => {
                const pct = l.tables.length ? (l.configured / l.tables.length) * 100 : 0;
                return (
                  <li key={l.schema}>
                    <button
                      type="button"
                      onClick={() => setActiveSchema(l.schema)}
                      className={cn(
                        "w-full px-3 py-2 text-left transition-colors",
                        currentSchema === l.schema ? "bg-brand-50/70" : "hover:bg-slate-50",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <Folder className={cn("h-3.5 w-3.5 shrink-0", currentSchema === l.schema ? "text-brand-700" : "text-slate-400")} />
                        <span className={cn("min-w-0 flex-1 truncate font-mono text-[12.5px]", currentSchema === l.schema ? "text-brand-800" : "text-slate-700")}>
                          {l.schema}
                        </span>
                        <span className="num shrink-0 text-[11.5px] text-slate-400">{l.tables.length}</span>
                      </div>
                      <div className="mt-1.5 flex items-center gap-1.5 pl-5">
                        <ProgressBar value={pct} tone={pct === 100 ? "green" : "amber"} />
                        <span className="num shrink-0 text-[10.5px] text-slate-400">
                          {l.configured}/{l.tables.length}
                        </span>
                      </div>
                    </button>
                  </li>
                );
              })}
              {libraries.length === 0 && (
                <li className="px-3 py-6 text-center text-[12px] text-slate-400">还没有扫描到表</li>
              )}
            </ul>
          </section>

          {datasource.scopes.length > 0 && (
            <section className="card px-3 py-2.5">
              <p className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600">
                <ShieldCheck className="h-3.5 w-3.5 text-slate-400" />
                生效的数据范围
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1">
                {datasource.scopes.map((s) => (
                  <span key={s} className="badge-blue">
                    {s}
                  </span>
                ))}
              </div>
            </section>
          )}

          {!datasource.unrestricted && (
            <p className="px-1 text-[11.5px] leading-relaxed text-slate-500">
              当前账号可见 {tables.length} / {totalTables} 张表，其余表受数据集授权限制。
            </p>
          )}
        </aside>

        {/* 右：表清单 */}
        <section className="min-w-0">
          <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                className="input input-icon"
                placeholder={current ? `在 ${current.schema} 中搜索表名 / 中文名 / 注释` : "搜索表名 / 中文名 / 注释"}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                aria-label="搜索表"
              />
            </div>
            <label className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-[12.5px] text-slate-600">
              <input type="checkbox" checked={onlyUnconfigured} onChange={(e) => setOnlyUnconfigured(e.target.checked)} className="h-3.5 w-3.5 accent-brand-800" />
              仅看未配置元数据
            </label>
          </div>

          {filtered.length === 0 ? (
            <div className="card">
              <EmptyState
                icon={<Table2 className="h-5 w-5" />}
                title={tables.length === 0 ? "该数据源还没有表" : "没有匹配的表"}
                description={tables.length === 0 ? "点击「重新扫描」从源库读取表结构。" : "试试清空搜索条件或切换库。"}
              />
            </div>
          ) : (
            <div className="table-wrap max-h-[calc(100vh-17rem)] overflow-auto">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>表</th>
                    <th>业务域</th>
                    <th className="text-right">字段</th>
                    <th className="text-right">行数</th>
                    <th>元数据配置</th>
                    <th>治理</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((t) => {
                    const sen = SENS[t.sensitivity] ?? SENS.internal;
                    return (
                      <tr key={t.id}>
                        <td>
                          <Link href={`/metadata/${datasource.id}?table=${t.id}`} className="inline-flex items-center gap-1 font-medium text-slate-900 hover:text-brand-700">
                            {t.displayName || t.name}
                            {t.certified && <BadgeCheck className="h-3.5 w-3.5 text-amber-600" aria-label="已认证" />}
                          </Link>
                          <p className="font-mono text-[11px] text-slate-400">
                            {t.schema}.{t.name} · {t.kind === "view" ? "视图" : "表"}
                          </p>
                        </td>
                        <td className="text-slate-500">{t.domain || <span className="text-slate-300">—</span>}</td>
                        <td className="num text-right">
                          <span className="inline-flex items-center gap-1">
                            {t.columnCount}
                            {t.sensitiveColumns > 0 && <ShieldAlert className="h-3 w-3 text-amber-500" aria-label={`${t.sensitiveColumns} 个敏感字段`} />}
                          </span>
                        </td>
                        <td className="num text-right">{formatNumber(t.rowCount)}</td>
                        <td>
                          <div className="flex flex-wrap gap-1">
                            {t.timeDimension && (
                              <span className="badge-slate" title="时间维度">
                                <Clock className="h-3 w-3" />
                                {t.timeDimension}
                              </span>
                            )}
                            {!isConfigured(t) && <span className="badge-amber">待配置</span>}
                          </div>
                        </td>
                        <td>
                          <div className="flex flex-wrap items-center gap-1">
                            {t.certified && <span className="badge-amber">已认证</span>}
                            <Badge tone={sen.tone}>{sen.label}</Badge>
                            {t.metricCount > 0 && (
                              <span className="badge-blue" title="关联指标">
                                <Ruler className="h-3 w-3" />
                                {t.metricCount}
                              </span>
                            )}
                            {t.qualityRules > 0 && (
                              <span className="badge-green" title="质量规则">
                                <ShieldCheck className="h-3 w-3" />
                                {t.qualityRules}
                              </span>
                            )}
                            <Link
                              href={`/metadata/${datasource.id}?table=${t.id}`}
                              className="inline-flex h-5 items-center gap-0.5 rounded-md px-1 text-[11px] font-medium text-brand-700 hover:bg-brand-50"
                            >
                              配置
                              <ArrowUpRight className="h-3 w-3" />
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {canAsk && tables.length > 0 && (
            <p className="mt-2 flex items-center gap-1 text-[11.5px] text-slate-500">
              <ChevronRight className="h-3 w-3" />
              点击表名进入「元数据配置」，在此维护字段、时间维度、质量规则与业务术语
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

/** 是否已配置过元数据（用于「待配置」提示与库层级完成度） */
function isConfigured(t: Table): boolean {
  return Boolean(t.displayName || t.description || t.domain || t.timeDimension || t.certified || t.qualityRules || t.metricCount || t.inSemanticLayer);
}
