"use client";

import { useMemo } from "react";
import GridLayout, { useContainerWidth, verticalCompactor, type Layout, type LayoutItem } from "react-grid-layout";
import "react-grid-layout/css/styles.css";
import "react-resizable/css/styles.css";
import { ChartCard } from "./chart-card";
import type { DashboardChart, DashboardItem, DateRangeValue, FilterValue } from "@/types/dashboard";

export type GridLayoutItem = LayoutItem & { minW?: number; minH?: number };

export function minSizeFor(type: DashboardChart["chart"]["type"]): { minW: number; minH: number } {
  if (type === "kpi") return { minW: 4, minH: 4 };
  if (type === "table") return { minW: 8, minH: 5 };
  return { minW: 6, minH: 5 };
}

export function buildLayoutItems(items: DashboardItem[], charts: DashboardChart[]): GridLayoutItem[] {
  const byId = new Map(charts.map((c) => [c.id, c]));
  return items
    .filter((i) => byId.has(i.chartId))
    .map((i) => {
      const chart = byId.get(i.chartId)!;
      const min = minSizeFor(chart.chart.type);
      return {
        i: i.chartId,
        x: i.x,
        y: i.y,
        w: Math.max(i.w, min.minW),
        h: Math.max(i.h, min.minH),
        minW: min.minW,
        minH: min.minH,
      };
    });
}

export function DashboardGrid({
  charts,
  items,
  layout,
  onLayoutChange,
  onLayoutStop,
  editing,
  dateValue,
  timeZone,
  onUnpin,
  onEdit,
  onAiEdit,
  onAiRepair,
  onAiUpdate,
  onRestored,
  dashboardValues,
}: {
  charts: DashboardChart[];
  items: DashboardItem[];
  layout: GridLayoutItem[];
  onLayoutChange: (layout: Layout) => void;
  onLayoutStop: (layout: Layout) => void;
  editing: boolean;
  dateValue: DateRangeValue | null;
  timeZone: string;
  onUnpin: (chartId: string) => void;
  onEdit: (chartId: string) => void;
  onAiEdit?: (chartId: string) => void;
  onAiRepair?: (chartId: string, error: string) => void;
  onAiUpdate?: (chartId: string, prompt: string) => void;
  onRestored?: () => void;
  dashboardValues?: Record<string, FilterValue>;
}) {
  const chartById = useMemo(() => new Map(charts.map((c) => [c.id, c])), [charts]);
  const { width, containerRef, mounted } = useContainerWidth({ measureBeforeMount: true });

  const visibleItems = useMemo(
    () => items.filter((i) => i.visible && chartById.has(i.chartId)).sort((a, b) => a.y - b.y || a.x - b.x),
    [items, chartById],
  );

  return (
    <div ref={containerRef} className="w-full min-w-0">
      {!mounted || width <= 0 ? (
        <div className="h-64 animate-pulse rounded-xl bg-slate-100" />
      ) : width < 680 ? (
        <div className="space-y-4">
          {visibleItems.map((i) => {
            const chart = chartById.get(i.chartId)!;
            const height = Math.max(chart.chart.type === "kpi" ? 180 : 300, i.h * 36);
            return (
              <div key={i.chartId} style={{ height }}>
                <ChartCard
                  chart={chart}
                  dateValue={dateValue}
                  timeZone={timeZone}
                  editing={false}
                  onUnpin={onUnpin}
                  onEdit={onEdit}
                  onAiEdit={onAiEdit}
                  onAiRepair={onAiRepair}
                  onAiUpdate={onAiUpdate}
                  onRestored={onRestored}
                  dashboardValues={dashboardValues}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <GridLayout
          width={width}
          layout={layout}
          gridConfig={{ cols: 24, rowHeight: 36, margin: [12, 12], containerPadding: [0, 0] }}
          dragConfig={{
            enabled: editing,
            handle: ".drag-handle",
            cancel: ".no-drag, button, input, select, textarea",
          }}
          resizeConfig={{ enabled: editing, handles: ["se"] }}
          compactor={verticalCompactor}
          onLayoutChange={onLayoutChange}
          onDragStop={(nextLayout) => {
            if (editing) onLayoutStop(nextLayout);
          }}
          onResizeStop={(nextLayout) => {
            if (editing) onLayoutStop(nextLayout);
          }}
        >
          {visibleItems.map((i) => {
            const chart = chartById.get(i.chartId)!;
            return (
              <div key={i.chartId} className="h-full min-w-0">
                <ChartCard
                  chart={chart}
                  dateValue={dateValue}
                  timeZone={timeZone}
                  editing={editing}
                  onUnpin={onUnpin}
                  onEdit={onEdit}
                  onAiEdit={onAiEdit}
                  onAiRepair={onAiRepair}
                  onAiUpdate={onAiUpdate}
                  onRestored={onRestored}
                  dashboardValues={dashboardValues}
                />
              </div>
            );
          })}
        </GridLayout>
      )}
    </div>
  );
}
