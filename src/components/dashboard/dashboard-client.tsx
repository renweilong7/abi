"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  CalendarDays,
  Check,
  Layers,
  Pencil,
  Sparkles,
  BarChart3,
} from "lucide-react";
import type { Layout } from "react-grid-layout";
import { PageHeader } from "@/components/ui/primitives";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import type { DashboardPayload, DatePreset, DateRangeValue, FilterValue } from "@/types/dashboard";
import { DATE_PRESETS } from "@/types/dashboard";
import { DATE_PRESET_LABELS, datePresetMaxDays, inclusiveDateSpanDays } from "@/lib/query-limits";
import { chartBuildPromptFromSeed, takeChartBuildSeed } from "@/lib/chart-build-seed";
import { chartRepairPrompt } from "@/lib/chart-repair";
import { DashboardGrid, buildLayoutItems, type GridLayoutItem } from "./dashboard-grid";
import { ChartLibrary } from "./chart-library";
import { ChartBuilder } from "./chart-builder";
import { ChartEditor } from "./chart-editor";
import { DashboardFilterBar } from "./dashboard-filter-bar";
import { ChartPreview } from "./chart-preview";
import { deriveDashboardFilterGroups } from "@/lib/dashboard-filter-bindings";

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function lastNDays(n: number): { from: string; to: string } {
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - Math.max(0, n - 1));
  return { from: ymd(from), to: ymd(to) };
}

function DateRangeControl({
  value,
  onChange,
  maxSpanDays,
}: {
  value: DateRangeValue | null;
  onChange: (v: DateRangeValue) => void;
  maxSpanDays: number;
}) {
  const [mode, setMode] = useState<"preset" | "custom">(value && !value.preset ? "custom" : "preset");
  const [custom, setCustom] = useState(() => {
    if (value && !value.preset && value.from && value.to) return { from: value.from, to: value.to };
    return lastNDays(Math.max(1, Math.min(30, maxSpanDays)));
  });
  const fromGreater = Boolean(custom.from && custom.to && custom.from > custom.to);
  const tooWide = Boolean(
    custom.from &&
      custom.to &&
      custom.from <= custom.to &&
      (inclusiveDateSpanDays(custom.from, custom.to) ?? 0) > maxSpanDays,
  );
  const updateCustom = (from: string, to: string) => {
    setCustom({ from, to });
    if (!from || !to || from > to) return;
    const span = inclusiveDateSpanDays(from, to);
    if (span !== null && span <= maxSpanDays) onChange({ from, to });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        aria-label="日期范围"
        className="select h-8 text-[12px]"
        value={mode === "custom" ? "custom" : (value?.preset ?? "last_30d")}
        onChange={(e) => {
          const next = e.target.value;
          if (next === "custom") {
            setMode("custom");
            if (custom.from && custom.to && custom.from <= custom.to) {
              const span = inclusiveDateSpanDays(custom.from, custom.to);
              if (span !== null && span <= maxSpanDays) onChange({ from: custom.from, to: custom.to });
            }
          } else {
            setMode("preset");
            onChange({ preset: next as DatePreset });
          }
        }}
      >
        {DATE_PRESETS.map((p) => (
          <option key={p} value={p} disabled={datePresetMaxDays(p) > maxSpanDays}>
            {DATE_PRESET_LABELS[p]}
          </option>
        ))}
        <option value="custom">自定义…</option>
      </select>
      {mode === "custom" && (
        <>
          <input
            type="date"
            aria-label="开始日期"
            className="input h-8 w-[142px] text-[12px]"
            value={custom.from}
            onChange={(e) => updateCustom(e.target.value, custom.to)}
          />
          <span className="text-[12px] text-slate-400">至</span>
          <input
            type="date"
            aria-label="结束日期"
            className="input h-8 w-[142px] text-[12px]"
            value={custom.to}
            onChange={(e) => updateCustom(custom.from, e.target.value)}
          />
          {fromGreater && <span className="text-[11px] text-red-600">开始日期不能晚于结束日期</span>}
          {tooWide && (
            <span className="text-[11px] text-red-600">日期范围不能超过平台上限（{maxSpanDays} 天）</span>
          )}
        </>
      )}
    </div>
  );
}

type DashboardFilterState = Record<string, { signature: string; value: FilterValue }>;

export function DashboardClient({
  initialPayload,
  canCreate,
  canAsk,
  mode = "dashboard",
  defaultDatePreset,
  maxDateSpanDays,
}: {
  initialPayload: DashboardPayload;
  canCreate: boolean;
  canAsk: boolean;
  /** library = 图表库独立页；不渲染看板网格 */
  mode?: "dashboard" | "library";
  /** 管理员配置的看板默认日期范围与最大跨度 */
  defaultDatePreset: DatePreset;
  maxDateSpanDays: number;
}) {
  const libraryOnly = mode === "library";
  const toast = useToast();
  const [payload, setPayload] = useState(initialPayload);
  const [dateValue, setDateValue] = useState<DateRangeValue>({ preset: defaultDatePreset });
  const [editing, setEditing] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderTargetId, setBuilderTargetId] = useState<string | null>(null);
  const [previewChartId, setPreviewChartId] = useState<string | null>(null);
  const [builderInitialPrompt, setBuilderInitialPrompt] = useState<string | undefined>(undefined);
  const [editorChartId, setEditorChartId] = useState<string | null>(null);
  const [savingLayout, setSavingLayout] = useState(false);
  const [layout, setLayout] = useState<GridLayoutItem[]>(() => buildLayoutItems(initialPayload.items, initialPayload.charts));
  const [dashboardFilterState, setDashboardFilterState] = useState<DashboardFilterState>(() => {
    const groups = deriveDashboardFilterGroups(initialPayload.charts, initialPayload.items);
    return Object.fromEntries(groups.map((g) => [g.key, { signature: g.signature, value: g.defaultValue }]));
  });
  const knownIds = useRef(new Set(initialPayload.charts.map((c) => c.id)));
  const seedChecked = useRef(false);

  const timeZone = useState(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  })[0];

  const hasDateFilters = useMemo(
    () => payload.charts.some((c) => c.query.filters.some((f) => f.kind === "date_range" && f.active !== false)),
    [payload.charts],
  );

  // 服务端返回新的 items（pin/unpin/布局保存）后，网格布局以服务端为准
  useEffect(() => {
    setLayout(buildLayoutItems(payload.items, payload.charts));
  }, [payload]);

  const dashboardFilterGroups = useMemo(
    () => deriveDashboardFilterGroups(payload.charts, payload.items),
    [payload.charts, payload.items],
  );
  const dashboardValues = useMemo(() => {
    const out: Record<string, FilterValue> = {};
    for (const g of dashboardFilterGroups) {
      const cur = dashboardFilterState[g.key];
      out[g.key] = cur && cur.signature === g.signature ? cur.value : g.defaultValue;
    }
    return out;
  }, [dashboardFilterGroups, dashboardFilterState]);

  // 分组变化（新固定/取消固定、改动绑定）时补齐/清掉状态；用户已选的值保持不变
  useEffect(() => {
    setDashboardFilterState((prev) => {
      const out: DashboardFilterState = {};
      for (const g of dashboardFilterGroups) {
        const cur = prev[g.key];
        out[g.key] = cur && cur.signature === g.signature ? cur : { signature: g.signature, value: g.defaultValue };
      }
      return out;
    });
  }, [dashboardFilterGroups]);

  // 从chat的「做成图表」跳转过来：读取一次 seed，打开 chart 建图工作区
  useEffect(() => {
    if (seedChecked.current) return;
    seedChecked.current = true;
    if (!canCreate) return;
    const seed = takeChartBuildSeed();
    if (!seed) return;
    setLibraryOpen(false);
    setEditorChartId(null);
    setBuilderTargetId(null);
    setBuilderInitialPrompt(chartBuildPromptFromSeed(seed));
    setBuilderOpen(true);
    toast.push({
      kind: "info",
      title: "已带入问数结果",
      description: "请确认描述后发送；AI 会通过 get_query_run 读取原始 SQL 并重新提炼筛选条件。",
    });
  }, [canCreate, toast]);

  const refreshDashboard = useCallback(async (): Promise<DashboardPayload> => {
    const next = await api<DashboardPayload>("/api/dashboards/default");
    const added = next.charts.filter((c) => !knownIds.current.has(c.id));
    knownIds.current = new Set(next.charts.map((c) => c.id));
    setPayload(next);
    if (added.length > 0) {
      // 建图完成后先给只读预览；固定由用户确认
      setPreviewChartId(added[0]!.id);
      setLibraryOpen(false);
    } else {
      setPreviewChartId((cur) => (cur && next.charts.some((c) => c.id === cur) ? cur : null));
    }
    return next;
  }, []);

  const togglePin = useCallback(
    async (chartId: string) => {
      const pinned = payload.items.some((i) => i.chartId === chartId);
      try {
        const next = pinned
          ? await api<DashboardPayload>(`/api/dashboards/items?chartId=${encodeURIComponent(chartId)}`, { method: "DELETE" })
          : await api<DashboardPayload>("/api/dashboards/items", {
              method: "POST",
              body: JSON.stringify({ chartId }),
            });
        setPayload(next);
        toast.push({
          kind: "success",
          title: pinned ? "已取消固定" : "已固定到总览",
        });
      } catch (e) {
        toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
      }
    },
    [payload.items, toast],
  );

  const onLayoutChange = useCallback((next: Layout) => {
    setLayout(next.map((l) => ({ ...l })) as GridLayoutItem[]);
  }, []);

  const onLayoutStop = useCallback(
    async (next: Layout) => {
      if (!editing) return;
      const items = next.map((l) => ({ chartId: l.i, x: l.x, y: l.y, w: l.w, h: l.h }));
      setSavingLayout(true);
      try {
        const updated = await api<DashboardPayload>("/api/dashboards/layout", {
          method: "PATCH",
          body: JSON.stringify({ layoutRev: payload.dashboard.layoutRev, items }),
        });
        setPayload(updated);
      } catch (e) {
        toast.push({ kind: "error", title: "布局保存失败", description: (e as Error).message });
        try {
          await refreshDashboard();
        } catch {
          /* ignore */
        }
      } finally {
        setSavingLayout(false);
      }
    },
    [editing, payload.dashboard.layoutRev, refreshDashboard, toast],
  );

  const hasItems = payload.items.length > 0;
  const hasCharts = payload.charts.length > 0;
  const editorChart = editorChartId ? payload.charts.find((c) => c.id === editorChartId) ?? null : null;
  const openPreview = useCallback((chartId: string) => {
    setLibraryOpen(false);
    setPreviewChartId(chartId);
  }, []);
  const openEditor = useCallback((chartId: string) => {
    setLibraryOpen(false);
    setEditorChartId(chartId);
  }, []);
  const openBuilderNew = useCallback(() => {
    setLibraryOpen(false);
    setEditorChartId(null);
    setBuilderTargetId(null);
    setBuilderInitialPrompt(undefined);
    setBuilderOpen(true);
  }, []);
  const deleteChart = useCallback(
    async (chartId: string) => {
      try {
        const next = await api<DashboardPayload>(`/api/charts/${encodeURIComponent(chartId)}`, { method: "DELETE" });
        setPayload(next);
        toast.push({ kind: "success", title: "图表已删除" });
      } catch (e) {
        toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
      }
    },
    [toast],
  );
  const openBuilderForChart = useCallback((chartId: string) => {
    setLibraryOpen(false);
    setEditorChartId(null);
    setBuilderInitialPrompt(undefined);
    setBuilderTargetId(chartId);
    setBuilderOpen(true);
  }, []);
  const openBuilderForRepair = useCallback((chartId: string, error: string) => {
    setLibraryOpen(false);
    setEditorChartId(null);
    setBuilderTargetId(chartId);
    setBuilderInitialPrompt(chartRepairPrompt(error));
    setBuilderOpen(true);
  }, []);
  const openBuilderForUpdate = useCallback((chartId: string, prompt: string) => {
    setLibraryOpen(false);
    setEditorChartId(null);
    setBuilderTargetId(chartId);
    setBuilderInitialPrompt(prompt);
    setBuilderOpen(true);
  }, []);
  const changeDashboardFilter = useCallback((key: string, signature: string, value: FilterValue) => {
    setDashboardFilterState((prev) => ({ ...prev, [key]: { signature, value } }));
  }, []);
  const handleRestored = useCallback(() => {
    toast.push({ kind: "success", title: "已恢复历史版本" });
    void refreshDashboard().catch((e) => {
      toast.push({ kind: "error", title: "刷新看板失败", description: (e as Error).message });
    });
  }, [refreshDashboard, toast]);
  const builderTarget = builderTargetId ? payload.charts.find((c) => c.id === builderTargetId) ?? null : null;
  const previewChart = previewChartId ? payload.charts.find((c) => c.id === previewChartId) ?? null : null;

  return (
    <div>
      <PageHeader
        title={libraryOnly ? "图表库" : "我的看板"}
        description={
          libraryOnly
            ? "管理你的自定义图表：预览、固定、编辑或用 AI 修改。预览使用当前权限与你选的日期范围。"
            : "把经常看的指标固定在这里。图表由 AI 按你的描述生成，也支持手动筛选与布局。所有查询按你当前的权限执行。"
        }
        actions={
          libraryOnly ? undefined : (
          <>
            {canCreate && (
              <button type="button" onClick={openBuilderNew} className="btn-primary">
                <Sparkles className="h-4 w-4" />
                AI 新建图表
              </button>
            )}
            {(hasCharts || canCreate) && (
              <button type="button" onClick={() => setLibraryOpen(true)} className="btn-secondary">
                <Layers className="h-4 w-4" />
                我的图表
              </button>
            )}
            {hasItems && (
              <button
                type="button"
                onClick={() => setEditing((v) => !v)}
                className={cn("btn-secondary", editing && "border-brand-300 bg-brand-50 text-brand-900")}
                disabled={savingLayout}
              >
                {editing ? <Check className="h-4 w-4" /> : <Pencil className="h-4 w-4" />}
                {editing ? "完成布局" : "编辑布局"}
              </button>
            )}
          </>
          )
        }
      />

      {hasDateFilters && (
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2">
          <CalendarDays className="h-4 w-4 shrink-0 text-slate-400" />
          <DateRangeControl value={dateValue} onChange={setDateValue} maxSpanDays={maxDateSpanDays} />
          <span className="ml-auto text-[11px] text-slate-400">
            {libraryOnly ? "仅影响预览的日期范围" : "对声明了时间字段的图表生效"} · 最长 {maxDateSpanDays} 天
          </span>
        </div>
      )}

      {!libraryOnly && (
        <DashboardFilterBar groups={dashboardFilterGroups} values={dashboardValues} onChange={changeDashboardFilter} />
      )}

      {!libraryOnly && editing && (
        <div className="mb-4 rounded-lg border border-brand-200 bg-brand-50 px-3 py-2 text-[12px] text-brand-900">
          拖动卡片标题栏移动，拖动右下角缩放；松手后自动保存整份布局。调整布局不会重新查询数据。
        </div>
      )}

      {libraryOnly ? (
        <ChartLibrary
          embedded
          open
          charts={payload.charts}
          onClose={() => setLibraryOpen(false)}
          onTogglePin={togglePin}
          onEdit={openEditor}
          onAiEdit={canCreate ? openBuilderForChart : undefined}
          onDelete={deleteChart}
          onPreview={openPreview}
          canCreate={canCreate}
          onCreate={openBuilderNew}
        />
      ) : !hasItems ? (
        <section className="card">
          <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-brand-50 text-brand-700">
              <BarChart3 className="h-5 w-5" />
            </div>
            <p className="text-[14px] font-medium text-slate-800">
              {hasCharts ? "还没有固定图表" : "还没有图表"}
            </p>
            <p className="mt-1 max-w-md text-[12.5px] leading-relaxed text-slate-500">
              {canCreate
                ? "描述你想看的指标、维度和时间范围，AI 会生成并校验图表，保存到「我的图表」。你可以先看预览，再手动固定到这里。"
                : "当前账号还没有创建图表的权限（需要问答权限）。可以到平台概况查看看板之外的治理与问数信息。"}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {canCreate && (
                <button type="button" onClick={openBuilderNew} className="btn-primary">
                  <Sparkles className="h-4 w-4" />
                  AI 新建图表
                </button>
              )}
              {hasCharts && (
                <button type="button" onClick={() => setLibraryOpen(true)} className="btn-secondary">
                  <Layers className="h-4 w-4" />
                  我的图表
                </button>
              )}
              {canAsk && (
                <Link href="/chat" className="btn-secondary">
                  开始问数
                </Link>
              )}
              <Link href="/platform" className="btn-ghost">
                平台概况
              </Link>
            </div>
          </div>
        </section>
      ) : (
        <DashboardGrid
          charts={payload.charts}
          items={payload.items}
          layout={layout}
          onLayoutChange={onLayoutChange}
          onLayoutStop={(next) => void onLayoutStop(next)}
          editing={editing}
          dateValue={dateValue}
          timeZone={timeZone}
          onUnpin={(id) => void togglePin(id)}
          onEdit={openEditor}
          onAiEdit={canCreate ? openBuilderForChart : undefined}
          onAiRepair={canCreate ? openBuilderForRepair : undefined}
          onAiUpdate={canCreate ? openBuilderForUpdate : undefined}
          onRestored={handleRestored}
          dashboardValues={dashboardValues}
        />
      )}

      {previewChart && (
        <ChartPreview
          chart={previewChart}
          dateValue={dateValue}
          timeZone={timeZone}
          dashboardValues={dashboardValues}
          onClose={() => setPreviewChartId(null)}
          onTogglePin={(id) => void togglePin(id)}
        />
      )}

      {!libraryOnly && (
        <ChartLibrary
          open={libraryOpen}
          charts={payload.charts}
          onClose={() => setLibraryOpen(false)}
          onTogglePin={togglePin}
          onEdit={openEditor}
          onAiEdit={canCreate ? openBuilderForChart : undefined}
          onDelete={deleteChart}
          onPreview={openPreview}
          canCreate={canCreate}
          onCreate={openBuilderNew}
        />
      )}

      {editorChart && (
        <ChartEditor
          key={`${editorChart.id}:${editorChart.version}`}
          chart={editorChart}
          onClose={() => setEditorChartId(null)}
          onSaved={() => {
            setEditorChartId(null);
            toast.push({ kind: "success", title: "图表已更新" });
            void refreshDashboard().catch((e) => {
              toast.push({ kind: "error", title: "刷新看板失败", description: (e as Error).message });
            });
          }}
        />
      )}

      <ChartBuilder
        open={builderOpen}
        targetChart={builderTarget}
        initialPrompt={builderInitialPrompt}
        onClose={() => {
          setBuilderOpen(false);
          setBuilderTargetId(null);
          setBuilderInitialPrompt(undefined);
        }}
        onOpenLibrary={() => {
          setBuilderOpen(false);
          setBuilderTargetId(null);
          setBuilderInitialPrompt(undefined);
          setLibraryOpen(true);
        }}
        onTurnFinished={() => {
          void refreshDashboard().catch((e) => {
            toast.push({ kind: "error", title: "刷新看板失败", description: (e as Error).message });
          });
        }}
      />
    </div>
  );
}
