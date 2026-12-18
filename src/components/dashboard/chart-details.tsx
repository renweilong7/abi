"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCcw, X } from "lucide-react";
import { api } from "@/components/ui/toast";
import type { ChartDataResponse, ChartVersionSummary, DashboardChart } from "@/types/dashboard";
import { isDynamicFilterOptions } from "@/types/dashboard";

function timeText(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString("zh-CN");
}

function defaultText(v: unknown): string {
  if (v == null || v === "") return "全部";
  if (Array.isArray(v)) {
    if (v.length === 2 && v.every((x) => typeof x === "number")) return `${v[0]} ~ ${v[1]}`;
    return v.length ? v.join("、") : "全部";
  }
  if (typeof v === "object") {
    const o = v as { preset?: string; from?: string; to?: string };
    if (o.preset) return o.preset;
    if (o.from && o.to) return `${o.from} ~ ${o.to}`;
  }
  return String(v);
}

function filterKindText(kind: string): string {
  return kind === "date_range" ? "日期" : kind === "enum" ? "枚举" : kind === "number" ? "数值" : "文本";
}

function filterOperatorText(filter: DashboardChart["query"]["filters"][number]): string {
  if (filter.kind === "enum") return filter.operator === "eq" ? "等于" : "包含于";
  if (filter.kind === "number") {
    return ({ eq: "等于", gt: "大于", gte: "大于等于", lt: "小于", lte: "小于等于", between: "区间" } as Record<string, string>)[
      filter.operator ?? "eq"
    ] ?? "等于";
  }
  if (filter.kind === "text") return filter.operator === "eq" ? "等于" : "包含";
  return "";
}

function actorLabel(type: string): string {
  return type === "agent" ? "AI" : type === "manual" ? "手动" : type === "repair" ? "修复" : type || "系统";
}

export function ChartDetails({
  chart,
  data,
  onClose,
  onRestored,
}: {
  chart: DashboardChart;
  data: ChartDataResponse | null;
  onClose: () => void;
  onRestored?: () => void;
}) {
  const checks = new Map((data?.meta.definitionChecks ?? []).map((c) => [c.definitionId, c]));
  const [versions, setVersions] = useState<{ currentVersion: number; versions: ChartVersionSummary[] } | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    setVersions(null);
    setVersionsError(null);
    api<{ currentVersion: number; versions: ChartVersionSummary[] }>(
      `/api/charts/${encodeURIComponent(chart.id)}/versions`,
    )
      .then((r) => {
        if (alive) setVersions(r);
      })
      .catch((e) => {
        if (alive) setVersionsError((e as Error).message);
      });
    return () => {
      alive = false;
    };
  }, [chart.id]);

  const restore = async (version: number) => {
    if (restoring !== null) return;
    if (!window.confirm(`确定恢复到 v${version}？会生成一个新版本，历史版本不会被删除。`)) return;
    setRestoring(version);
    setVersionsError(null);
    try {
      await api(`/api/charts/${encodeURIComponent(chart.id)}/restore`, {
        method: "POST",
        body: JSON.stringify({ version }),
      });
      onRestored?.();
      onClose();
    } catch (e) {
      setVersionsError((e as Error).message);
      setRestoring(null);
    }
  };
  // 卡片在 react-grid-layout 的 transform 容器里；fixed 会相对该容器定位，必须 portal 到 body
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="fixed inset-0 z-[45]">
      <div className="absolute inset-0 bg-slate-900/25" onClick={onClose} aria-hidden />
      <aside
        className="absolute inset-y-0 right-0 flex w-full max-w-[520px] flex-col border-l border-slate-200 bg-white shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-label="图表口径与明细"
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-slate-200 px-4">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[14px] font-semibold text-slate-900">{chart.title}</h2>
            <p className="text-[11px] text-slate-500">口径、SQL 与图表编码</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-[12px]">
          <section className="space-y-1 text-slate-600">
            {chart.description && <p className="text-[12.5px] leading-relaxed text-slate-700">{chart.description}</p>}
            <p>
              数据源：{chart.datasourceName || chart.datasourceId} · 版本 v{chart.version}
              {chart.meta.source ? ` · 来源 ${chart.meta.source}` : ""}
            </p>
            <p>更新时间：{timeText(chart.updatedAt)}</p>
            {chart.meta.prompt && <p className="text-slate-500">建图描述：{chart.meta.prompt}</p>}
          </section>

          {chart.meta.assumptions?.length ? (
            <section>
              <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">口径假设</h3>
              <ul className="list-disc space-y-1 pl-5 leading-relaxed text-slate-600">
                {chart.meta.assumptions.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </section>
          ) : null}

          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">依据的业务口径</h3>
            {!chart.meta.definitionRefs?.length ? (
              <p className="text-slate-400">未引用业务口径（探索性图表）。</p>
            ) : (
              <ul className="space-y-1.5">
                {chart.meta.definitionRefs.map((r) => {
                  const current = checks.get(r.definitionId);
                  return (
                    <li key={r.definitionId} className="rounded-lg border border-slate-200 px-2.5 py-2">
                      <p className="font-medium text-slate-800">
                        {r.name}
                        <span className="ml-1.5 text-[11px] font-normal text-slate-400">建图版本 {r.version || "未标注"}</span>
                      </p>
                      {current && current.status !== "ok" && (
                        <p className="mt-1 text-[11.5px] text-amber-700">当前状态：{current.status} · {current.message}</p>
                      )}
                      {r.snapshot?.definition && (
                        <div className="mt-1.5 rounded-md border border-slate-200 bg-slate-50 p-2">
                          <p className="text-[11px] font-medium text-slate-500">建图时定义（锁定）</p>
                          <p className="mt-1 whitespace-pre-wrap text-[11.5px] leading-relaxed text-slate-600">
                            {r.snapshot.definition}
                          </p>
                        </div>
                      )}
                      {current && current.status !== "ok" && current.currentDefinition && (
                        <div className="mt-1.5 rounded-md border border-amber-200 bg-amber-50/70 p-2">
                          <p className="text-[11px] font-medium text-amber-800">
                            当前口径 v{current.currentVersion || "—"}
                            {current.currentEffectiveFrom ? ` · 生效 ${timeText(current.currentEffectiveFrom)}` : ""}
                          </p>
                          <p className="mt-1 whitespace-pre-wrap text-[11.5px] leading-relaxed text-amber-900">
                            {current.currentDefinition}
                          </p>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">筛选器</h3>
            {chart.query.filters.length === 0 ? (
              <p className="text-slate-400">没有声明筛选器。</p>
            ) : (
              <ul className="space-y-1.5">
                {chart.query.filters.map((f) => (
                  <li key={f.key} className="rounded-md bg-slate-50 px-2.5 py-1.5">
                    <p className="text-slate-700">
                      {f.label}{" "}
                      <span className="text-[11px] text-slate-400">
                        ({filterKindText(f.kind)}{filterOperatorText(f) ? ` · ${filterOperatorText(f)}` : ""}{f.active === false ? " · 已隐藏" : ""})
                      </span>
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] text-slate-500">{f.expression}</p>
                    {f.dashboardKey && (
                      <p className="mt-0.5 text-[11px] text-brand-700">看板筛选分组：{f.dashboardKey}</p>
                    )}
                    <p className="mt-0.5 text-[11px] text-slate-400">默认值：{defaultText(f.defaultValue)}</p>
                    {f.kind === "enum" && isDynamicFilterOptions(f.options) && (
                      <p className="mt-0.5 break-words font-mono text-[10.5px] text-slate-400">
                        候选 SQL：{f.options.sql}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {chart.query.buckets && (
            <section>
              <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">时间粒度</h3>
              <ul className="space-y-1.5">
                {(["day", "week", "month"] as const).map((grain) => (
                  <li key={grain} className="rounded-md bg-slate-50 px-2.5 py-1.5">
                    <p className="text-[11.5px] text-slate-600">
                      {grain === "day" ? "按日" : grain === "week" ? "按周" : "按月"}
                    </p>
                    <p className="mt-0.5 break-words font-mono text-[10.5px] text-slate-500">
                      {chart.query.buckets?.[grain]}
                    </p>
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
                白名单由 Agent 保存；用户只能在声明好的三个表达式之间切换。
              </p>
            </section>
          )}

          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">SQL 模板</h3>
            <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-slate-100">
              {chart.query.sqlTemplate}
            </pre>
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
              {"{{f:key}}"} 是筛选占位符；每次加载由服务端按当前查看者权限替换并重新执行。SQL 由 Agent 维护，手动编辑只改图表编码与筛选器配置。
            </p>
          </section>

          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">图表编码</h3>
            <p className="text-slate-600">
              类型：{chart.chart.type}
              {chart.chart.x ? ` · X 轴：${chart.chart.x.field}` : ""}
            </p>
            {chart.chart.series.length > 0 && (
              <p className="mt-1 text-slate-600">
                系列：{chart.chart.series.map((s) => `${s.field}${s.label ? `（${s.label}）` : ""}`).join("、")}
              </p>
            )}
            {chart.chart.columns?.length ? (
              <p className="mt-1 text-slate-600">表格列：{chart.chart.columns.map((c) => c.field).join("、")}</p>
            ) : null}
          </section>

          {data && (
            <section className="rounded-lg border border-slate-200 p-2.5">
              <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">最近一次查询</h3>
              <p className="text-slate-500">
                数据时间：{timeText(data.meta.executedAt)} · {data.meta.rowCount} 行 · {data.meta.durationMs}ms
                {data.meta.cached ? " · 缓存命中" : ""}
              </p>
              {data.warnings.length > 0 && (
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[11.5px] text-amber-700">
                  {data.warnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              )}
            </section>
          )}

          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold text-slate-800">版本历史</h3>
            {versionsError && <p className="mb-2 text-[11.5px] text-red-600">{versionsError}</p>}
            {!versions && !versionsError && <p className="text-[11.5px] text-slate-400">正在读取版本历史…</p>}
            {versions && (
              <ul className="space-y-2">
                {versions.versions.map((v) => (
                  <li key={v.version} className="rounded-lg border border-slate-200 px-2.5 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="flex items-center gap-1.5 text-[12px] font-medium text-slate-800">
                        v{v.version}
                        {v.version === versions.currentVersion && <span className="badge-blue">当前</span>}
                      </p>
                      {v.version !== versions.currentVersion && (
                        <button
                          type="button"
                          disabled={restoring !== null}
                          onClick={() => void restore(v.version)}
                          className="inline-flex items-center gap-1 text-[11.5px] font-medium text-brand-700 hover:underline disabled:opacity-40"
                        >
                          <RotateCcw className="h-3 w-3" />
                          {restoring === v.version ? "恢复中…" : "恢复"}
                        </button>
                      )}
                    </div>
                    <p className="mt-1 truncate text-[11.5px] text-slate-600">{v.title || "（无标题）"}{v.chartType ? ` · ${v.chartType}` : ""}</p>
                    <p className="mt-0.5 text-[11px] text-slate-400">
                      {actorLabel(v.actorType)}{v.actorName ? ` · ${v.actorName}` : ""} · {timeText(v.createdAt)}
                    </p>
                    {v.reason && <p className="mt-0.5 text-[11px] text-slate-500">原因：{v.reason}</p>}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
              恢复会按当前数据源和权限重新执行校验，并生成新版本；不会删除历史记录。
            </p>
          </section>
        </div>
      </aside>
    </div>,
    document.body,
  );
}
