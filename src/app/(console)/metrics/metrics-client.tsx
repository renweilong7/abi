"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Search, Ruler, Pencil, Trash2, Loader2, Save, Wand2, BadgeCheck, Calculator } from "lucide-react";
import { PageHeader, EmptyState, Badge } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { DerivedFieldModal } from "@/components/govern/derived-field-modal";
import { cn } from "@/components/ui/cn";

type Status = "draft" | "certified" | "deprecated";
type Item = {
  id: string;
  code: string;
  name: string;
  synonyms: string[];
  description: string;
  folder: string;
  agg: string;
  expression: string;
  format: string;
  unit: string;
  semanticTableId: string | null;
  metricColumn: string;
  extraFilter: string;
  owner: string;
  status: Status;
  tableName: string;
  tableDisplay: string;
  datasourceName: string;
};

const AGG_LABEL: Record<string, string> = {
  sum: "求和 SUM",
  count: "计数 COUNT(*)",
  count_distinct: "去重计数 COUNT(DISTINCT)",
  avg: "平均 AVG",
  max: "最大 MAX",
  min: "最小 MIN",
  ratio: "自定义表达式",
  raw: "原始值",
};

const FORMAT_LABEL: Record<string, string> = { number: "数值", currency: "金额", percent: "百分比", integer: "整数" };

const EMPTY = {
  code: "",
  name: "",
  synonyms: "",
  description: "",
  folder: "",
  agg: "sum",
  expression: "",
  format: "currency",
  unit: "元",
  semanticTableId: null as string | null,
  metricColumn: "",
  extraFilter: "",
  status: "draft" as Status,
};

export function MetricsPage({
  items,
  semanticTables,
  canWrite,
}: {
  items: Item[];
  semanticTables: { id: string; name: string; tableName: string; datasourceName: string }[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<Item | null>(null);
  const [creating, setCreating] = useState(false);
  /** 新增指标前先选表：指标是表上的派生字段，必须先确定归属 */
  const [pickingTable, setPickingTable] = useState(false);
  const [targetTable, setTargetTable] = useState<{ id: string; name: string } | null>(null);
  const [suggestions, setSuggestions] = useState<{ name: string; semanticTableId: string; metricColumn: string; tableName: string; agg: string; format: string; unit: string }[] | null>(null);
  const [loadingSuggest, setLoadingSuggest] = useState(false);

  const grouped = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const list = items.filter(
      (i) => !kw || i.name.toLowerCase().includes(kw) || i.code.toLowerCase().includes(kw) || i.synonyms.some((s) => s.toLowerCase().includes(kw)),
    );
    const map = new Map<string, Item[]>();
    for (const i of list) {
      const key = i.folder || "未分类";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(i);
    }
    return Array.from(map.entries());
  }, [items, q]);

  async function loadSuggestions() {
    setLoadingSuggest(true);
    try {
      const r = await api<{ suggestions: typeof suggestions }>("/api/metrics?suggest=1");
      setSuggestions(r.suggestions ?? []);
      if ((r.suggestions ?? []).length === 0) toast.push({ kind: "info", title: "没有发现可自动生成的指标", description: "请先把含数值字段的表纳入问数召回" });
    } catch (e) {
      toast.push({ kind: "error", title: "分析失败", description: (e as Error).message });
    } finally {
      setLoadingSuggest(false);
    }
  }

  async function remove(i: Item) {
    if (!confirm(`删除指标「${i.name}」？`)) return;
    try {
      await api(`/api/metrics?id=${i.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  async function certify(i: Item, next: Status) {
    try {
      await api("/api/metrics", { method: "PATCH", body: JSON.stringify({ id: i.id, status: next }) });
      toast.push({ kind: "success", title: next === "certified" ? "已认证" : "已撤销认证" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    }
  }

  return (
    <div>
      <PageHeader
        title="指标中心"
        description="统一指标口径。已认证指标会在问数时以最高优先级注入模型，避免“同名不同义”。"
        actions={
          <>
            {canWrite && (
              <button type="button" className="btn-secondary" onClick={loadSuggestions} disabled={loadingSuggest}>
                {loadingSuggest ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
                从语义层推荐
              </button>
            )}
            {canWrite && (
              <button type="button" className="btn-primary" onClick={() => setPickingTable(true)}>
                <Plus className="h-4 w-4" />
                新增指标
              </button>
            )}
          </>
        }
      />

      <div className="relative mb-3 max-w-md">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input className="input input-icon" placeholder="搜索指标名称、编码或别名" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索指标" />
      </div>

      {items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Ruler className="h-5 w-5" />}
            title="还没有定义指标"
            description="建议先维护语义层，再一键推荐指标，最后人工校验口径并认证。"
            action={
              canWrite && (
                <button type="button" className="btn-primary" onClick={() => setPickingTable(true)}>
                  新增指标
                </button>
              )
            }
          />
        </div>
      ) : (
        <div className="space-y-4">
          {grouped.map(([folder, list]) => (
            <section key={folder} className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/60 px-4 py-2">
                <h2 className="text-[12.5px] font-semibold text-slate-600">{folder}</h2>
                <span className="text-[11.5px] text-slate-400">{list.length} 个指标</span>
              </div>
              <div className="table-wrap rounded-none border-0">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>指标</th>
                      <th>计算口径</th>
                      <th>绑定表</th>
                      <th>别名</th>
                      <th>状态</th>
                      {canWrite && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((m) => {
                      const calc = m.expression
                        ? m.expression
                        : m.agg === "count"
                          ? "COUNT(*)"
                          : m.agg === "count_distinct"
                            ? `COUNT(DISTINCT ${m.metricColumn})`
                            : `${m.agg.toUpperCase()}(${m.metricColumn})`;
                      return (
                        <tr key={m.id}>
                          <td>
                            <p className="font-medium text-slate-900">{m.name}</p>
                            <p className="font-mono text-[11px] text-slate-400">{m.code}</p>
                          </td>
                          <td>
                            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">{calc}</code>
                            {m.extraFilter && <p className="mt-1 font-mono text-[11px] text-amber-700">WHERE {m.extraFilter}</p>}
                            {m.unit && <p className="mt-0.5 text-[11px] text-slate-400">单位 {m.unit}</p>}
                          </td>
                          <td>
                            <p className="text-[12px] text-slate-700">{m.tableDisplay || m.tableName || "—"}</p>
                            <p className="text-[11px] text-slate-400">{m.datasourceName}</p>
                          </td>
                          <td className="max-w-[180px]">
                            <div className="flex flex-wrap gap-1">
                              {m.synonyms.slice(0, 3).map((s) => (
                                <span key={s} className="rounded bg-slate-100 px-1.5 text-[11px] text-slate-600">
                                  {s}
                                </span>
                              ))}
                              {m.synonyms.length > 3 && <span className="text-[11px] text-slate-400">+{m.synonyms.length - 3}</span>}
                            </div>
                          </td>
                          <td>
                            {m.status === "certified" ? (
                              <button type="button" disabled={!canWrite} onClick={() => certify(m, "draft")} title="点击撤销认证">
                                <span className="badge-amber">
                                  <BadgeCheck className="h-3 w-3" />
                                  已认证
                                </span>
                              </button>
                            ) : m.status === "deprecated" ? (
                              <span className="badge-slate">已废弃</span>
                            ) : (
                              <button type="button" disabled={!canWrite} onClick={() => certify(m, "certified")} title="点击认证">
                                <span className="badge-slate hover:bg-emerald-50 hover:text-emerald-700">草稿 · 去认证</span>
                              </button>
                            )}
                          </td>
                          {canWrite && (
                            <td>
                              <div className="flex items-center justify-end gap-1">
                                <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setEditing(m)} aria-label="编辑">
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50" onClick={() => remove(m)} aria-label="删除">
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      )}

      {/* 编辑已有旧指标（历史 metrics 表） */}
      <MetricModal
        open={Boolean(editing)}
        item={editing}
        semanticTables={semanticTables}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setEditing(null);
          router.refresh();
        }}
      />

      {/* 新增派生字段：先选归属表 */}
      <Modal
        open={pickingTable}
        onClose={() => setPickingTable(false)}
        title="新增指标"
        description="指标是表上的「派生字段」，由该表已有字段计算得出。先选择归属表。"
      >
        <Field label="归属表" hint="只列出已纳入问数召回的表">
          <Select
            value=""
            onChange={(v) => {
              const t = semanticTables.find((x) => x.id === v);
              if (!t) return;
              setPickingTable(false);
              setTargetTable({ id: v, name: t.name });
            }}
            searchable
            placeholder="选择一张表"
            options={semanticTables.map((t) => ({ value: t.id, label: `${t.name}（${t.tableName}）`, hint: t.datasourceName }))}
          />
        </Field>
        {semanticTables.length === 0 && (
          <p className="mt-2 text-[12px] text-slate-500">还没有纳入问数召回的表。请先到「数据源 → 元数据配置」把表纳入召回。</p>
        )}
      </Modal>

      {/* 新增派生字段（三段式） */}
      {targetTable && (
        <DerivedFieldModal
          open={Boolean(targetTable)}
          objectId={targetTable.id}
          objectName={targetTable.name}
          onClose={() => setTargetTable(null)}
          onSaved={() => {
            setTargetTable(null);
            router.refresh();
          }}
        />
      )}

      <Modal
        open={suggestions !== null}
        onClose={() => setSuggestions(null)}
        title="根据已纳入问数的表推荐指标"
        description="从已纳入问数召回的表的数值字段推断可聚合的指标，勾选后批量创建为草稿。"
        footer={
          <>
            <button type="button" className="btn-secondary" onClick={() => setSuggestions(null)}>
              关闭
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={async () => {
                const list = suggestions ?? [];
                if (list.length === 0) return;
                for (const s of list) {
                  await api("/api/metrics", {
                    method: "POST",
                    body: JSON.stringify({
                      code: `${s.tableName}_${s.metricColumn}`.slice(0, 40),
                      name: s.name,
                      agg: s.agg,
                      format: s.format,
                      unit: s.unit,
                      semanticTableId: s.semanticTableId,
                      metricColumn: s.metricColumn,
                      status: "draft",
                    }),
                  }).catch(() => {});
                }
                toast.push({ kind: "success", title: `已创建 ${list.length} 个指标（草稿）`, description: "请复核口径后认证" });
                setSuggestions(null);
                router.refresh();
              }}
            >
              全部创建
            </button>
          </>
        }
      >
        {suggestions && suggestions.length > 0 ? (
          <ul className="divide-y divide-slate-100">
            {suggestions.map((s, i) => (
              <li key={i} className="flex items-center justify-between gap-2 py-2">
                <div>
                  <p className="text-[13px] font-medium text-slate-800">{s.name}</p>
                  <p className="font-mono text-[11px] text-slate-400">
                    {s.tableName}.{s.metricColumn} · {AGG_LABEL[s.agg] ?? s.agg}
                  </p>
                </div>
                <Badge tone="slate">{s.unit || FORMAT_LABEL[s.format]}</Badge>
              </li>
            ))}
          </ul>
        ) : (
          <p className="py-6 text-center text-[12.5px] text-slate-400">没有可推荐的数值字段</p>
        )}
      </Modal>
    </div>
  );
}

function MetricModal({
  open,
  item,
  semanticTables,
  onClose,
  onSaved,
}: {
  open: boolean;
  item: Item | null;
  semanticTables: { id: string; name: string; tableName: string; datasourceName: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState(EMPTY);
  const [cols, setCols] = useState<{ name: string; dataType: string; semanticType: string; role: string; comment: string }[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      item
        ? {
            code: item.code,
            name: item.name,
            synonyms: item.synonyms.join("，"),
            description: item.description,
            folder: item.folder,
            agg: item.agg,
            expression: item.expression,
            format: item.format,
            unit: item.unit,
            semanticTableId: item.semanticTableId,
            metricColumn: item.metricColumn,
            extraFilter: item.extraFilter,
            status: item.status,
          }
        : EMPTY,
    );
  }, [open, item]);

  useEffect(() => {
    if (!open || !form.semanticTableId) {
      setCols([]);
      return;
    }
    const sem = semanticTables.find((s) => s.id === form.semanticTableId);
    if (!sem) return;
    // 通过表名反查字段
    api<{ id: string; name: string }[]>(`/api/lookup?q=${encodeURIComponent(sem.tableName)}`)
      .then((tables) => {
        const t = tables.find((x) => x.name === sem.tableName);
        if (!t) return setCols([]);
        return api<{ name: string; dataType: string; semanticType: string; role: string; comment: string }[]>(`/api/lookup?objectId=${t.id}`)
          .then((r) => setCols(r.filter((c) => c.role === "measure")))
          .catch(() => setCols([]));
      })
      .catch(() => setCols([]));
  }, [open, form.semanticTableId, semanticTables]);

  async function save() {
    setSaving(true);
    const payload = {
      code: form.code.trim(),
      name: form.name.trim(),
      synonyms: form.synonyms.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean),
      description: form.description,
      folder: form.folder,
      agg: form.agg,
      expression: form.expression,
      format: form.format,
      unit: form.unit,
      semanticTableId: form.semanticTableId,
      metricColumn: form.metricColumn,
      extraFilter: form.extraFilter,
      status: form.status,
    };
    try {
      if (item) await api("/api/metrics", { method: "PATCH", body: JSON.stringify({ id: item.id, ...payload }) });
      else await api("/api/metrics", { method: "POST", body: JSON.stringify(payload) });
      toast.push({ kind: "success", title: item ? "指标已更新" : "指标已创建" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const needsColumn = ["sum", "avg", "max", "min", "count_distinct"].includes(form.agg);
  const preview =
    form.expression ||
    (form.agg === "count"
      ? "COUNT(*)"
      : form.agg === "count_distinct"
        ? `COUNT(DISTINCT ${form.metricColumn || "?"})`
        : `${form.agg.toUpperCase()}(${form.metricColumn || "?"})`);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={item ? `编辑指标 · ${item.name}` : "新增指标"}
      description="指标口径是问数的最高优先级约束，请写清楚聚合方式与过滤条件。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.code || !form.name}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="指标名称" required>
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="销售额" />
        </Field>
        <Field label="编码" required hint="唯一英文标识">
          <input className="input font-mono" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="sales_amount" />
        </Field>
        <Field label="别名" className="sm:col-span-2">
          <input className="input" value={form.synonyms} onChange={(e) => setForm({ ...form, synonyms: e.target.value })} placeholder="营收，销售金额，GMV" />
        </Field>
        <Field label="绑定语义表">
          <Select
            value={form.semanticTableId ?? ""}
            onChange={(v) => setForm({ ...form, semanticTableId: v || null, metricColumn: "" })}
            searchable
            placeholder="选择已纳入问数召回的表"
            options={semanticTables.map((s) => ({ value: s.id, label: `${s.name}（${s.tableName}）`, hint: s.datasourceName }))}
          />
        </Field>
        <Field label="聚合方式">
          <Select
            value={form.agg}
            onChange={(v) => setForm({ ...form, agg: v })}
            options={Object.entries(AGG_LABEL).map(([k, v]) => ({ value: k, label: v }))}
          />
        </Field>
        {needsColumn && (
          <Field label="度量字段" required hint={cols.length ? undefined : "先选择一张已纳入问数召回、含数值字段的表"}>
            <Select
              value={form.metricColumn}
              onChange={(v) => setForm({ ...form, metricColumn: v })}
              searchable
              placeholder={cols.length ? "选择数值字段" : "该表无可用数值字段"}
              options={cols.map((c) => ({ value: c.name, label: c.name, hint: [c.comment, c.dataType].filter(Boolean).join(" · ") }))}
            />
          </Field>
        )}
        <Field
          label={form.agg === "ratio" ? "计算表达式" : "自定义表达式（可选）"}
          className={needsColumn ? "sm:col-span-2" : ""}
          hint="如 SUM(amount) / COUNT(DISTINCT order_id)；填写后优先于聚合方式"
        >
          <input className="input font-mono" value={form.expression} onChange={(e) => setForm({ ...form, expression: e.target.value })} />
        </Field>
        <Field label="附加过滤条件" className="sm:col-span-2" hint="仅写 WHERE 后的条件，例如 order_status = '已完成'">
          <input className="input font-mono" value={form.extraFilter} onChange={(e) => setForm({ ...form, extraFilter: e.target.value })} />
        </Field>
        <Field label="数值格式">
          <Select
            value={form.format}
            onChange={(v) => setForm({ ...form, format: v })}
            options={Object.entries(FORMAT_LABEL).map(([k, v]) => ({ value: k, label: v }))}
          />
        </Field>
        <Field label="单位">
          <input className="input" value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} placeholder="元 / 单 / 人" />
        </Field>
        <Field label="目录">
          <input className="input" value={form.folder} onChange={(e) => setForm({ ...form, folder: e.target.value })} placeholder="销售/核心" />
        </Field>
        <Field label="状态">
          <Select
            value={form.status}
            onChange={(v) => setForm({ ...form, status: v as Status })}
            options={[
              { value: "draft", label: "草稿" },
              { value: "certified", label: "已认证" },
              { value: "deprecated", label: "已废弃" },
            ]}
          />
        </Field>
        <Field label="说明" className="sm:col-span-2">
          <textarea className="textarea" rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-[12px]">
        <Calculator className="h-4 w-4 text-slate-400" />
        <span className="text-slate-500">口径预览：</span>
        <code className={cn("font-mono", form.metricColumn || form.expression ? "text-slate-800" : "text-slate-400")}>{preview}</code>
        {form.extraFilter && <span className="font-mono text-amber-700">WHERE {form.extraFilter}</span>}
      </div>
    </Modal>
  );
}
