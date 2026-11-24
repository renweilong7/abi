"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Plus,
  ShieldCheck,
  Play,
  Loader2,
  Trash2,
  CheckCircle2,
  XCircle,
  Clock,
  Code2,
  Save,
  Pencil,
} from "lucide-react";
import { PageHeader, EmptyState, ProgressBar } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatDateTime, formatRelative } from "@/lib/utils";

type Rule = {
  id: string;
  name: string;
  datasourceId: string;
  datasourceName: string;
  schemaName: string;
  tableName: string;
  columnName: string;
  dimension: string;
  type: string;
  threshold: number;
  expression: string;
  severity: string;
  enabled: boolean;
  schedule: string;
  lastResult: { status: string; metricValue: number | null; message: string; runAt: number; durationMs: number; sql: string } | null;
};

const DIMENSION_LABEL: Record<string, string> = {
  completeness: "完整性",
  uniqueness: "唯一性",
  validity: "有效性",
  timeliness: "及时性",
  accuracy: "准确性",
};

const TYPE_LABEL: Record<string, string> = {
  not_null: "非空率",
  unique: "唯一性",
  range: "取值范围",
  enum: "枚举值",
  regex: "正则格式",
  freshness: "数据新鲜度",
  row_count: "行数下限",
  custom: "自定义条件",
};

const SEVERITY: Record<string, { label: string; tone: "red" | "amber" | "slate" }> = {
  high: { label: "高", tone: "red" },
  medium: { label: "中", tone: "amber" },
  low: { label: "低", tone: "slate" },
};

const EMPTY = {
  name: "",
  datasourceId: "",
  schemaName: "",
  tableName: "",
  columnName: "",
  dimension: "completeness",
  type: "not_null",
  threshold: 0,
  expression: "",
  severity: "medium",
  enabled: true,
  schedule: "daily",
};

export function QualityPage({
  items,
  history,
  sources,
  canWrite,
}: {
  items: Rule[];
  history: { id: string; ruleId: string; status: string; message: string; runAt: number; ruleName: string }[];
  sources: { id: string; name: string }[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [running, setRunning] = useState<string | "all" | null>(null);
  const [editing, setEditing] = useState<Rule | null>(null);
  const [creating, setCreating] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const summary = useMemo(() => {
    const byDim: Record<string, { total: number; pass: number; fail: number; none: number }> = {};
    for (const r of items) {
      const d = (byDim[r.dimension] ??= { total: 0, pass: 0, fail: 0, none: 0 });
      d.total++;
      if (!r.lastResult) d.none++;
      else if (r.lastResult.status === "pass") d.pass++;
      else d.fail++;
    }
    const scored = items.filter((r) => r.lastResult);
    const pass = scored.filter((r) => r.lastResult!.status === "pass").length;
    return { byDim, scored: scored.length, pass, score: scored.length ? Math.round((pass / scored.length) * 100) : 0 };
  }, [items]);

  async function run(id?: string) {
    setRunning(id ?? "all");
    try {
      const r = await api<{ results: { status: string }[] }>("/api/quality", {
        method: "POST",
        body: JSON.stringify(id ? { action: "run", id } : { action: "run", runAll: true }),
      });
      const failed = r.results.filter((x) => x.status !== "pass").length;
      toast.push({
        kind: failed ? "warning" : "success",
        title: `执行完成：${r.results.length} 条规则`,
        description: failed ? `${failed} 条未通过` : "全部通过",
      });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "执行失败", description: (e as Error).message });
    } finally {
      setRunning(null);
    }
  }

  async function toggle(r: Rule) {
    try {
      await api("/api/quality", { method: "PATCH", body: JSON.stringify({ id: r.id, enabled: !r.enabled }) });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    }
  }

  async function remove(r: Rule) {
    if (!confirm(`删除规则「${r.name}」？`)) return;
    try {
      await api(`/api/quality?id=${r.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <div>
      <PageHeader
        title="数据质量"
        description="按完整性、唯一性、有效性、及时性、准确性五个维度监控关键表与字段，规则直接在源库执行。"
        actions={
          <>
            {canWrite && (
              <button type="button" className="btn-secondary" onClick={() => run()} disabled={running !== null}>
                {running === "all" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                全部执行
              </button>
            )}
            {canWrite && (
              <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
                <Plus className="h-4 w-4" />
                新增规则
              </button>
            )}
          </>
        }
      />

      {/* 概览 */}
      <div className="mb-4 grid grid-cols-1 gap-3 lg:grid-cols-[280px_1fr]">
        <div className="card px-4 py-3.5">
          <p className="text-[12px] text-slate-500">质量得分</p>
          <p className="num mt-1 text-[28px] font-semibold leading-none text-slate-900">{summary.scored ? summary.score : "—"}</p>
          <div className="mt-2.5">
            <ProgressBar value={summary.score} tone={summary.score >= 90 ? "green" : summary.score >= 70 ? "amber" : "red"} />
          </div>
          <p className="mt-2 text-[11.5px] text-slate-500">
            {summary.pass} / {summary.scored} 条规则通过，{items.length - summary.scored} 条尚未执行
          </p>
        </div>
        <div className="card grid grid-cols-2 divide-x divide-slate-100 sm:grid-cols-5 sm:divide-y-0">
          {Object.entries(DIMENSION_LABEL).map(([k, label]) => {
            const d = summary.byDim[k] ?? { total: 0, pass: 0, fail: 0, none: 0 };
            return (
              <div key={k} className="px-3 py-3">
                <p className="text-[11.5px] text-slate-500">{label}</p>
                <p className="num mt-1 text-[18px] font-semibold leading-none text-slate-900">
                  {d.total - d.none > 0 ? `${d.pass}/${d.total - d.none}` : "—"}
                </p>
                <p className="mt-1 text-[11px]">
                  {d.fail > 0 ? (
                    <span className="text-red-600">{d.fail} 条未通过</span>
                  ) : d.total - d.none > 0 ? (
                    <span className="text-emerald-600">全部通过</span>
                  ) : d.total ? (
                    <span className="text-slate-400">未执行</span>
                  ) : (
                    <span className="text-slate-400">无规则</span>
                  )}
                </p>
              </div>
            );
          })}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<ShieldCheck className="h-5 w-5" />}
            title="还没有质量规则"
            description="为关键表的金额、主键、状态字段建立非空、唯一、枚举等规则，问数前就能发现数据问题。"
            action={canWrite && <button type="button" className="btn-primary" onClick={() => setCreating(true)}>新增规则</button>}
          />
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>规则</th>
                <th>对象</th>
                <th>维度 / 类型</th>
                <th>阈值</th>
                <th>最近结果</th>
                <th>严重度</th>
                {canWrite && <th />}
              </tr>
            </thead>
            <tbody>
              {items.map((r) => {
                const sev = SEVERITY[r.severity] ?? SEVERITY.medium;
                const res = r.lastResult;
                const obj = [r.schemaName && r.schemaName !== "main" ? r.schemaName : "", r.tableName, r.columnName].filter(Boolean).join(".");
                return (
                  <Fragment key={r.id}>
                    <tr className={cn(!r.enabled && "opacity-60")}>
                      <td>
                        <p className="font-medium text-slate-900">{r.name}</p>
                        <p className="text-[11px] text-slate-400">
                          {r.datasourceName} · {r.schedule === "manual" ? "手动" : r.schedule === "hourly" ? "每小时" : r.schedule === "weekly" ? "每周" : "每日"}
                        </p>
                      </td>
                      <td className="font-mono text-[11.5px] text-slate-600">{obj}</td>
                      <td>
                        <p className="text-[12px] text-slate-700">{DIMENSION_LABEL[r.dimension] ?? r.dimension}</p>
                        <p className="text-[11px] text-slate-400">{TYPE_LABEL[r.type] ?? r.type}</p>
                      </td>
                      <td className="num text-slate-600">{r.threshold}</td>
                      <td>
                        {res ? (
                          <button type="button" className="text-left" onClick={() => setExpanded(expanded === r.id ? null : r.id)}>
                            <span className={cn("inline-flex items-center gap-1 text-[12px] font-medium", res.status === "pass" ? "text-emerald-600" : "text-red-600")}>
                              {res.status === "pass" ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                              {res.status === "pass" ? "通过" : res.status === "error" ? "错误" : "未通过"}
                            </span>
                            <p className="max-w-[240px] truncate text-[11.5px] text-slate-500">{res.message}</p>
                            <p className="text-[11px] text-slate-400">{formatRelative(res.runAt)}</p>
                          </button>
                        ) : (
                          <span className="text-[12px] text-slate-400">未执行</span>
                        )}
                      </td>
                      <td>
                        <span className={sev.tone === "red" ? "badge-red" : sev.tone === "amber" ? "badge-amber" : "badge-slate"}>{sev.label}</span>
                      </td>
                      {canWrite && (
                        <td>
                          <div className="flex items-center justify-end gap-1">
                            <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => run(r.id)} disabled={running !== null} aria-label="执行">
                              {running === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                            </button>
                            <Switch checked={r.enabled} onChange={() => toggle(r)} />
                            <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setEditing(r)} aria-label="编辑">
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50" onClick={() => remove(r)} aria-label="删除">
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                    {expanded === r.id && res && (
                      <tr>
                        <td colSpan={canWrite ? 7 : 6} className="bg-slate-50">
                          <div className="space-y-2 py-1">
                            <p className="text-[12px] text-slate-700">{res.message}</p>
                            <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
                              <div className="flex items-center gap-1.5 border-b border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] text-slate-500">
                                <Code2 className="h-3 w-3" />
                                执行的校验 SQL · 耗时 {res.durationMs}ms
                              </div>
                              <pre className="overflow-x-auto px-3 py-2 font-mono text-[11px] text-slate-800">{res.sql}</pre>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {history.length > 0 && (
        <section className="card mt-4">
          <div className="card-header">
            <h2 className="card-title">最近执行记录</h2>
            <span className="inline-flex items-center gap-1 text-[11.5px] text-slate-400">
              <Clock className="h-3.5 w-3.5" />
              最多显示 60 条
            </span>
          </div>
          <ul className="divide-y divide-slate-100">
            {history.map((h) => (
              <li key={h.id} className="flex items-center gap-2.5 px-4 py-2 text-[12px]">
                <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", h.status === "pass" ? "bg-emerald-500" : "bg-red-500")} />
                <span className="w-40 shrink-0 truncate font-medium text-slate-700">{h.ruleName}</span>
                <span className="min-w-0 flex-1 truncate text-slate-500">{h.message}</span>
                <span className="shrink-0 text-[11px] text-slate-400">{formatDateTime(h.runAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <RuleModal
        open={creating || Boolean(editing)}
        rule={editing}
        sources={sources}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
        onSaved={() => {
          setCreating(false);
          setEditing(null);
          router.refresh();
        }}
      />
    </div>
  );
}

function RuleModal({
  open,
  rule,
  sources,
  onClose,
  onSaved,
}: {
  open: boolean;
  rule: Rule | null;
  sources: { id: string; name: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState(EMPTY);
  const [tables, setTables] = useState<{ name: string; displayName: string }[]>([]);
  const [cols, setCols] = useState<{ name: string; dataType: string }[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      rule
        ? {
            name: rule.name,
            datasourceId: rule.datasourceId,
            schemaName: rule.schemaName,
            tableName: rule.tableName,
            columnName: rule.columnName,
            dimension: rule.dimension,
            type: rule.type,
            threshold: rule.threshold,
            expression: rule.expression,
            severity: rule.severity,
            enabled: rule.enabled,
            schedule: rule.schedule,
          }
        : { ...EMPTY, datasourceId: sources[0]?.id ?? "" },
    );
  }, [open, rule, sources]);

  useEffect(() => {
    if (!open || !form.datasourceId) return;
    api<{ name: string; displayName: string }[]>(`/api/lookup?datasourceId=${form.datasourceId}`)
      .then(setTables)
      .catch(() => setTables([]));
  }, [open, form.datasourceId]);

  useEffect(() => {
    if (!open || !form.datasourceId || !form.tableName) {
      setCols([]);
      return;
    }
    api<{ name: string; dataType: string }[]>(`/api/lookup?q=${encodeURIComponent(form.tableName)}`)
      .then(async (list) => {
        const t = list.find((x) => x.name === form.tableName);
        if (!t) return setCols([]);
        const r = await api<{ name: string; dataType: string }[]>(`/api/lookup?objectId=${(t as unknown as { id: string }).id}`);
        setCols(r);
      })
      .catch(() => setCols([]));
  }, [open, form.datasourceId, form.tableName]);

  const needsColumn = !["row_count", "freshness", "custom"].includes(form.type);

  async function save() {
    setSaving(true);
    try {
      if (rule) await api("/api/quality", { method: "PATCH", body: JSON.stringify({ id: rule.id, ...form }) });
      else await api("/api/quality", { method: "POST", body: JSON.stringify(form) });
      toast.push({ kind: "success", title: rule ? "规则已更新" : "规则已创建", description: "可点击「执行」立即校验" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const hint: Record<string, string> = {
    not_null: "阈值 = 允许的最大空值率（%）",
    unique: "阈值 = 允许的最大重复率（%）",
    range: "表达式填 min,max；阈值 = 允许的越界占比（%）",
    enum: "表达式填合法值，逗号分隔；阈值 = 允许的非法占比（%）",
    regex: "表达式填正则；阈值 = 允许的不匹配占比（%）",
    freshness: "阈值 = 允许的最大延迟（小时），使用时间字段的最大值",
    row_count: "阈值 = 期望的最小行数",
    custom: "表达式填 WHERE 条件，统计不满足的异常行数；阈值 = 允许的最大行数",
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={rule ? `编辑质量规则 · ${rule.name}` : "新增质量规则"}
      description="规则会编译成只读 SQL 在源库执行，不会修改数据。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.name || !form.tableName}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="规则名称" required className="sm:col-span-2">
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="订单金额非空" />
        </Field>
        <Field label="数据源">
          <Select
            value={form.datasourceId}
            onChange={(v) => setForm({ ...form, datasourceId: v, tableName: "", columnName: "" })}
            options={sources.map((s) => ({ value: s.id, label: s.name }))}
            disabled={Boolean(rule)}
          />
        </Field>
        <Field label="表" required>
          <Select
            value={form.tableName}
            onChange={(v) => setForm({ ...form, tableName: v, columnName: "" })}
            searchable
            placeholder="选择表"
            options={tables.map((t) => ({ value: t.name, label: t.displayName || t.name, hint: t.name }))}
            disabled={Boolean(rule)}
          />
        </Field>
        {needsColumn && (
          <Field label="字段">
            <Select
              value={form.columnName}
              onChange={(v) => setForm({ ...form, columnName: v })}
              searchable
              placeholder="选择字段"
              options={cols.map((c) => ({ value: c.name, label: c.name, hint: c.dataType }))}
            />
          </Field>
        )}
        <Field label="维度">
          <Select
            value={form.dimension}
            onChange={(v) => setForm({ ...form, dimension: v })}
            options={Object.entries(DIMENSION_LABEL).map(([k, v]) => ({ value: k, label: v }))}
          />
        </Field>
        <Field label="规则类型">
          <Select
            value={form.type}
            onChange={(v) => setForm({ ...form, type: v })}
            options={Object.entries(TYPE_LABEL).map(([k, v]) => ({ value: k, label: v }))}
          />
        </Field>
        <Field label="阈值" hint={hint[form.type]}>
          <input className="input num" type="number" step="0.01" value={form.threshold} onChange={(e) => setForm({ ...form, threshold: Number(e.target.value) })} />
        </Field>
        {["range", "enum", "regex", "custom"].includes(form.type) && (
          <Field label="表达式" className="sm:col-span-2">
            <input className="input font-mono" value={form.expression} onChange={(e) => setForm({ ...form, expression: e.target.value })} />
          </Field>
        )}
        <Field label="严重度">
          <Select
            value={form.severity}
            onChange={(v) => setForm({ ...form, severity: v })}
            options={[
              { value: "high", label: "高" },
              { value: "medium", label: "中" },
              { value: "low", label: "低" },
            ]}
          />
        </Field>
        <Field label="调度">
          <Select
            value={form.schedule}
            onChange={(v) => setForm({ ...form, schedule: v })}
            options={[
              { value: "hourly", label: "每小时" },
              { value: "daily", label: "每日" },
              { value: "weekly", label: "每周" },
              { value: "manual", label: "仅手动" },
            ]}
          />
        </Field>
        <div className="sm:col-span-2">
          <Switch checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label="启用规则" description="停用后批量执行会跳过该规则" />
        </div>
      </div>
    </Modal>
  );
}
