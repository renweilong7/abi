"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Plus,
  Database,
  Plug,
  Loader2,
  CheckCircle2,
  XCircle,
  ChevronRight,
  Trash2,
  Pencil,
  Activity,
  ScanSearch,
  Table2,
} from "lucide-react";
import { PageHeader, EmptyState } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Switch, Select } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatNumber, formatRelative, formatDateTime } from "@/lib/utils";
import { DATASOURCE_META, type DatasourceType } from "@/server/validation";
import { useEffect } from "react";

type Source = {
  id: string;
  name: string;
  type: string;
  description: string;
  status: string;
  statusMessage: string;
  lastTestedAt: number | null;
  lastScanAt: number | null;
  host: string;
  port: number;
  database: string;
  username: string;
  ssl: boolean;
  defaultSchema: string;
  defaultScopeId: string | null;
  tables: number;
  columns: number;
};

type Run = {
  id: string;
  datasourceId: string;
  status: string;
  mode: string;
  tablesFound: number;
  tablesAdded: number;
  profiledTables: number;
  message: string;
  startedAt: number;
  finishedAt: number | null;
  log: string[];
};

const EMPTY = {
  name: "",
  type: "mysql" as DatasourceType,
  description: "",
  host: "localhost",
  port: 3306,
  database: "",
  username: "",
  password: "",
  ssl: false,
  defaultSchema: "",
  defaultScopeId: null as string | null,
};

export function SourcesPage({
  sources,
  runs,
  canWrite,
  canScan,
}: {
  sources: Source[];
  runs: Run[];
  canWrite: boolean;
  canScan: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [editing, setEditing] = useState<Source | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [scanning, setScanning] = useState<{ id: string; message: string } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  async function testConnection(id: string) {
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
    setScanning({ id, message: profile ? "扫描表结构并画像字段…" : "扫描表结构…" });
    const r = await runScan(id, profile);
    setScanning(null);
    if (r.ok) {
      toast.push({ kind: "success", title: "扫描完成", description: describeScan(r.result) });
      router.refresh();
    } else {
      toast.push({ kind: "error", title: "扫描失败", description: r.error });
    }
  }

  /** 新建数据源后自动执行「扫描元数据」（不画像，避免对源库做大表采样） */
  async function autoScanCreated(id: string) {
    setScanning({ id, message: "已创建，正在扫描表结构…" });
    const r = await runScan(id, false);
    setScanning(null);
    if (r.ok) {
      toast.push({
        kind: "success",
        title: "创建并扫描完成",
        description: `${describeScan(r.result)}。需要空值率/基数等画像时，可点「扫描并画像」。`,
      });
    } else {
      toast.push({
        kind: "warning",
        title: "数据源已创建，但自动扫描失败",
        description: `${r.error}。可在列表中点「扫描元数据」重试。`,
      });
    }
    router.refresh();
  }

  async function remove(id: string, name: string) {
    if (!confirm(`确认删除数据源「${name}」？已扫描的目录与授权将一并移除。`)) return;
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
        description="接入 MySQL / PostgreSQL / ClickHouse / SQLite，扫描即生成数据目录；所有平台的查询都以只读方式访问。"
        actions={
          canWrite && (
            <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" />
              新增数据源
            </button>
          )
        }
      />

      {sources.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Database className="h-5 w-5" />}
            title="还没有接入任何数据源"
            description="先登记一个业务库，扫描后即可在「数据目录」中维护业务术语、业务口径与权限。"
            action={
              canWrite && (
                <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
                  <Plus className="h-4 w-4" />
                  新增数据源
                </button>
              )
            }
          />
        </div>
      ) : (
        <div className="space-y-3">
          {sources.map((s) => {
            const meta = DATASOURCE_META[s.type as DatasourceType];
            const isScanning = scanning?.id === s.id;
            const sourceRuns = runs.filter((r) => r.datasourceId === s.id);
            const open = expanded === s.id;
            return (
              <section key={s.id} className="card overflow-hidden">
                <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-start gap-3">
                    <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
                      <Database className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link href={`/sources/${s.id}`} className="text-[14px] font-semibold text-slate-900 hover:text-brand-700">
                          {s.name}
                        </Link>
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
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[11.5px] text-slate-500">
                        {s.type === "sqlite" ? s.host : `${s.host}:${s.port}${s.database ? ` / ${s.database}` : ""}`}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-slate-500">
                        <span className="inline-flex items-center gap-1">
                          <Table2 className="h-3 w-3" />
                          {formatNumber(s.tables)} 表 · {formatNumber(s.columns)} 字段
                        </span>
                        <span>最近扫描 {formatRelative(s.lastScanAt)}</span>
                        <span>最近测试 {formatRelative(s.lastTestedAt)}</span>
                      </div>
                      {s.status === "error" && s.statusMessage && (
                        <p className="mt-1 line-clamp-2 text-[11.5px] text-red-600">{s.statusMessage}</p>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <button type="button" className="btn-secondary btn-sm" onClick={() => testConnection(s.id)} disabled={busy === s.id}>
                      {busy === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />}
                      测试连接
                    </button>
                    {canScan && (
                      <>
                        <button type="button" className="btn-secondary btn-sm" onClick={() => scan(s.id, false)} disabled={isScanning}>
                          {isScanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                          扫描元数据
                        </button>
                        <button type="button" className="btn-secondary btn-sm" onClick={() => scan(s.id, true)} disabled={isScanning} title="扫描并采样画像（空值率、基数、样例值）">
                          {isScanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Activity className="h-3.5 w-3.5" />}
                          扫描并画像
                        </button>
                      </>
                    )}
                    {canWrite && (
                      <>
                        <button type="button" className="btn-ghost btn-sm px-2" onClick={() => setEditing(s)} aria-label="编辑">
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button type="button" className="btn-ghost btn-sm px-2 text-red-600 hover:bg-red-50" onClick={() => remove(s.id, s.name)} aria-label="删除">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {isScanning && (
                  <div className="border-t border-slate-100 bg-brand-50/40 px-4 py-2 text-[12px] text-brand-800">
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      {scanning.message} 大表扫描可能需要几十秒，请勿关闭页面
                    </span>
                  </div>
                )}

                {sourceRuns.length > 0 && (
                  <div className="border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setExpanded(open ? null : s.id)}
                      className="flex w-full items-center gap-1.5 px-4 py-2 text-[12px] text-slate-500 hover:bg-slate-50"
                    >
                      <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} />
                      扫描记录（{sourceRuns.length}）
                    </button>
                    {open && (
                      <ul className="max-h-64 overflow-y-auto border-t border-slate-100 bg-slate-50/50 px-4 py-2">
                        {sourceRuns.map((r) => (
                          <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-1 text-[11.5px]">
                            <span className={r.status === "success" ? "text-emerald-600" : r.status === "failed" ? "text-red-600" : "text-amber-600"}>
                              {r.status === "success" ? "成功" : r.status === "failed" ? "失败" : "进行中"}
                            </span>
                            <span className="text-slate-500">{formatDateTime(r.startedAt)}</span>
                            <span className="text-slate-600">
                              {r.mode === "profile" ? "扫描+画像" : "扫描"} · {r.tablesFound} 表 / 新增 {r.tablesAdded} · 画像 {r.profiledTables}
                            </span>
                            {r.message && r.status !== "success" && <span className="text-red-600">{r.message}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <SourceForm
        open={creating || Boolean(editing)}
        initial={editing}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
        onSaved={(created) => {
          setCreating(false);
          setEditing(null);
          router.refresh();
          // 「创建并扫描」：创建成功后立即建档，避免用户再点一次
          if (created?.id && created.scannable) {
            void autoScanCreated(created.id);
          }
        }}
      />
    </div>
  );
}

type ScanOutcome = { ok: true; result: ScanResult } | { ok: false; error: string };
type ScanResult = {
  tablesFound: number;
  tablesAdded: number;
  profiledTables: number;
  chartsInvalidated?: number;
  durationMs: number;
};

/** 统一的扫描调用，供列表按钮与「创建并扫描」复用 */
async function runScan(id: string, profile: boolean): Promise<ScanOutcome> {
  try {
    const result = await api<ScanResult>("/api/scan", {
      method: "POST",
      body: JSON.stringify({ datasourceId: id, profile }),
    });
    return { ok: true, result };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

function describeScan(r: ScanResult) {
  return `发现 ${r.tablesFound} 张表，新增 ${r.tablesAdded}，画像 ${r.profiledTables} 张${r.chartsInvalidated ? `，看板失效 ${r.chartsInvalidated} 张` : ""}，耗时 ${(r.durationMs / 1000).toFixed(1)}s`;
}

function SourceForm({
  open,
  initial,
  onClose,
  onSaved,
}: {
  open: boolean;
  initial: Source | null;
  onClose: () => void;
  onSaved: (created?: { id: string; scannable: boolean }) => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // 弹窗打开时同步表单
  useEffect(() => {
    if (!open) return;
    setForm(
      initial
        ? {
            name: initial.name,
            type: initial.type as DatasourceType,
            description: initial.description,
            host: initial.host,
            port: initial.port,
            database: initial.database,
            username: initial.username,
            password: "",
            ssl: initial.ssl,
            defaultSchema: initial.defaultSchema,
            defaultScopeId: initial.defaultScopeId,
          }
        : EMPTY,
    );
    setTestResult(null);
  }, [open, initial]);

  const meta = DATASOURCE_META[form.type];

  function set<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function test() {
    setTesting(true);
    setTestResult(null);
    try {
      const payload = { ...form, port: form.port || meta.defaultPort };
      if (initial) {
        const r = await api<{ ok: boolean; message: string }>("/api/datasources", {
          method: "PATCH",
          body: JSON.stringify({ id: initial.id, test: true, password: form.password }),
        });
        setTestResult(r);
      } else {
        const r = await api<{ ok: boolean; message: string }>("/api/datasources/test", { method: "POST", body: JSON.stringify(payload) });
        setTestResult(r);
      }
    } catch (e) {
      setTestResult({ ok: false, message: (e as Error).message });
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    setSaving(true);
    try {
      const payload = { ...form, port: form.port || meta.defaultPort };
      if (initial) {
        await api("/api/datasources", { method: "PATCH", body: JSON.stringify({ id: initial.id, ...payload }) });
        toast.push({ kind: "success", title: "已保存" });
        onSaved();
      } else {
        const r = await api<{ id: string; warning?: string }>("/api/datasources", { method: "POST", body: JSON.stringify(payload) });
        if (r.warning) {
          // 连接不通时不自动扫描，避免无意义的长耗时失败
          toast.push({ kind: "warning", title: "数据源已创建，但连接未通过", description: r.warning });
          onSaved({ id: r.id, scannable: false });
        } else {
          toast.push({ kind: "success", title: "数据源已创建", description: "正在扫描表结构…" });
          onSaved({ id: r.id, scannable: true });
        }
      }
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const isSqlite = form.type === "sqlite";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={initial ? `编辑数据源 · ${initial.name}` : "新增数据源"}
      description="密码使用 AES-256-GCM 加密存储，不会以明文出现在任何接口响应中。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={test} disabled={testing || !form.host}>
            {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plug className="h-4 w-4" />}
            测试连接
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.name}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {initial ? "保存" : "创建并扫描"}
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="名称" required>
          <input className="input" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="例如：生产-订单库" />
        </Field>
        <Field label="类型" required>
          <Select
            value={form.type}
            onChange={(v) => {
              const t = v as DatasourceType;
              setForm((f) => ({ ...f, type: t, port: DATASOURCE_META[t].defaultPort }));
            }}
            options={Object.entries(DATASOURCE_META).map(([k, v]) => ({ value: k, label: v.label }))}
          />
        </Field>
        <Field label={isSqlite ? "数据库文件路径" : "主机地址"} required className="sm:col-span-2">
          <input
            className="input font-mono"
            value={form.host}
            onChange={(e) => set("host", e.target.value)}
            placeholder={isSqlite ? "/data/orders.db 或 file:/data/orders.db" : "10.0.0.12"}
          />
        </Field>
        {!isSqlite && (
          <>
            <Field label="端口">
              <input className="input num" type="number" value={form.port} onChange={(e) => set("port", Number(e.target.value))} />
            </Field>
            <Field label="数据库 / 库名">
              <input className="input font-mono" value={form.database} onChange={(e) => set("database", e.target.value)} placeholder="orders" />
            </Field>
            <Field label="用户名">
              <input className="input font-mono" value={form.username} onChange={(e) => set("username", e.target.value)} autoComplete="off" />
            </Field>
            <Field label={initial ? "密码（留空则不修改）" : "密码"}>
              <input
                className="input"
                type="password"
                value={form.password}
                onChange={(e) => set("password", e.target.value)}
                autoComplete="new-password"
                placeholder={initial ? "••••••" : ""}
              />
            </Field>
            {form.type === "postgresql" && (
              <Field label="默认 Schema" hint="留空为 public">
                <input className="input font-mono" value={form.defaultSchema} onChange={(e) => set("defaultSchema", e.target.value)} />
              </Field>
            )}
            <div className="flex items-end pb-1">
              <Switch checked={form.ssl} onChange={(v) => set("ssl", v)} label="使用 SSL/TLS" />
            </div>
          </>
        )}
        <Field label="描述" className="sm:col-span-2">
          <input className="input" value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="用途、负责人等" />
        </Field>
      </div>

      <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-[11.5px] leading-relaxed text-slate-500">
        <span className="font-medium text-slate-600">{meta.label}：</span>
        {meta.note}
      </div>

      {testResult && (
        <div
          className={cn(
            "mt-3 flex items-start gap-2 rounded-lg px-3 py-2 text-[12px]",
            testResult.ok ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700",
          )}
          role="status"
        >
          {testResult.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0" />}
          <span className="break-all">{testResult.message}</span>
        </div>
      )}
    </Modal>
  );
}
