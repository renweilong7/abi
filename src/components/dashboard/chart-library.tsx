"use client";

import { useState } from "react";
import Link from "next/link";
import { BarChart3, Eye, ExternalLink, Pencil, Pin, PinOff, Plus, Sparkles, Table2, Trash2, X } from "lucide-react";
import { cn } from "@/components/ui/cn";
import type { DashboardChart } from "@/types/dashboard";

const TYPE_LABEL: Record<DashboardChart["chart"]["type"], string> = {
  line: "折线图",
  bar: "柱状图",
  area: "面积图",
  kpi: "指标卡",
  table: "表格",
};

function TypeIcon({ type }: { type: DashboardChart["chart"]["type"] }) {
  const Icon = type === "table" ? Table2 : type === "kpi" ? Sparkles : BarChart3;
  return <Icon className="h-3.5 w-3.5" />;
}

export function ChartLibrary({
  open,
  charts,
  onClose,
  onTogglePin,
  onCreate,
  onEdit,
  onAiEdit,
  onDelete,
  onPreview,
  canCreate,
  embedded = false,
}: {
  open: boolean;
  charts: DashboardChart[];
  onClose: () => void;
  onTogglePin: (chartId: string) => Promise<void>;
  onCreate: () => void;
  onEdit: (chartId: string) => void;
  onAiEdit?: (chartId: string) => void;
  onDelete?: (chartId: string) => Promise<void>;
  onPreview?: (chartId: string) => void;
  canCreate: boolean;
  /** 独立页嵌入：不渲染浮层/关闭按钮，标题由页面给出 */
  embedded?: boolean;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!open && !embedded) return null;

  const toggle = async (chartId: string) => {
    if (busy) return;
    setBusy(chartId);
    try {
      await onTogglePin(chartId);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (chartId: string, title: string) => {
    if (busy || !onDelete) return;
    if (!window.confirm(`确定删除图表「${title}」？它会从看板移除；历史版本仍保留供审计。`)) return;
    setBusy(chartId);
    try {
      await onDelete(chartId);
    } finally {
      setBusy(null);
    }
  };

  const header = (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-slate-200 px-4">
      <div className="min-w-0 flex-1">
        <h2 className="text-[14px] font-semibold text-slate-900">我的图表</h2>
        <p className="text-[11px] text-slate-500">固定到总览由你手动决定；Agent 不会自动固定</p>
      </div>
      <Link
        href="/charts"
        title="在独立页打开图表库"
        aria-label="在独立页打开图表库"
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700"
      >
        <ExternalLink className="h-4 w-4" />
      </Link>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭"
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700"
      >
        <X className="h-4 w-4" />
      </button>
    </header>
  );

  const createBlock = canCreate ? (
    <div className="shrink-0 border-b border-slate-100 p-3">
      <button type="button" onClick={onCreate} className="btn-primary w-full">
        <Plus className="h-4 w-4" />
        AI 新建图表
      </button>
    </div>
  ) : null;

  const listBlock = (
    <div className={cn(embedded ? "flex-1 p-4" : "min-h-0 flex-1 overflow-y-auto p-3")}>
      {charts.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
          <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-400">
            <BarChart3 className="h-5 w-5" />
          </div>
          <p className="text-[13px] font-medium text-slate-800">还没有图表</p>
          <p className="mt-1 text-[12px] leading-relaxed text-slate-500">
            {canCreate
              ? "描述你想看的指标、维度和时间范围，AI 会生成图表并保存到这里。"
              : "当前账号还没有创建图表的权限（需要问答权限）。"}
          </p>
        </div>
      ) : (
        <ul className={cn("space-y-2", embedded && "grid grid-cols-1 gap-3 space-y-0 md:grid-cols-2 xl:grid-cols-3")}>
          {charts.map((chart) => {
            const isBusy = busy === chart.id;
            return (
              <li
                key={chart.id}
                className={cn(
                  "flex h-full flex-col rounded-lg border p-3 transition-colors",
                  chart.pinned ? "border-brand-200 bg-brand-50/40" : "border-slate-200 bg-white",
                )}
              >
                <div className="flex min-h-0 flex-1 items-stretch gap-2">
                  <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center self-start rounded-md bg-slate-100 text-slate-500">
                    <TypeIcon type={chart.chart.type} />
                  </div>
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="flex items-start gap-2">
                      <p className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-slate-900">{chart.title}</p>
                      {chart.health?.status === "invalid" && (
                        <span className="badge-red shrink-0" title={chart.health.reason}>
                          定义失效
                        </span>
                      )}
                      <span className={cn("shrink-0", chart.pinned ? "badge-blue" : "badge-slate")}>
                        {chart.pinned ? "已固定" : "未固定"}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[11px] text-slate-400">
                      {[TYPE_LABEL[chart.chart.type], chart.datasourceName, `v${chart.version}`].filter(Boolean).join(" · ")}
                    </p>
                    {chart.description && (
                      <p className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-slate-500">{chart.description}</p>
                    )}
                    {chart.health?.status === "invalid" && (
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-red-600">
                        健康检查失败：{chart.health.reason || "定义可能已失效"}
                      </p>
                    )}
                    <div className="mt-auto flex flex-wrap justify-end gap-1.5 pt-2">
                      {onPreview && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onPreview(chart.id)}
                          title="预览图表"
                          aria-label="预览图表"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-300 text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50"
                        >
                          <Eye className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {onAiEdit && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onAiEdit(chart.id)}
                          title="用 AI 修改"
                          aria-label="用 AI 修改图表"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-300 text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => onEdit(chart.id)}
                        className="btn-secondary btn-sm"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void toggle(chart.id)}
                        className="btn-secondary btn-sm"
                      >
                        {chart.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                        {chart.pinned ? "取消固定" : "固定到总览"}
                      </button>
                      {onDelete && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void remove(chart.id, chart.title)}
                          title="删除图表"
                          aria-label="删除图表"
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-300 text-slate-400 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  if (embedded) {
    return (
      <section className="card flex min-h-[60vh] flex-col overflow-hidden" aria-label="我的图表">
        {createBlock}
        {listBlock}
      </section>
    );
  }

  return (
    <div className="fixed inset-0 z-[50]">
      <div className="absolute inset-0 bg-slate-900/30" onClick={onClose} aria-hidden />
      <aside
        className="absolute inset-y-0 right-0 flex w-full max-w-[400px] flex-col border-l border-slate-200 bg-white shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-label="我的图表"
      >
        {header}
        {createBlock}
        {listBlock}
      </aside>
    </div>
  );
}
