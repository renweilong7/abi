"use client";

import { Pin, PinOff, X } from "lucide-react";
import type { DashboardChart, DateRangeValue, FilterValue } from "@/types/dashboard";
import { ChartCard } from "./chart-card";

/**
 * 图表预览：建图完成后或从「我的图表」打开，只读展示一张图并提供固定入口。
 * 复用 ChartCard 的取数/筛选/口径检测；卡片自身隐藏编辑类操作，避免在预览里嵌套其他抽屉。
 */
export function ChartPreview({
  chart,
  dateValue,
  timeZone,
  dashboardValues,
  onClose,
  onTogglePin,
}: {
  chart: DashboardChart;
  dateValue: DateRangeValue | null;
  timeZone: string;
  dashboardValues?: Record<string, FilterValue>;
  onClose: () => void;
  onTogglePin: (chartId: string) => void;
}) {
  return (
    <div className="fixed inset-0 z-[65]">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} aria-hidden />
      <div
        className="absolute inset-x-3 top-[4vh] mx-auto flex h-[88vh] max-w-5xl flex-col rounded-2xl border border-slate-200 bg-white p-3 shadow-2xl sm:inset-x-6"
        role="dialog"
        aria-modal="true"
        aria-label="图表预览"
      >
        <div className="mb-2 flex shrink-0 items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-[12px] font-semibold text-slate-700">图表预览</p>
            <p className="text-[11px] text-slate-400">只读预览；固定到总览由你决定</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭预览"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1">
          <ChartCard
            chart={chart}
            dateValue={dateValue}
            timeZone={timeZone}
            editing={false}
            preview
            onUnpin={() => undefined}
            dashboardValues={dashboardValues}
          />
        </div>

        <div className="mt-3 flex shrink-0 items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="btn-secondary">
            关闭
          </button>
          <button
            type="button"
            onClick={() => onTogglePin(chart.id)}
            className={chart.pinned ? "btn-secondary" : "btn-primary"}
          >
            {chart.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
            {chart.pinned ? "取消固定" : "固定到总览"}
          </button>
        </div>
      </div>
    </div>
  );
}
