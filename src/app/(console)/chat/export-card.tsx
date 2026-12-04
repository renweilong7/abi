"use client";

/**
 * 导出交付卡 —— 「文件已就绪，点这里下载」
 *
 * ## 解决的交互问题
 *
 * `export_data` 调用成功时，下载链接只存在于**工具返回值**里：用户要么去轨迹里展开
 * 一段 JSON 找 downloadUrl，要么自己意识到「结果集卡片上那个导出按钮是对的」。
 * 但那是**另一条路**（重新点一次导出），不是 Agent 实际交付的那份文件。
 *
 * 所以在回答里直接列出：文件名、行数口径、聚合 / 脱敏 / 上限这些**必须在点之前知道的事**，
 * 以及一个点了就下载的按钮。每个 `export_data` 一行，按调用顺序排。
 *
 * ## 为什么用 <a download> 而不是 fetch
 *
 * 文件可能几十 MB：不能先进 JS 内存。而且下载由浏览器接管，
 * 流式响应、超大文件、断点行为都是原生体验 —— fetch + Blob 会把大文件导成全量驻留内存。
 *
 * ## 为什么链接需要带着当前会话
 *
 * `/api/query-runs/<runId>/export` 需要登录 Cookie 与归属校验（runId 必须属于当前用户）。
 * 同一域下的 `<a>` 点击会带上 Cookie，所以直接用相对地址即可。
 */
import { useCallback, useState } from "react";
import { AlertTriangle, Check, Download, FileSpreadsheet } from "lucide-react";
import { cn } from "@/components/ui/cn";
import type { TaskExport } from "./chat-types";
import { displayFilename, exportNotes, isAggregated, rowsLabel, safeDownloadHref } from "./export-logic";

export function ExportCard({ exports }: { exports: TaskExport[] }) {
  /**
   * 双保险：条目可能是**历史会话回放**的产物（旧字段 / 手改过的 payload），
   * 一条坏数据不能让整段对话渲染失败 —— 缺地址或字段类型的直接跳过，渲不出来的就不渲染。
   */
  const items = (Array.isArray(exports) ? exports : []).filter(
    (e): e is TaskExport => Boolean(e) && typeof e === "object" && safeDownloadHref(e.downloadUrl) !== null,
  );
  if (items.length === 0) return null;

  return (
    <section
      aria-label="可下载的导出文件"
      className="overflow-hidden rounded-xl border border-brand-200 bg-brand-50/40"
    >
      <header className="flex items-center gap-1.5 border-b border-brand-200/70 px-3.5 py-2">
        <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-brand-700" />
        <h3 className="text-[12px] font-semibold text-brand-900">
          {items.length > 1 ? `${items.length} 个导出文件已就绪` : "导出文件已就绪"}
        </h3>
        <span className="ml-auto text-[10.5px] text-brand-700/70">点击即下载</span>
      </header>

      <ul className="divide-y divide-brand-200/50">
        {items.map((exp) => (
          <ExportRow key={`${exp.runId}|${exp.downloadUrl}`} exp={exp} showIndex={items.length > 1} />
        ))}
      </ul>
    </section>
  );
}

function ExportRow({ exp, showIndex }: { exp: TaskExport; showIndex: boolean }) {
  const href = safeDownloadHref(exp.downloadUrl);
  const [started, setStarted] = useState(false);
  const notes = exportNotes(exp);
  const aggregated = isAggregated(exp);

  /**
   * 点击后立刻改成「下载已开始」：浏览器接管下载后 JS 拿不到完成事件，
   * 不给反馈的话用户会怀疑没点上，然后反复点、下发多份请求（每份都去源库重跑全量）。
   */
  const onDownload = useCallback(() => setStarted(true), []);

  return (
    <li className="flex items-start gap-2.5 px-3.5 py-2.5">
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white text-brand-700 ring-1 ring-brand-200">
        <FileSpreadsheet className="h-3.5 w-3.5" />
      </span>

      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {showIndex && <span className="text-[11px] font-medium text-brand-800">导出 {exp.index}</span>}
          <span className="min-w-0 truncate text-[12.5px] font-medium text-slate-800" title={displayFilename(exp)}>
            {displayFilename(exp)}
          </span>
          <span className="rounded bg-white px-1 py-px text-[10px] font-medium uppercase text-slate-500 ring-1 ring-slate-200">
            CSV
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
          <span className="num">{rowsLabel(exp)}</span>
          {exp.truncatedByProbe && (
            <span className="text-slate-400">（源库可能更多，文件为准）</span>
          )}
          {aggregated && (
            <span className="rounded bg-amber-100 px-1 py-px text-[10px] font-medium text-amber-800 ring-1 ring-amber-200">
              聚合口径 · 非逐行明细
            </span>
          )}
          {Array.isArray(exp.maskedColumns) && exp.maskedColumns.length > 0 && (
            <span className="rounded bg-slate-100 px-1 py-px text-[10px] font-medium text-slate-600 ring-1 ring-slate-200">
              {exp.maskedColumns.length} 列已脱敏
            </span>
          )}
        </div>

        {notes.length > 0 && (
          <ul className="space-y-0.5 pt-0.5">
            {notes.map((n) => (
              <li key={n} className="flex gap-1 text-[11px] leading-relaxed text-slate-500">
                <AlertTriangle className="mt-0.5 h-2.5 w-2.5 shrink-0 text-amber-500" />
                <span>{n}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <a
        href={href ?? "#"}
        download={displayFilename(exp)}
        rel="noopener"
        onClick={onDownload}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1",
          started
            ? "bg-white text-emerald-700 ring-1 ring-emerald-200"
            : "bg-brand-700 text-white hover:bg-brand-800",
        )}
      >
        {started ? <Check className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
        {started ? "下载已开始" : "下载"}
      </a>
    </li>
  );
}
