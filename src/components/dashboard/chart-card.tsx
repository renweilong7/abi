"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Filter, Pencil, PinOff, RefreshCw, GripVertical, Sparkles } from "lucide-react";
import { cn } from "@/components/ui/cn";
import { MultiSelect } from "@/components/ui/select";
import { ChartView } from "./chart-view";
import { ChartDetails } from "./chart-details";
import { enqueueChartRequest } from "@/lib/chart-queue";
import { chartStaleUpdatePrompt } from "@/lib/chart-stale-update";
import type {
  ChartDataResponse,
  DashboardChart,
  DateRangeValue,
  FilterDef,
  FilterValue,
  TimeGrain,
} from "@/types/dashboard";
import { isDynamicFilterOptions } from "@/types/dashboard";

type ConditionFilter = Exclude<FilterDef, { kind: "date_range" }>;
type EnumFilter = Extract<FilterDef, { kind: "enum" }>;
type FilterDraft = string | string[];

const NUMBER_OP_LABEL: Record<string, string> = {
  eq: "=",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  between: "区间",
};

const TEXT_OP_LABEL: Record<string, string> = { eq: "等于", contains: "包含" };

function isConditionFilter(f: FilterDef): f is ConditionFilter {
  return f.kind !== "date_range";
}

function asList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v) return [v];
  return [];
}

function runtimeNumber(raw: unknown, operator: string): number | number[] | null {
  if (operator === "between") {
    if (!Array.isArray(raw) || raw.length < 2) return null;
    const a = typeof raw[0] === "number" ? raw[0] : Number(String(raw[0] ?? "").trim());
    const b = typeof raw[1] === "number" ? raw[1] : Number(String(raw[1] ?? "").trim());
    return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
  }
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (candidate == null || candidate === "") return null;
  const n = typeof candidate === "number" ? candidate : Number(String(candidate).trim());
  return Number.isFinite(n) ? n : null;
}

function initialFilterValues(chart: DashboardChart): Record<string, FilterDraft> {
  const out: Record<string, FilterDraft> = {};
  for (const f of chart.query.filters) {
    if (f.kind === "enum") out[f.key] = asList(f.defaultValue);
    else if (f.kind === "number") {
      if (Array.isArray(f.defaultValue)) {
        out[f.key] = [String(f.defaultValue[0] ?? ""), String(f.defaultValue[1] ?? "")];
      } else if (typeof f.defaultValue === "number") out[f.key] = String(f.defaultValue);
      else out[f.key] = "";
    } else if (f.kind === "text") {
      out[f.key] = typeof f.defaultValue === "string" ? f.defaultValue : "";
    }
  }
  return out;
}

function timeText(ts: number): string {
  return new Date(ts * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ChartCard({
  chart,
  dateValue,
  timeZone,
  editing,
  preview = false,
  onUnpin,
  onEdit,
  onAiEdit,
  onAiRepair,
  onAiUpdate,
  onRestored,
  dashboardValues,
}: {
  chart: DashboardChart;
  dateValue: DateRangeValue | null;
  timeZone: string;
  editing: boolean;
  /** 只读预览：隐藏筛选/编辑/刷新/取消固定等操作 */
  preview?: boolean;
  onUnpin: (chartId: string) => void;
  onEdit?: (chartId: string) => void;
  onAiEdit?: (chartId: string) => void;
  /** 运行时失败：把错误信息交给 AI 修改工作区 */
  onAiRepair?: (chartId: string, error: string) => void;
  /** 口径变化：查看差异后把变更摘要交给 AI 更新 */
  onAiUpdate?: (chartId: string, prompt: string) => void;
  onRestored?: () => void;
  /** 看板级筛分组的值（按 dashboardKey 索引）；显式绑定到卡片的筛选器使用它 */
  dashboardValues?: Record<string, FilterValue>;
}) {
  const [data, setData] = useState<ChartDataResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const forceRefresh = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [bucket, setBucket] = useState<TimeGrain>("day");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [filterValues, setFilterValues] = useState<Record<string, FilterDraft>>(() => initialFilterValues(chart));
  const [dynamicOptions, setDynamicOptions] = useState<Record<string, string[]>>({});
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState<string | null>(null);

  const conditionFilters = useMemo(
    () => chart.query.filters.filter(isConditionFilter).filter((f) => f.active !== false),
    [chart.query.filters],
  );
  const localFilters = useMemo(
    () => conditionFilters.filter((f) => !f.dashboardKey),
    [conditionFilters],
  );
  const dateFilter = useMemo(
    () => chart.query.filters.find((f) => f.kind === "date_range" && f.active !== false),
    [chart.query.filters],
  );
  const hasBuckets = Boolean(chart.query.buckets);

  // 图表版本变化（Agent/手动修改）后，图表的筛选槽位可能变了：重喂默认值
  useEffect(() => {
    setFilterValues(initialFilterValues(chart));
    setFilterOpen(false);
    setBucket("day");
    setDynamicOptions({});
    setOptionsError(null);
    setOptionsLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chart.id, chart.version]);

  // 动态候选：只有打开筛选浮层时才查；查询按当前查看者权限执行
  useEffect(() => {
    if (!filterOpen) return;
    const dynamicFilters = localFilters.filter(
      (f): f is EnumFilter => f.kind === "enum" && isDynamicFilterOptions(f.options),
    );
    if (dynamicFilters.length === 0) return;
    const ctrl = new AbortController();
    setOptionsLoading(true);
    setOptionsError(null);
    Promise.allSettled(
      dynamicFilters.map(async (f) => {
        if (!isDynamicFilterOptions(f.options)) return [f.key, [] as string[]] as const;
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
  }, [filterOpen, chart.id, chart.version, localFilters]);

  const filters = useMemo(() => {
    const out: Record<string, FilterValue> = {};
    if (dateFilter && dateValue) out[dateFilter.key] = dateValue;
    for (const f of conditionFilters) {
      const bound = Boolean(f.dashboardKey);
      const raw =
        bound && dashboardValues && Object.prototype.hasOwnProperty.call(dashboardValues, f.dashboardKey!)
          ? dashboardValues[f.dashboardKey!]
          : bound
            ? f.defaultValue
            : filterValues[f.key];
      if (f.kind === "enum") {
        // 显式空数组覆盖默认值；服务端会把它当成「不筛选」
        out[f.key] = asList(raw);
        continue;
      }
      if (f.kind === "number") {
        out[f.key] = runtimeNumber(raw, f.operator ?? "eq");
        continue;
      }
      out[f.key] =
        typeof raw === "string" ? raw : raw == null || Array.isArray(raw) ? "" : String(raw);
    }
    return out;
  }, [dateFilter, dateValue, conditionFilters, filterValues, dashboardValues]);

  const filterKey = JSON.stringify(filters);

  // 看板可能固定了很多图：进入视口（前后 300px）才发请求，避免首屏把所有卡片一起打向源库
  useEffect(() => {
    const el = rootRef.current;
    if (!el || inView) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setInView(true);
          io.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [inView]);

  useEffect(() => {
    if (!inView) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    const refresh = forceRefresh.current;
    forceRefresh.current = false;
    enqueueChartRequest(ctrl.signal, () =>
      fetch(`/api/dashboards/cards/${encodeURIComponent(chart.id)}/data`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filters,
          timeZone,
          ...(hasBuckets ? { bucket } : {}),
          ...(refresh ? { refresh: true } : {}),
        }),
        signal: ctrl.signal,
      }),
    )
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as ChartDataResponse & {
          error?: string;
          hints?: string[];
        };
        if (!res.ok) {
          const hints = Array.isArray(body.hints) && body.hints.length > 0 ? `\n${body.hints.join("\n")}` : "";
          throw new Error(`${body.error || `查询失败（${res.status}）`}${hints}`);
        }
        return body;
      })
      .then((body) => {
        setData(body);
        setLoading(false);
      })
      .catch((e) => {
        if ((e as Error)?.name === "AbortError") return;
        setError((e as Error)?.message ?? "查询失败");
        setLoading(false);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chart.id, chart.version, filterKey, timeZone, bucket, reloadKey, inView, chart.health?.status]);

  const refresh = useCallback(() => {
    forceRefresh.current = true;
    setReloadKey((k) => k + 1);
  }, []);
  const stale = data?.meta.definitionChecks?.filter((c) => c.status !== "ok") ?? [];
  const health = data?.meta.health ?? chart.health;

  return (
    <div ref={rootRef} className={cn("card relative flex h-full min-h-0 flex-col", editing && "ring-1 ring-brand-300")}>
      <div
        className={cn(
          "drag-handle flex h-12 shrink-0 items-center gap-2 border-b border-slate-100 px-3",
          editing && "cursor-move select-none bg-slate-50/60",
        )}
      >
        {editing && <GripVertical className="h-3.5 w-3.5 shrink-0 text-slate-300" aria-hidden />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold text-slate-900">{chart.title}</p>
          <p className="truncate text-[11px] text-slate-400">
            {[chart.datasourceName, dateFilter && `时间：${dateFilter.label}`].filter(Boolean).join(" · ")}
          </p>
        </div>
        {!preview && (localFilters.length > 0 || hasBuckets) && (
          <button
            type="button"
            aria-label={hasBuckets ? "筛选与时间粒度" : "条件筛选"}
            aria-expanded={filterOpen}
            title={hasBuckets ? "筛选与时间粒度" : "条件筛选"}
            onClick={() => setFilterOpen((v) => !v)}
            className={cn(
              "no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700",
              filterOpen && "bg-slate-100 text-slate-700",
            )}
          >
            <Filter className="h-3.5 w-3.5" />
          </button>
        )}
        {!preview && onAiEdit && (
          <button
            type="button"
            aria-label="用 AI 修改图表"
            title="用 AI 修改"
            onClick={() => onAiEdit(chart.id)}
            className="no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
          >
            <Sparkles className="h-3.5 w-3.5" />
          </button>
        )}
        {!preview && onEdit && (
          <button
            type="button"
            aria-label="编辑图表"
            title="编辑图表"
            onClick={() => onEdit(chart.id)}
            className="no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
        {!preview && (
          <button
            type="button"
            aria-label="刷新图表"
            title="刷新"
            onClick={refresh}
            className="no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>
        )}
        {!preview && (
          <button
            type="button"
            aria-label="取消固定"
            title="取消固定"
            onClick={() => onUnpin(chart.id)}
            className="no-drag inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600"
          >
            <PinOff className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {health?.status === "invalid" && (
        <div className="shrink-0 border-b border-red-200 bg-red-50 px-3 py-1.5 text-[11px] leading-relaxed text-red-700">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1">定义可能已失效：{health.reason || "主动健康检查未通过"}</span>
            {onAiRepair && (
              <button
                type="button"
                onClick={() => onAiRepair(chart.id, health.reason || "主动健康检查未通过")}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-red-300 bg-white/60 px-1.5 py-0.5 text-[11px] font-medium text-red-800 hover:bg-white"
              >
                <Sparkles className="h-3 w-3" />
                让 AI 修复
              </button>
            )}
          </div>
        </div>
      )}

      {!preview && filterOpen && (localFilters.length > 0 || hasBuckets) && (
        <div className="absolute right-3 top-12 z-30 w-[280px] rounded-xl border border-slate-200 bg-white p-3 shadow-pop animate-fade-in">
          <p className="mb-2 text-[12px] font-medium text-slate-700">
            {hasBuckets ? "筛选与时间粒度" : "条件筛选"}
          </p>
          {hasBuckets && (
            <div className="mb-3">
              <label className="label">时间粒度</label>
              <select
                className="select h-8 text-[12px]"
                aria-label="时间粒度"
                value={bucket}
                onChange={(e) => setBucket(e.target.value as TimeGrain)}
              >
                <option value="day">按日</option>
                <option value="week">按周</option>
                <option value="month">按月</option>
              </select>
            </div>
          )}
          <div className="space-y-2.5">
            {localFilters.map((f) => {
              const raw = filterValues[f.key];
              if (f.kind === "enum") {
                const dynamic = isDynamicFilterOptions(f.options);
                const options: string[] = isDynamicFilterOptions(f.options)
                  ? dynamicOptions[f.key] ?? []
                  : f.options;
                const loadingThis = dynamic && !(f.key in dynamicOptions) && optionsLoading;
                return (
                  <div key={f.key}>
                    <label className="label">{f.label}</label>
                    <MultiSelect
                      value={asList(raw)}
                      onChange={(next) => setFilterValues((prev) => ({ ...prev, [f.key]: next }))}
                      options={options.map((v) => ({ value: v, label: v }))}
                      placeholder={loadingThis ? "加载候选中…" : "全部"}
                      disabled={dynamic && !(f.key in dynamicOptions)}
                      ariaLabel={f.label}
                    />
                  </div>
                );
              }
              if (f.kind === "number") {
                const op = f.operator ?? "eq";
                const arr = Array.isArray(raw) ? raw : [];
                if (op === "between") {
                  const setBetween = (idx: number, value: string) =>
                    setFilterValues((prev) => {
                      const cur = Array.isArray(prev[f.key]) ? [...(prev[f.key] as string[])] : ["", ""];
                      cur[idx] = value;
                      return { ...prev, [f.key]: [cur[0] ?? "", cur[1] ?? ""] };
                    });
                  return (
                    <div key={f.key}>
                      <label className="label">
                        {f.label}
                        <span className="ml-1 text-[10.5px] font-normal text-slate-400">区间</span>
                      </label>
                      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
                        <input
                          type="number"
                          step="any"
                          aria-label={`${f.label}最小值`}
                          placeholder="最小值"
                          className="input h-8 text-[12px]"
                          value={String(arr[0] ?? "")}
                          onChange={(e) => setBetween(0, e.target.value)}
                        />
                        <span className="text-slate-400">~</span>
                        <input
                          type="number"
                          step="any"
                          aria-label={`${f.label}最大值`}
                          placeholder="最大值"
                          className="input h-8 text-[12px]"
                          value={String(arr[1] ?? "")}
                          onChange={(e) => setBetween(1, e.target.value)}
                        />
                      </div>
                    </div>
                  );
                }
                return (
                  <div key={f.key}>
                    <label className="label">
                      {f.label}
                      <span className="ml-1 text-[10.5px] font-normal text-slate-400">{NUMBER_OP_LABEL[op] ?? op}</span>
                    </label>
                    <input
                      type="number"
                      step="any"
                      aria-label={f.label}
                      placeholder="数值"
                      className="input h-8 text-[12px]"
                      value={Array.isArray(raw) ? "" : String(raw ?? "")}
                      onChange={(e) => setFilterValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
                    />
                  </div>
                );
              }
              return (
                <div key={f.key}>
                  <label className="label">
                    {f.label}
                    <span className="ml-1 text-[10.5px] font-normal text-slate-400">
                      {TEXT_OP_LABEL[f.operator ?? "contains"] ?? f.operator}
                    </span>
                  </label>
                  <input
                    aria-label={f.label}
                    placeholder={f.operator === "eq" ? "等于…" : "包含…"}
                    className="input h-8 text-[12px]"
                    value={Array.isArray(raw) ? "" : String(raw ?? "")}
                    onChange={(e) => setFilterValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
                  />
                </div>
              );
            })}
          </div>
          {optionsError && <p className="mt-2 text-[11px] text-red-600">{optionsError}</p>}
          {localFilters.length > 0 && <p className="mt-2 text-[11px] text-slate-400">留空表示不筛选</p>}
        </div>
      )}

      {stale.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] leading-relaxed text-amber-800">
          <span className="min-w-0 flex-1">
            口径已变更：
            {stale.map((c) => `${c.name || c.key || c.definitionId}（${c.message || c.status}）`).join("；")}
          </span>
          {!preview && (
            <button
              type="button"
              onClick={() => setDetailsOpen(true)}
              className="shrink-0 text-[11px] font-medium text-amber-900 underline decoration-amber-400 underline-offset-2 hover:text-amber-950"
            >
              查看差异
            </button>
          )}
          {!preview && onAiUpdate && (
            <button
              type="button"
              onClick={() => onAiUpdate(chart.id, chartStaleUpdatePrompt(chart, stale))}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-300 bg-white/60 px-1.5 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-white"
              title="把口径变更摘要交给 AI 生成新版本（保存前由你发送确认）"
            >
              <Sparkles className="h-3 w-3" />
              用 AI 更新
            </button>
          )}
        </div>
      )}

      <div className="relative min-h-0 flex-1 px-3 pb-3 pt-2">
        {error ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <p className="max-h-28 overflow-y-auto whitespace-pre-wrap text-[12.5px] text-red-600">{error}</p>
            <div className="flex items-center gap-2">
              <button type="button" onClick={refresh} className="btn-secondary btn-sm no-drag">
                重试
              </button>
              {onAiRepair && (
                <button
                  type="button"
                  onClick={() => onAiRepair(chart.id, error)}
                  className="btn-secondary btn-sm no-drag"
                  title="把最近错误交给 AI 修改图表定义"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  让 AI 修复
                </button>
              )}
            </div>
          </div>
        ) : loading && !data ? (
          <div className="flex h-full flex-col justify-center gap-2">
            <div className="h-2.5 w-2/5 animate-pulse rounded bg-slate-100" />
            <div className="h-24 animate-pulse rounded-lg bg-slate-50" />
          </div>
        ) : data ? (
          <ChartView spec={chart.chart} rows={data.rows} columns={data.columns} />
        ) : (
          <div className="flex h-full items-center justify-center text-[12.5px] text-slate-400">暂无数据</div>
        )}
      </div>

      <div className="flex h-7 shrink-0 items-center justify-between border-t border-slate-100 px-3 text-[10.5px] text-slate-400">
        <div className="flex min-w-0 items-center gap-2">
          <span title={data?.meta.cached ? "60 秒内复用上次结果；点刷新可立即重查" : undefined}>
            {loading && data ? "更新中…" : data?.meta.cached ? "缓存结果" : "数据按当前权限实时查询"}
          </span>
          {!preview && (
            <button
              type="button"
              onClick={() => setDetailsOpen(true)}
              className="no-drag text-brand-700 hover:underline"
              title="查看口径、SQL 与图表编码"
            >
              SQL/口径
            </button>
          )}
        </div>
        {data && <span title={data.meta.executedAt ? new Date(data.meta.executedAt * 1000).toLocaleString("zh-CN") : ""}>{timeText(data.meta.executedAt)}</span>}
      </div>

      {detailsOpen && (
        <ChartDetails chart={chart} data={data} onClose={() => setDetailsOpen(false)} onRestored={onRestored} />
      )}
    </div>
  );
}
