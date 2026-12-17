"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ChevronRight,
  Database,
  Folder,
  Table2,
  Eye,
  Search,
  Plug,
  ScanSearch,
  Plus,
  Pencil,
  Trash2,
  Loader2,
  CheckCircle2,
  XCircle,
  Layers,
  ShieldAlert,
  FolderPlus,
  X,
  ArrowUpRight,
} from "lucide-react";
import { PageHeader, EmptyState } from "@/components/ui/primitives";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatNumber, formatRelative } from "@/lib/utils";
import { DATASOURCE_META, type DatasourceType } from "@/server/validation";

type TableNode = {
  id: string;
  name: string;
  /** 业务名（引擎注释或人工填写） */
  displayName: string;
  /** 备注说明，无则显示 - */
  comment: string;
  configured: boolean;
  columns: number;
  sensitive: number;
  /** 引用了本表的业务口径数（字段名沿用 `metrics`，值已改为业务口径数） */
  metrics: number;
  inSemantic: boolean;
  domain: string;
};

type Library = { schema: string; tables: TableNode[] };

type Source = {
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
  tables: number;
  columns: number;
  /** 被数据授权过滤掉的表数（用于区分"真的没表"与"无权查看"两种空态） */
  hiddenTables: number;
  tree: Library[];
};

/**
 * 数据源 → 库(Schema) → 表 的树形浏览。
 * 层级全部收敛在这一页展开，点表名直接进入元数据配置维护。
 */
export function SourcesPage({
  sources,
  canWrite,
  canScan,
}: {
  sources: Source[];
  canWrite: boolean;
  canScan: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [openSources, setOpenSources] = useState<Set<string>>(
    new Set(sources.filter((s) => s.status === "ok" || s.tree.length > 0).map((s) => s.id)),
  );
  // 只有一个库时直接展开到表，避免层层点击
  // 首个库默认展开（单库或多库都展开第一个），避免进页面看到一层空文件夹
  const [openLibs, setOpenLibs] = useState<Set<string>>(
    new Set(sources.flatMap((s) => s.tree.map((l) => `${s.id}:${l.schema}`))),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [scanning, setScanning] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [libModal, setLibModal] = useState<Source | null>(null);

  const kw = q.trim().toLowerCase();

  /** 单张表是否命中：表名 / 中文名 / 备注 / 业务域 都参与匹配 */
  const tableMatches = (t: TableNode) =>
    !kw ||
    t.name.toLowerCase().includes(kw) ||
    t.displayName.toLowerCase().includes(kw) ||
    t.comment.toLowerCase().includes(kw) ||
    t.domain.toLowerCase().includes(kw);

  /** 搜索时把「数据源 → 库 → 表」拍平成一张列表：不用一层层展开，命中即可见 */
  const hits = useMemo(() => {
    if (!kw) return [];
    const out: { source: Source; lib: Library; table: TableNode }[] = [];
    for (const s of sources) {
      for (const l of s.tree) {
        for (const t of l.tables) {
          if (tableMatches(t)) out.push({ source: s, lib: l, table: t });
        }
      }
    }
    // 表名完全相等 / 前缀匹配的排前面，其次是名称包含，最后是备注命中
    const rank = (t: TableNode) => {
      const n = t.name.toLowerCase();
      if (n === kw) return 0;
      if (n.startsWith(kw)) return 1;
      if (n.includes(kw)) return 2;
      return 3;
    };
    return out.sort((a, b) => rank(a.table) - rank(b.table) || a.table.name.localeCompare(b.table.name));
  }, [sources, kw]);

  const filtered = useMemo(() => {
    if (!kw) return sources;
    // 数据源 / 库自身命中，或者底下有表命中
    return sources.filter(
      (s) =>
        s.name.toLowerCase().includes(kw) ||
        s.tree.some((l) => l.schema.toLowerCase().includes(kw) || l.tables.some(tableMatches)),
    );
  }, [sources, kw]);

  /** 高亮命中的片段（纯文本渲染，不走 dangerouslySetInnerHTML） */
  const highlight = (text: string) => {
    if (!kw) return text;
    const idx = text.toLowerCase().indexOf(kw);
    if (idx < 0) return text;
    return (
      <>
        {text.slice(0, idx)}
        <mark className="rounded bg-amber-200/70 px-px text-inherit">{text.slice(idx, idx + kw.length)}</mark>
        {text.slice(idx + kw.length)}
      </>
    );
  };

  const toggleSource = (id: string) =>
    setOpenSources((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const toggleLib = (key: string) =>
    setOpenLibs((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });

  async function testConn(id: string) {
    setBusy(id);
    try {
      const r = await api<{ ok: boolean; message: string; latencyMs: number }>("/api/datasources", {
        method: "PATCH",
        body: JSON.stringify({ id, test: true }),
      });
      toast.push({ kind: r.ok ? "success" : "error", title: r.ok ? `连接正常（${r.latencyMs}ms）` : "连接失败", description: r.message });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "测试失败", description: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function scan(id: string, profile: boolean) {
    setScanning(id);
    try {
      const r = await api<{ tablesFound: number; tablesAdded: number; profiledTables: number; chartsInvalidated?: number }>("/api/scan", {
        method: "POST",
        body: JSON.stringify({ datasourceId: id, profile }),
      });
      toast.push({
        kind: "success",
        title: "扫描完成",
        description: `发现 ${r.tablesFound} 张表，新增 ${r.tablesAdded}${profile ? `，画像 ${r.profiledTables} 张` : ""}${r.chartsInvalidated ? `，看板失效 ${r.chartsInvalidated} 张` : ""}`,
      });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "扫描失败", description: (e as Error).message });
    } finally {
      setScanning(null);
    }
  }

  async function remove(id: string, name: string) {
    if (!confirm(`删除数据源「${name}」？已扫描的表与授权会一并移除。`)) return;
    try {
      await api(`/api/datasources?id=${id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <div>
      <PageHeader
        title="数据源"
        description="登记与连接业务库、扫描元数据。表与字段的治理配置请到「元数据配置」。"
        actions={
          canWrite && (
            <button type="button" className="btn-primary" onClick={() => setFormOpen(true)}>
              <Plus className="h-4 w-4" />
              新增数据源
            </button>
          )
        }
      />

      <div className="relative mb-3 max-w-xl">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input
          className="input input-icon pr-9"
          placeholder="搜索表名 / 中文名 / 备注，例：weather 或 市场营销"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // 回车直接跳到第一条命中
            if (e.key === "Enter" && hits.length > 0) {
              router.push(`/metadata/${hits[0].source.id}?table=${hits[0].table.id}`);
            }
            if (e.key === "Escape") setQ("");
          }}
          aria-label="搜索表名、中文名或备注"
        />
        {q && (
          <button
            type="button"
            onClick={() => setQ("")}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="清空搜索"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* 搜索命中：拍平展示，不依赖树是否展开 */}
      {kw ? (
        <div className="card overflow-hidden">
          <div className="card-header">
            <h2 className="card-title">搜索结果</h2>
            <span className="num text-[11.5px] text-slate-500">{hits.length} 张表</span>
          </div>
          {hits.length === 0 ? (
            <EmptyState
              icon={<Search className="h-5 w-5" />}
              title="没有匹配的表"
              description="试试表名的一部分，或者中文名 / 备注里的关键词。"
            />
          ) : (
            <ul className="divide-y divide-slate-100">
              {hits.slice(0, 200).map(({ source, lib, table }) => (
                <li key={`${source.id}:${table.id}`}>
                  <Link
                    href={`/metadata/${source.id}?table=${table.id}`}
                    className="flex items-start gap-2 px-4 py-2 hover:bg-brand-50/60"
                  >
                    <Table2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0">
                        <span className="font-mono text-[12.5px] font-medium text-slate-800">{highlight(table.name)}</span>
                        {table.comment && (
                          <span className="truncate text-[11.5px] text-slate-600">{highlight(table.comment)}</span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-[11px] text-slate-400">
                        {source.name}
                        <span className="mx-1 text-slate-300">/</span>
                        {lib.schema}
                        {table.displayName && table.displayName !== table.name && (
                          <>
                            <span className="mx-1 text-slate-300">·</span>
                            {table.displayName}
                          </>
                        )}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="num text-[11px] text-slate-400">{table.columns} 字段</span>
                      {table.inSemantic && (
                        <span className="badge-slate" title="已纳入问数召回">
                          问数
                        </span>
                      )}
                      {table.metrics > 0 && (
                        <span className="badge-blue" title="引用的业务口径数">
                          {table.metrics}
                        </span>
                      )}
                      <ArrowUpRight className="h-3.5 w-3.5 text-slate-300" />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {hits.length > 200 && (
            <p className="px-4 py-2 text-[11.5px] text-slate-500">结果过多，仅显示前 200 条，请补充关键词。</p>
          )}
        </div>
      ) : null}

      {sources.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Database className="h-5 w-5" />}
            title="还没有接入数据源"
            description="先登记一个业务库，扫描后即可在这里浏览库与表并维护元数据。"
            action={
              canWrite && (
                <button type="button" className="btn-primary" onClick={() => setFormOpen(true)}>
                  新增数据源
                </button>
              )
            }
          />
        </div>
      ) : (
        // 搜索时改由上面的「搜索结果」呈现，树不再重复渲染
        kw ? null : (
        <div className="card overflow-hidden">
          <ul className="divide-y divide-slate-100">
            {filtered.map((s) => {
              const meta = DATASOURCE_META[s.type as DatasourceType];
              const open = openSources.has(s.id) || Boolean(kw);
              const tableTotal = s.tree.reduce((acc, l) => acc + l.tables.length, 0);
              return (
                <li key={s.id}>
                  {/* 数据源行 */}
                  <div className="group flex items-center gap-1.5 px-2 py-1.5 hover:bg-slate-50">
                    <button
                      type="button"
                      onClick={() => toggleSource(s.id)}
                      className="flex h-7 w-6 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-200"
                      aria-label={open ? "收起" : "展开"}
                      aria-expanded={open}
                    >
                      <ChevronRight className={cn("h-4 w-4 transition-transform", open && "rotate-90")} />
                    </button>
                    <Database className="h-4 w-4 shrink-0 text-brand-700" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-semibold text-slate-900">{s.name}</span>
                        <span className="badge-slate">{meta?.label ?? s.type}</span>
                        {s.status === "ok" ? (
                          <span className="badge-green">
                            <CheckCircle2 className="h-3 w-3" />
                            正常
                          </span>
                        ) : s.status === "error" ? (
                          <span className="badge-red" title={s.statusMessage}>
                            <XCircle className="h-3 w-3" />
                            连接异常
                          </span>
                        ) : (
                          <span className="badge-slate">未测试</span>
                        )}
                        <span className="num text-[11px] text-slate-400">
                          {s.tree.length} 库 · {tableTotal} 表 · {formatNumber(s.columns)} 字段
                        </span>
                      </div>
                      <p className="truncate font-mono text-[11px] text-slate-400">
                        {s.type === "sqlite" ? s.host : `${s.host}:${s.port}${s.database ? ` / ${s.database}` : ""}`}
                        {s.lastScanAt ? ` · 最近扫描 ${formatRelative(s.lastScanAt)}` : " · 尚未扫描"}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100">
                      {canScan && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm px-1.5"
                          onClick={() => scan(s.id, false)}
                          disabled={scanning === s.id}
                          title="扫描元数据"
                          aria-label="扫描元数据"
                        >
                          {scanning === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost btn-sm px-1.5"
                        onClick={() => testConn(s.id)}
                        disabled={busy === s.id}
                        title="测试连接"
                        aria-label="测试连接"
                      >
                        {busy === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />}
                      </button>
                      {canScan && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm px-1.5"
                          onClick={() => setLibModal(s)}
                          title="新增数据库 / Schema"
                          aria-label="新增数据库"
                        >
                          <FolderPlus className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <Link
                        href={`/sources/${s.id}`}
                        className="btn-ghost btn-sm px-1.5"
                        title="数据源概览"
                        aria-label="数据源概览"
                      >
                        <Layers className="h-3.5 w-3.5" />
                      </Link>
                      {canWrite && (
                        <>
                          <button
                            type="button"
                            className="btn-ghost btn-sm px-1.5"
                            onClick={() => remove(s.id, s.name)}
                            title="删除"
                            aria-label="删除"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 库(Schema) 层级 */}
                  {open && (
                    <ul className="border-t border-slate-100 bg-slate-50/40 pb-1">
                      {s.tree.length === 0 && (
                        <li className="py-3 pl-14 text-[12px] text-slate-400">
                          {s.hiddenTables > 0 ? (
                            <span className="text-amber-700">
                              该数据源下 {s.hiddenTables} 张表因数据授权不可见，联系管理员在「权限中心 → 数据集授权」中为你授权
                            </span>
                          ) : (
                            <>还没有扫描到表{canScan && "，点击上方的扫描按钮"}</>
                          )}
                        </li>
                      )}
                      {s.tree.map((lib) => {
                        const key = `${s.id}:${lib.schema}`;
                        const libOpen = openLibs.has(key) || Boolean(kw);
                        const configured = lib.tables.filter((t) => t.configured).length;
                        return (
                          <li key={key}>
                            <button
                              type="button"
                              onClick={() => toggleLib(key)}
                              aria-expanded={libOpen}
                              className="flex w-full items-center gap-1.5 px-2 py-[5px] pl-7 text-left hover:bg-slate-100"
                            >
                              <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform", libOpen && "rotate-90")} />
                              <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-slate-800">{lib.schema}</span>
                              <span className="num shrink-0 text-[11px] text-slate-400">
                                {configured}/{lib.tables.length} 已配置
                              </span>
                            </button>
                            {libOpen && (
                              <ul className="pb-1">
                                {lib.tables
                                  .filter((t) => !kw || tableMatches(t) || lib.schema.toLowerCase().includes(kw))
                                  .map((t) => (
                                    <li key={t.id}>
                                      <Link
                                        href={`/metadata/${s.id}?table=${t.id}`}
                                        className="flex items-start gap-1.5 py-[5px] pl-[52px] pr-2 hover:bg-brand-50/60"
                                      >
                                        <Table2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                                        <div className="min-w-0 flex-1">
                                          {/* 表名 + 备注：没有备注显示 - */}
                                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0">
                                            <span className="font-mono text-[12.5px] font-medium text-slate-800">{t.name}</span>
                                            <span className="truncate text-[11.5px] text-slate-500">{t.comment || "-"}</span>
                                          </div>
                                          {t.displayName && t.displayName !== t.name && (
                                            <p className="truncate text-[11px] text-slate-400">{t.displayName}</p>
                                          )}
                                        </div>
                                        <span className="num mt-0.5 shrink-0 text-[11px] text-slate-400">{t.columns} 字段</span>
                                        {t.sensitive > 0 && (
                                          <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" aria-label={`${t.sensitive} 个敏感字段`} />
                                        )}
                                        {!t.configured && (
                                          <span className="badge-amber mt-0.5 shrink-0" title="尚未配置中文名/时间维度/业务域">
                                            待配置
                                          </span>
                                        )}
                                        {t.inSemantic && <span className="badge-slate mt-0.5 shrink-0" title="已纳入问数召回">问数</span>}
                                        {t.metrics > 0 && (
                                          <span className="badge-blue mt-0.5 shrink-0" title="引用的业务口径数">
                                            {t.metrics}
                                          </span>
                                        )}
                                        <Eye className="mt-0.5 h-3 w-3 shrink-0 text-slate-300" />
                                      </Link>
                                    </li>
                                  ))}
                              </ul>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
        )
      )}

      {!kw && (
        <p className="mt-2 px-1 text-[11.5px] text-slate-500">
          「待配置」表示该表还没有中文名、时间维度、业务域等元数据；点表名进入详情页维护。
        </p>
      )}

      {formOpen && <NewSourceModal onClose={() => setFormOpen(false)} />}
      {libModal && (
        <AddLibraryModal
          source={libModal}
          onClose={() => setLibModal(null)}
          onAdded={() => router.refresh()}
        />
      )}
    </div>
  );
}

/** 新增数据源：支持先测试连接，创建后自动扫描元数据（不画像） */
function NewSourceModal({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [form, setForm] = useState({
    name: "",
    type: "clickhouse" as DatasourceType,
    host: "",
    port: 8123,
    database: "",
    username: "",
    password: "",
    ssl: false,
    description: "",
    defaultSchema: "",
  });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; latencyMs?: number } | null>(null);
  const meta = DATASOURCE_META[form.type];

  /** 连接测试：不落库，直接探测源端 */
  async function testConnection() {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await api<{ ok: boolean; message: string; latencyMs: number }>("/api/datasources/test", {
        method: "POST",
        body: JSON.stringify({ ...form, port: form.port || meta.defaultPort }),
      });
      setTestResult(r);
    } catch (e) {
      setTestResult({ ok: false, message: (e as Error).message });
    } finally {
      setTesting(false);
    }
  }

  async function create() {
    setSaving(true);
    try {
      const r = await api<{ id: string; warning?: string }>("/api/datasources", {
        method: "POST",
        body: JSON.stringify({ ...form, port: form.port || meta.defaultPort }),
      });
      if (r.warning) {
        toast.push({ kind: "warning", title: "已创建，但连接未通过", description: r.warning });
      } else {
        toast.push({ kind: "success", title: "数据源已创建", description: "正在扫描表结构…" });
        await api("/api/scan", { method: "POST", body: JSON.stringify({ datasourceId: r.id, profile: false }) });
        toast.push({ kind: "success", title: "扫描完成", description: "展开数据源即可看到库与表" });
      }
      router.refresh();
      onClose();
    } catch (e) {
      toast.push({ kind: "error", title: "创建失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center overflow-y-auto p-4 sm:p-8">
      <div className="fixed inset-0 bg-slate-900/40" onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal="true" className="relative z-10 my-auto w-full max-w-xl rounded-2xl bg-white shadow-pop">
        <div className="border-b border-slate-200 px-5 py-4">
          <h2 className="text-[15px] font-semibold text-slate-900">新增数据源</h2>
          <p className="mt-0.5 text-[12px] text-slate-500">{meta.note}</p>
        </div>
        <div className="grid grid-cols-1 gap-3.5 px-5 py-4 sm:grid-cols-2">
          <label className="block sm:col-span-2">
            <span className="label">名称</span>
            <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label className="block">
            <span className="label">类型</span>
            <select
              className="select w-full"
              value={form.type}
              onChange={(e) => {
                const t = e.target.value as DatasourceType;
                setForm({ ...form, type: t, port: DATASOURCE_META[t].defaultPort });
              }}
            >
              {Object.entries(DATASOURCE_META).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">端口</span>
            <input className="input num" type="number" value={form.port} onChange={(e) => setForm({ ...form, port: Number(e.target.value) })} />
          </label>
          <label className="block sm:col-span-2">
            <span className="label">{form.type === "sqlite" ? "数据库文件路径" : "主机地址"}</span>
            <input className="input font-mono" value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder={form.type === "sqlite" ? "/data/x.db" : "10.0.0.12"} />
          </label>
          <label className="block">
            <span className="label">用户名</span>
            <input className="input font-mono" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
          </label>
          <label className="block">
            <span className="label">密码</span>
            <input className="input" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          </label>
          {form.type !== "sqlite" && (
            <label className="block sm:col-span-2">
              <span className="label">{form.type === "clickhouse" ? "默认库（可留空，稍后按需添加）" : "数据库 / 库名"}</span>
              <input className="input font-mono" value={form.database} onChange={(e) => setForm({ ...form, database: e.target.value })} />
            </label>
          )}
          {form.type === "postgresql" && (
            <label className="block sm:col-span-2">
              <span className="label">默认 Schema（可留空，默认 public）</span>
              <input className="input font-mono" value={form.defaultSchema} onChange={(e) => setForm({ ...form, defaultSchema: e.target.value })} />
            </label>
          )}
          {form.type !== "sqlite" && (
            <label className="flex items-center gap-2 sm:col-span-2">
              <input type="checkbox" checked={form.ssl} onChange={(e) => setForm({ ...form, ssl: e.target.checked })} className="h-3.5 w-3.5 accent-brand-800" />
              <span className="text-[12.5px] text-slate-600">使用 SSL/TLS 连接</span>
            </label>
          )}
        </div>
        {testResult && (
          <div
            role="status"
            className={cn(
              "mx-5 mb-1 flex items-start gap-2 rounded-lg px-3 py-2 text-[12px]",
              testResult.ok ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700",
            )}
          >
            {testResult.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0" />}
            <span className="break-all">
              {testResult.ok ? `连接成功${testResult.latencyMs != null ? `（${testResult.latencyMs}ms）` : ""}：${testResult.message}` : testResult.message}
            </span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-5 py-3">
          <button type="button" className="btn-secondary" onClick={testConnection} disabled={testing || !form.host}>
            {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
            测试连接
          </button>
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" onClick={onClose}>
              取消
            </button>
            <button type="button" className="btn-primary" onClick={create} disabled={saving || !form.name || !form.host}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              创建并扫描
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

void Pencil;

/**
 * 新增数据库 / Schema：
 * 列出源端所有库，勾选后纳管（只扫描该库的表结构入库）。
 */
function AddLibraryModal({
  source,
  onClose,
  onAdded,
}: {
  source: Source;
  onClose: () => void;
  onAdded: () => void;
}) {
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [remote, setRemote] = useState<{ library: string; tables?: number; managed: boolean }[]>([]);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const r = await api<{ libraries: { library: string; tables?: number; managed: boolean }[]; error: string }>(
        `/api/datasources/libraries?id=${source.id}`,
      );
      setRemote(r.libraries);
      setError(r.error);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function add(library: string) {
    setAdding(library);
    try {
      const r = await api<{ tablesFound: number; tablesAdded: number; chartsInvalidated?: number }>("/api/datasources/libraries", {
        method: "POST",
        body: JSON.stringify({ id: source.id, library }),
      });
      toast.push({
        kind: "success",
        title: `已添加 ${library}`,
        description: `扫描到 ${r.tablesFound} 张表，新增 ${r.tablesAdded}${r.chartsInvalidated ? `，看板失效 ${r.chartsInvalidated} 张` : ""}`,
      });
      await load();
      onAdded();
    } catch (e) {
      toast.push({ kind: "error", title: "添加失败", description: (e as Error).message });
    } finally {
      setAdding(null);
    }
  }

  async function remove(library: string) {
    if (!confirm(`从平台移除「${library}」？只删除平台内的目录记录，不会影响源库数据。`)) return;
    setRemoving(library);
    try {
      await api(`/api/datasources/libraries?id=${source.id}&library=${encodeURIComponent(library)}`, { method: "DELETE" });
      toast.push({ kind: "success", title: `已移除 ${library}` });
      await load();
      onAdded();
    } catch (e) {
      toast.push({ kind: "error", title: "移除失败", description: (e as Error).message });
    } finally {
      setRemoving(null);
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center overflow-y-auto p-4 sm:p-8">
      <div className="fixed inset-0 bg-slate-900/40" onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal="true" className="relative z-10 my-auto w-full max-w-lg rounded-2xl bg-white shadow-pop">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-[15px] font-semibold text-slate-900">数据库 / Schema · {source.name}</h2>
            <p className="mt-0.5 text-[12px] text-slate-500">勾选后纳管该库，扫描会读取其中的表结构；不会改动源库。</p>
          </div>
          <button type="button" onClick={onClose} className="btn-ghost btn-sm px-1.5" aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="max-h-[55vh] overflow-y-auto px-2 py-2">
          {loading ? (
            <p className="flex items-center justify-center gap-2 py-8 text-[12.5px] text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              正在读取源端库列表…
            </p>
          ) : error ? (
            <div className="mx-3 my-3 rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-700">
              读取库列表失败：{error}
            </div>
          ) : remote.length === 0 ? (
            <p className="py-8 text-center text-[12.5px] text-slate-400">源端没有可用的库</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {remote.map((lib) => (
                <li key={lib.library} className="flex items-center gap-2 px-3 py-2.5">
                  <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-slate-800">{lib.library}</span>
                  {lib.tables != null && <span className="num shrink-0 text-[11px] text-slate-400">{lib.tables} 表</span>}
                  {lib.managed ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="badge-green">已纳管</span>
                      <button
                        type="button"
                        className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50"
                        onClick={() => remove(lib.library)}
                        disabled={removing === lib.library}
                        aria-label={`移除 ${lib.library}`}
                        title="从平台移除"
                      >
                        {removing === lib.library ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn-secondary btn-sm shrink-0"
                      onClick={() => add(lib.library)}
                      disabled={adding !== null}
                    >
                      {adding === lib.library ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                      添加
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-200 px-5 py-3">
          <span className="text-[11.5px] text-slate-500">
            已纳管 {remote.filter((r) => r.managed).length} / {remote.length} 个库
          </span>
          <button type="button" className="btn-secondary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
