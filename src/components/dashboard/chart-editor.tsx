"use client";

import { useEffect, useMemo, useState } from "react";
import { Plus, Save, Trash2, X } from "lucide-react";
import { MultiSelect } from "@/components/ui/select";
import { api } from "@/components/ui/toast";
import type {
  ChartSeries,
  ChartSpec,
  DashboardChart,
  FilterDef,
  FilterValue,
} from "@/types/dashboard";
import { isDynamicFilterOptions } from "@/types/dashboard";

const FILTER_KIND_LABEL: Record<FilterDef["kind"], string> = {
  date_range: "日期",
  enum: "枚举",
  number: "数值",
  text: "文本",
};

const TYPE_LABEL: Record<ChartSpec["type"], string> = {
  line: "折线图",
  bar: "柱状图",
  area: "面积图",
  kpi: "指标卡",
  table: "表格",
};

type XForm = { field: string; label: string; kind: "time" | "category" };
type SeriesForm = { field: string; label: string; format: "" | "number" | "currency" | "percent" };

function asList(v: FilterValue | undefined): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v) return [v];
  return [];
}

type NumberDraft = string | string[];

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function initialNumberDrafts(chart: DashboardChart): Record<string, NumberDraft> {
  const out: Record<string, NumberDraft> = {};
  for (const f of chart.query.filters) {
    if (f.kind !== "number") continue;
    if (Array.isArray(f.defaultValue)) {
      out[f.key] = [String(f.defaultValue[0] ?? ""), String(f.defaultValue[1] ?? "")];
    } else if (typeof f.defaultValue === "number") out[f.key] = String(f.defaultValue);
    else out[f.key] = "";
  }
  return out;
}

function numberDraftTuple(draft: NumberDraft | undefined): [string, string] {
  if (Array.isArray(draft)) return [draft[0] ?? "", draft[1] ?? ""];
  return [draft ?? "", ""];
}

function numberDraftSingle(draft: NumberDraft | undefined): string {
  return Array.isArray(draft) ? draft[0] ?? "" : draft ?? "";
}

function numberDraftToValue(draft: NumberDraft | undefined, operator: string): number | number[] | undefined {
  if (operator === "between") {
    const [a, b] = numberDraftTuple(draft);
    const sa = a.trim();
    const sb = b.trim();
    if (sa === "" || sb === "") return undefined;
    const na = Number(sa);
    const nb = Number(sb);
    if (!Number.isFinite(na) || !Number.isFinite(nb)) return undefined;
    return [na, nb];
  }
  const s = numberDraftSingle(draft).trim();
  if (s === "") return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeFilters(chart: DashboardChart): FilterDef[] {
  return chart.query.filters.map((f) =>
    f.kind === "enum"
      ? { ...f, active: f.active !== false, defaultValue: asList(f.defaultValue) }
      : { ...f, active: f.active !== false },
  );
}

function snapshotFromChart(chart: DashboardChart): string {
  return JSON.stringify({
    type: chart.chart.type,
    x: chart.chart.x
      ? {
          field: chart.chart.x.field,
          label: chart.chart.x.label ?? "",
          kind: chart.chart.x.kind ?? "category",
        }
      : null,
    series: chart.chart.series.map((s) => ({
      field: s.field,
      label: s.label ?? "",
      format: s.format ?? "",
    })),
    tableColumns: (chart.chart.columns ?? []).map((c) => c.field),
    stacked: Boolean(chart.chart.stacked),
  });
}

function seriesPayload(series: SeriesForm[]): ChartSeries[] {
  return series
    .filter((s) => s.field)
    .map((s) => ({
      field: s.field,
      ...(s.label.trim() ? { label: s.label.trim() } : {}),
      ...(s.format ? { format: s.format as ChartSeries["format"] } : {}),
    }));
}

export function ChartEditor({
  chart,
  onClose,
  onSaved,
}: {
  chart: DashboardChart;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState(chart.title);
  const [description, setDescription] = useState(chart.description);
  const [type, setType] = useState<ChartSpec["type"]>(chart.chart.type);
  const [x, setX] = useState<XForm | null>(
    chart.chart.x
      ? {
          field: chart.chart.x.field,
          label: chart.chart.x.label ?? "",
          kind: chart.chart.x.kind ?? "category",
        }
      : null,
  );
  const [series, setSeries] = useState<SeriesForm[]>(
    chart.chart.series.map((s) => ({ field: s.field, label: s.label ?? "", format: s.format ?? "" })),
  );
  const [tableColumns, setTableColumns] = useState<string[]>((chart.chart.columns ?? []).map((c) => c.field));
  const [stacked, setStacked] = useState(Boolean(chart.chart.stacked));
  const [filters, setFilters] = useState<FilterDef[]>(() => normalizeFilters(chart));
  const [numberDrafts, setNumberDrafts] = useState<Record<string, NumberDraft>>(() => initialNumberDrafts(chart));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dynamicOptions, setDynamicOptions] = useState<Record<string, string[]>>({});
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState<string | null>(null);

  const columnLabels = useMemo(
    () => new Map((chart.chart.columns ?? []).map((c) => [c.field, c.label])),
    [chart.chart.columns],
  );
  const fieldOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of chart.columns) {
      if (!seen.has(c.name)) {
        seen.add(c.name);
        out.push(c.name);
      }
    }
    for (const f of [chart.chart.x?.field, ...chart.chart.series.map((s) => s.field)]) {
      if (f && !seen.has(f)) {
        seen.add(f);
        out.push(f);
      }
    }
    return out;
  }, [chart.columns, chart.chart.x, chart.chart.series]);

  const numericFields = useMemo(() => {
    const types = new Map(chart.columns.map((c) => [c.name, c.type]));
    return fieldOptions.filter((f) => /INT|NUM|DEC|FLOAT|DOUBLE|REAL|MONEY/i.test(types.get(f) ?? ""));
  }, [chart.columns, fieldOptions]);

  // 动态候选用于默认值下拉；编辑的是图表定义本身，候选查询按当前查看者权限执行
  useEffect(() => {
    const dynamicFilters = chart.query.filters.filter(
      (f) => f.kind === "enum" && isDynamicFilterOptions(f.options),
    );
    if (dynamicFilters.length === 0) return;
    const ctrl = new AbortController();
    setOptionsLoading(true);
    setOptionsError(null);
    Promise.allSettled(
      dynamicFilters.map(async (f) => {
        if (f.kind !== "enum" || !isDynamicFilterOptions(f.options)) return [f.key, [] as string[]] as const;
        const res = await fetch(
          `/api/dashboards/cards/${encodeURIComponent(chart.id)}/options?key=${encodeURIComponent(f.key)}`,
          { signal: ctrl.signal },
        );
        const body = (await res.json().catch(() => ({}))) as { values?: unknown; error?: string };
        if (!res.ok) throw new Error(body.error || `加载选项失败（${res.status}）`);
        return [f.key, Array.isArray(body.values) ? body.values.map(String) : []] as const;
      }),
    )
      .then((results) => {
        if (ctrl.signal.aborted) return;
        const next: Record<string, string[]> = {};
        let firstError: string | null = null;
        for (const r of results) {
          if (r.status === "fulfilled") next[r.value[0]] = r.value[1];
          else if (!firstError) firstError = (r.reason as Error)?.message ?? "加载选项失败";
        }
        setDynamicOptions((prev) => ({ ...prev, ...next }));
        if (firstError) setOptionsError(firstError);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setOptionsLoading(false);
      });
    return () => ctrl.abort();
  }, [chart.id, chart.version, chart.query.filters]);

  const switchType = (next: ChartSpec["type"]) => {
    setType(next);
    if (next === "kpi") {
      setSeries((prev) => {
        if (prev.length > 0) return prev.slice(0, 1);
        const pick = numericFields[0] ?? fieldOptions[0];
        return pick ? [{ field: pick, label: "", format: "" }] : prev;
      });
      return;
    }
    if (next === "line" || next === "bar" || next === "area") {
      const nextX: XForm | null =
        x ??
        (() => {
          const pick = fieldOptions.find((f) => !series.some((s) => s.field === f)) ?? fieldOptions[0];
          return pick ? { field: pick, label: "", kind: "category" } : null;
        })();
      if (!x && nextX) setX(nextX);
      setSeries((prev) => {
        if (prev.length > 0) return prev;
        const pick =
          numericFields.find((f) => f !== nextX?.field) ??
          fieldOptions.find((f) => f !== nextX?.field) ??
          fieldOptions[0];
        return pick ? [{ field: pick, label: "", format: "" }] : prev;
      });
    }
  };

  const addSeries = () => {
    const pick = fieldOptions.find((f) => !series.some((s) => s.field === f)) ?? fieldOptions[0];
    if (!pick) return;
    setSeries((prev) => [...prev, { field: pick, label: "", format: "" }]);
  };

  const buildSpec = (): ChartSpec => {
    const spec: ChartSpec = {
      type,
      series: seriesPayload(series),
    };
    if (x) spec.x = { field: x.field, ...(x.label.trim() ? { label: x.label.trim() } : {}), kind: x.kind };
    if (tableColumns.length > 0) {
      spec.columns = tableColumns.map((f) => ({ field: f, ...(columnLabels.get(f) ? { label: columnLabels.get(f) } : {}) }));
    }
    if (stacked) spec.stacked = true;
    return spec;
  };

  const buildFilterPatches = () => {
    const patches: Array<Record<string, unknown>> = [];
    for (const f of filters) {
      const original = chart.query.filters.find((o) => o.key === f.key);
      if (!original) continue;
      const patch: Record<string, unknown> = { key: f.key };
      let changed = false;
      if (f.label !== original.label) {
        patch.label = f.label;
        changed = true;
      }
      if ((f.active !== false) !== (original.active !== false)) {
        patch.active = f.active !== false;
        changed = true;
      }
      if (f.kind !== "date_range" && (f.dashboardKey ?? "").trim() !== (original.dashboardKey ?? "").trim()) {
        patch.dashboardKey = (f.dashboardKey ?? "").trim() || null;
        changed = true;
      }
      if (f.kind === "enum" && original.kind === "enum") {
        if ((f.operator ?? "in") !== (original.operator ?? "in")) {
          patch.operator = f.operator ?? "in";
          changed = true;
        }
        const nextValues = asList(f.defaultValue);
        const prevValues = asList(original.defaultValue);
        if (JSON.stringify(nextValues) !== JSON.stringify(prevValues)) {
          patch.defaultValue = nextValues;
          changed = true;
        }
      }
      if (f.kind === "number" && original.kind === "number") {
        const op = f.operator ?? "eq";
        if (op !== (original.operator ?? "eq")) {
          patch.operator = op;
          changed = true;
        }
        const nextValue = numberDraftToValue(numberDrafts[f.key], op);
        if (!sameValue(nextValue, original.defaultValue)) {
          patch.defaultValue = nextValue === undefined ? null : nextValue;
          changed = true;
        }
      }
      if (f.kind === "text" && original.kind === "text") {
        const op = f.operator ?? "contains";
        if (op !== (original.operator ?? "contains")) {
          patch.operator = op;
          changed = true;
        }
        const nextValue = f.defaultValue ?? "";
        const prevValue = original.defaultValue ?? "";
        if (nextValue !== prevValue) {
          patch.defaultValue = nextValue === "" ? null : nextValue;
          changed = true;
        }
      }
      if (changed) patches.push(patch);
    }
    return patches;
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const currentSnapshot = JSON.stringify({
        type,
        x: x ? { field: x.field, label: x.label, kind: x.kind } : null,
        series: series.map((s) => ({ field: s.field, label: s.label, format: s.format })),
        tableColumns,
        stacked,
      });
      const chartChanged = currentSnapshot !== snapshotFromChart(chart);
      const filtersPatches = buildFilterPatches();
      await api(`/api/charts/${encodeURIComponent(chart.id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          baseVersion: chart.version,
          title,
          description,
          ...(chartChanged ? { chart: buildSpec() } : {}),
          ...(filtersPatches.length ? { filters: filtersPatches } : {}),
        }),
      });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const updateFilter = (key: string, patch: Partial<FilterDef>) => {
    setFilters((prev) => prev.map((f) => (f.key === key ? ({ ...f, ...patch } as FilterDef) : f)));
  };

  return (
    <div className="fixed inset-0 z-[55]">
      <div
        className="absolute inset-0 bg-slate-900/30"
        onClick={() => {
          if (!saving) onClose();
        }}
        aria-hidden
      />
      <aside
        className="absolute inset-y-0 right-0 flex w-full max-w-[560px] flex-col border-l border-slate-200 bg-white shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-label="编辑图表"
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-slate-200 px-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-semibold text-slate-900">编辑图表</h2>
            <p className="truncate text-[11px] text-slate-500">标题、图表编码和筛选器配置；SQL 与口径引用由 Agent 维护</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="关闭"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
          <section className="space-y-3">
            <label className="label">标题</label>
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} />
            <label className="label">描述（可选）</label>
            <textarea
              className="textarea resize-none"
              rows={2}
              maxLength={500}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </section>

          <section className="space-y-3 rounded-lg border border-slate-200 p-3">
            <p className="text-[12px] font-medium text-slate-700">图表编码</p>
            <div>
              <label className="label">图表类型</label>
              <select className="select h-9" value={type} onChange={(e) => switchType(e.target.value as ChartSpec["type"])}>
                {(Object.keys(TYPE_LABEL) as ChartSpec["type"][]).map((t) => (
                  <option key={t} value={t}>
                    {TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
            </div>

            {(type === "line" || type === "bar" || type === "area") && (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="label">X 轴字段</label>
                  <select
                    className="select h-8 text-[12px]"
                    value={x?.field ?? ""}
                    onChange={(e) => {
                      const field = e.target.value;
                      setX((prev) => ({ field, label: prev && prev.field === field ? prev.label : "", kind: prev?.kind ?? "category" }));
                    }}
                  >
                    {fieldOptions.map((f) => (
                      <option key={f} value={f}>
                        {f}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label">X 轴类型</label>
                  <select
                    className="select h-8 text-[12px]"
                    value={x?.kind ?? "category"}
                    onChange={(e) => setX((prev) => (prev ? { ...prev, kind: e.target.value as "time" | "category" } : prev))}
                  >
                    <option value="time">时间</option>
                    <option value="category">分类</option>
                  </select>
                </div>
                <div className="col-span-2">
                  <label className="label">X 轴标题（可选）</label>
                  <input
                    className="input h-8 text-[12px]"
                    value={x?.label ?? ""}
                    onChange={(e) => setX((prev) => (prev ? { ...prev, label: e.target.value } : prev))}
                  />
                </div>
              </div>
            )}

            {(type === "line" || type === "bar" || type === "area" || type === "kpi") && (
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="label mb-0">{type === "kpi" ? "指标字段" : "数值系列"}</label>
                  {type !== "kpi" && (
                    <button
                      type="button"
                      onClick={addSeries}
                      disabled={series.length >= 8}
                      className="inline-flex items-center gap-1 text-[11.5px] font-medium text-brand-700 hover:underline disabled:opacity-40"
                    >
                      <Plus className="h-3 w-3" />
                      添加系列
                    </button>
                  )}
                </div>
                <div className="space-y-2">
                  {series.map((s, i) => (
                    <div key={i} className="grid grid-cols-[1fr_1fr_88px_auto] items-center gap-1.5">
                      <select
                        className="select h-8 min-w-0 text-[12px]"
                        value={s.field}
                        onChange={(e) => {
                          const field = e.target.value;
                          setSeries((prev) =>
                            prev.map((row, j) => (j === i ? { ...row, field, label: row.field === field ? row.label : "" } : row)),
                          );
                        }}
                      >
                        {fieldOptions.map((f) => (
                          <option key={f} value={f}>
                            {f}
                          </option>
                        ))}
                      </select>
                      <input
                        className="input h-8 min-w-0 text-[12px]"
                        placeholder="显示名"
                        value={s.label}
                        onChange={(e) =>
                          setSeries((prev) => prev.map((row, j) => (j === i ? { ...row, label: e.target.value } : row)))
                        }
                      />
                      <select
                        className="select h-8 text-[12px]"
                        value={s.format}
                        onChange={(e) =>
                          setSeries((prev) =>
                            prev.map((row, j) =>
                              j === i ? { ...row, format: e.target.value as SeriesForm["format"] } : row,
                            ),
                          )
                        }
                      >
                        <option value="">默认</option>
                        <option value="number">数字</option>
                        <option value="currency">金额</option>
                        <option value="percent">百分比</option>
                      </select>
                      {type !== "kpi" ? (
                        <button
                          type="button"
                          onClick={() => setSeries((prev) => prev.filter((_, j) => j !== i))}
                          aria-label="移除系列"
                          title="移除系列"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      ) : (
                        <span className="w-8" />
                      )}
                    </div>
                  ))}
                </div>
                {type === "kpi" && (
                  <p className="mt-1.5 text-[11px] text-slate-400">指标卡要求 SQL 结果只有一行；如果结果按维度分组，需要先让 Agent 改成聚合到一行。</p>
                )}
              </div>
            )}

            {type === "table" && (
              <div>
                <label className="label">显示的列（留空 = 全部列）</label>
                <MultiSelect
                  value={tableColumns}
                  onChange={setTableColumns}
                  options={fieldOptions.map((f) => ({ value: f, label: f }))}
                  placeholder="全部列"
                  searchable
                />
              </div>
            )}

            {(type === "bar" || type === "area") && (
              <label className="flex items-center gap-2 text-[12px] text-slate-600">
                <input type="checkbox" checked={stacked} onChange={(e) => setStacked(e.target.checked)} />
                堆叠显示
              </label>
            )}
          </section>

          <section className="space-y-3 rounded-lg border border-slate-200 p-3">
            <div>
              <p className="text-[12px] font-medium text-slate-700">筛选器配置</p>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                只能修改已声明的筛选器：显示/隐藏、名称、默认值和运算符。新增筛选字段、改表达式需要让 Agent 修改 SQL。
              </p>
              {optionsError && <p className="mt-1 text-[11px] text-red-600">{optionsError}</p>}
            </div>
            {filters.length === 0 && <p className="text-[12px] text-slate-400">这张图表没有声明筛选器。</p>}
            <div className="space-y-3">
              {filters.map((f) => (
                <div key={f.key} className="rounded-md border border-slate-100 bg-slate-50/60 p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-[12px] font-medium text-slate-700">{f.label}</p>
                      <p className="text-[10.5px] text-slate-400">
                        {FILTER_KIND_LABEL[f.kind]} · {f.key}
                      </p>
                    </div>
                    <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-slate-600">
                      <input
                        type="checkbox"
                        checked={f.active !== false}
                        onChange={(e) => updateFilter(f.key, { active: e.target.checked })}
                      />
                      显示
                    </label>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <div>
                      <label className="label">名称</label>
                      <input
                        className="input h-8 text-[12px]"
                        value={f.label}
                        onChange={(e) => updateFilter(f.key, { label: e.target.value })}
                      />
                    </div>
                    {f.kind === "enum" && (
                      <div>
                        <label className="label">运算符</label>
                        <select
                          className="select h-8 text-[12px]"
                          value={f.operator ?? "in"}
                          onChange={(e) => updateFilter(f.key, { operator: e.target.value as "eq" | "in" })}
                        >
                          <option value="in">包含于（多选）</option>
                          <option value="eq">等于（单选）</option>
                        </select>
                      </div>
                    )}
                    {f.kind === "number" && (
                      <div>
                        <label className="label">运算符</label>
                        <select
                          className="select h-8 text-[12px]"
                          value={f.operator ?? "eq"}
                          onChange={(e) => updateFilter(f.key, { operator: e.target.value } as Partial<FilterDef>)}
                        >
                          <option value="eq">等于</option>
                          <option value="gt">大于</option>
                          <option value="gte">大于等于</option>
                          <option value="lt">小于</option>
                          <option value="lte">小于等于</option>
                          <option value="between">区间</option>
                        </select>
                      </div>
                    )}
                    {f.kind === "text" && (
                      <div>
                        <label className="label">运算符</label>
                        <select
                          className="select h-8 text-[12px]"
                          value={f.operator ?? "contains"}
                          onChange={(e) => updateFilter(f.key, { operator: e.target.value } as Partial<FilterDef>)}
                        >
                          <option value="contains">包含</option>
                          <option value="eq">等于</option>
                        </select>
                      </div>
                    )}
                  </div>
                  {f.kind !== "date_range" && !(f.kind === "enum" && isDynamicFilterOptions(f.options)) && (
                    <div className="mt-2">
                      <label className="label">看板筛选分组（可选）</label>
                      <input
                        className="input h-8 text-[12px]"
                        placeholder="留空=仅本卡片；同 key 的已固定图表共享顶部筛选值"
                        value={f.dashboardKey ?? ""}
                        onChange={(e) => updateFilter(f.key, { dashboardKey: e.target.value || undefined })}
                      />
                    </div>
                  )}
                  {f.kind === "enum" && (
                    <div className="mt-2">
                      <label className="label">默认值（留空 = 全部）</label>
                      <MultiSelect
                        value={asList(f.defaultValue)}
                        onChange={(next) => updateFilter(f.key, { defaultValue: next })}
                        options={
                          isDynamicFilterOptions(f.options)
                            ? (dynamicOptions[f.key] ?? []).map((v) => ({ value: v, label: v }))
                            : f.options.map((v) => ({ value: v, label: v }))
                        }
                        placeholder={
                          isDynamicFilterOptions(f.options) && !(f.key in dynamicOptions)
                            ? optionsLoading
                              ? "加载候选中…"
                              : "候选加载失败"
                            : "全部"
                        }
                        disabled={isDynamicFilterOptions(f.options) && !(f.key in dynamicOptions)}
                        searchable
                      />
                    </div>
                  )}
                  {f.kind === "number" && (() => {
                    const op = f.operator ?? "eq";
                    const [a, b] = numberDraftTuple(numberDrafts[f.key]);
                    const updateDraft = (next: NumberDraft) => setNumberDrafts((prev) => ({ ...prev, [f.key]: next }));
                    if (op === "between") {
                      return (
                        <div className="mt-2">
                          <label className="label">默认值（留空 = 不设置）</label>
                          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
                            <input
                              type="number"
                              step="any"
                              className="input h-8 text-[12px]"
                              aria-label={`${f.label}默认最小值`}
                              placeholder="最小值"
                              value={a}
                              onChange={(e) => updateDraft([e.target.value, b])}
                            />
                            <span className="text-slate-400">~</span>
                            <input
                              type="number"
                              step="any"
                              className="input h-8 text-[12px]"
                              aria-label={`${f.label}默认最大值`}
                              placeholder="最大值"
                              value={b}
                              onChange={(e) => updateDraft([a, e.target.value])}
                            />
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div className="mt-2">
                        <label className="label">默认值（留空 = 不设置）</label>
                        <input
                          type="number"
                          step="any"
                          className="input h-8 text-[12px]"
                          aria-label={`${f.label}默认值`}
                          value={numberDraftSingle(numberDrafts[f.key])}
                          onChange={(e) => updateDraft(e.target.value)}
                        />
                      </div>
                    );
                  })()}
                  {f.kind === "text" && (
                    <div className="mt-2">
                      <label className="label">默认值（留空 = 不设置）</label>
                      <input
                        className="input h-8 text-[12px]"
                        aria-label={`${f.label}默认值`}
                        placeholder={f.operator === "eq" ? "等于…" : "包含…"}
                        value={typeof f.defaultValue === "string" ? f.defaultValue : ""}
                        onChange={(e) => updateFilter(f.key, { defaultValue: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>

          {error && <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] leading-relaxed text-red-700">{error}</p>}
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-slate-200 p-3">
          <button type="button" onClick={onClose} disabled={saving} className="btn-secondary">
            取消
          </button>
          <button type="button" onClick={() => void save()} disabled={saving || !title.trim()} className="btn-primary">
            <Save className="h-4 w-4" />
            {saving ? "保存中…" : "保存"}
          </button>
        </footer>
      </aside>
    </div>
  );
}
