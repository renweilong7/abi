"use client";

/**
 * 结果集资产卡
 *
 * 回答一个现在没人回答的问题：**这一轮到底产出了什么、它现在还活着吗、能不能继续用**。
 *
 * 为什么需要它：`execute_sql` 每次都会把结果物化成 PG 表（24h），返回 `runId`，
 * 但改造前后端把 `runId` 丢了，用户看到的只有「（已截断）」四个字，既翻不了页也引用不了。
 *
 * 四种状态，视觉上必须能一眼分开：
 *   - **可用**   ：结果表还在，可以翻页、可以拿去 `abi://` 引用
 *   - **未落盘** ：结果落盘失败（cached=false），只是一次性快照
 *   - **已过期** ：结果表被 GC，只能标注「历史快照，结果表已过期」并给重跑入口
 *   - **加载中** ：正在翻页
 *
 * 过期标注是硬要求：会话可以放很久，结果表只活 24h。不标的话用户会以为数据还在，
 * 拿它下结论——那是比看不到更糟的错。
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, ChevronDown, Clock, Copy, Database, Loader2, RefreshCw } from "lucide-react";
import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/utils";
import type { TaskDataset } from "./chat-types";
import { assetStatus, canPageMore, formatExpiry as fmtExpiry } from "./asset-logic";

type PageState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "expired"; inputSql: string }
  | { kind: "error"; message: string };

export function DatasetAssetCard({ dataset }: { dataset: TaskDataset }) {
  const [copied, setCopied] = useState(false);
  const [extra, setExtra] = useState<Record<string, unknown>[]>([]);
  const [page, setPage] = useState<PageState>({ kind: "idle" });
  /** 服务端返回的 hasMore 可能比 dataset 里更准（快照那一刻之后没有再变，但越界判断要服务端给） */
  const [hasMore, setHasMore] = useState(dataset.hasMore);

  const runId = dataset.runId;
  const cached = dataset.cached === true && Boolean(runId);

  /**
   * 过期判断：**本地时钟**先粗判，真正的权威判断在翻页时由服务端给 410。
   * 本地只是为了让用户一进来就看到「已过期」，而不是点了「加载更多」才知道。
   */
  const [expiredLocally, setExpiredLocally] = useState(false);
  useEffect(() => {
    if (!dataset.expiresAt) return;
    const check = () => setExpiredLocally(new Date(dataset.expiresAt!).getTime() <= Date.now());
    check();
    // 跨过到期时刻时不用刷新页面也能变过去
    const timer = setInterval(check, 60_000);
    return () => clearInterval(timer);
  }, [dataset.expiresAt]);

  const rows = [...dataset.rows, ...extra];
  const shown = rows.length;

  /**
   * 状态判定统一走 `asset-logic.assetStatus`（纯函数、有单测）：
   * 过期优先于 cached —— `cached` 是当时的快照，不会随时间变。
   */
  const status = page.kind === "expired" || expiredLocally ? "expired" : assetStatus(dataset);
  const isExpired = status === "expired";
  const pagerAvailable = canPageMore(dataset, shown, hasMore);

  const copyRunId = useCallback(async () => {
    if (!runId) return;
    try {
      await navigator.clipboard.writeText(runId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用时静默：用户仍可手动选中 */
    }
  }, [runId]);

  const loadMore = useCallback(async () => {
    if (!runId) return;
    setPage({ kind: "loading" });
    try {
      const res = await fetch(`/api/query-runs/${encodeURIComponent(runId)}?offset=${shown}&limit=100`);
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status === 410) {
        setPage({ kind: "expired", inputSql: String(body.inputSql ?? "") });
        setHasMore(false);
        return;
      }
      if (!res.ok) {
        setPage({ kind: "error", message: String(body.error ?? "加载失败") });
        return;
      }
      const newRows = (body.rows as Record<string, unknown>[]) ?? [];
      setExtra((prev) => [...prev, ...newRows]);
      setHasMore(body.hasMore === true);
      setPage({ kind: "idle" });
    } catch (e) {
      setPage({ kind: "error", message: (e as Error).message });
    }
  }, [runId, shown]);

  const total = Math.max(dataset.totalRows, shown);

  return (
    <section
      className={cn(
        "overflow-hidden rounded-xl border bg-white",
        status === "expired" ? "border-amber-200" : "border-slate-200",
      )}
    >
      {/* 身份栏 */}
      <div className="flex items-start justify-between gap-2 border-b border-slate-200 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Database className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">结果集</h3>
          <AssetBadge status={status} />
        </div>
        <span className="num shrink-0 text-[11px] text-slate-500">
          {formatNumber(total)} 行{dataset.isComplete === false ? " · 已截断" : ""}
        </span>
      </div>

      {/* runId + 列结构 */}
      <div className="space-y-2 px-3.5 py-2.5">
        {runId ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={copyRunId}
              title="复制 runId（可在 execute_sql 里用 abi://<runId> 引用）"
              className="group inline-flex min-w-0 items-center gap-1 rounded-md bg-slate-100 px-1.5 py-1 font-mono text-[11px] text-slate-700 hover:bg-slate-200"
            >
              <span className="truncate">{runId}</span>
              {copied ? <Check className="h-3 w-3 shrink-0 text-brand-600" /> : <Copy className="h-3 w-3 shrink-0 opacity-50 group-hover:opacity-100" />}
            </button>
            {dataset.expiresAt && !isExpired && (
              <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                <Clock className="h-3 w-3" />
                {fmtExpiry(dataset.expiresAt)}
              </span>
            )}
          </div>
        ) : (
          <p className="text-[11px] text-slate-400">本次结果未持久化，只保留了这份快照</p>
        )}

        {/*
          顺序说明必须在**翻页之前**出现：用户会默认「第一页 = 最早的行」。
          实际是「本次查询返回的顺序」，而源库（如 ClickHouse UNION ALL）并不承诺顺序，
          翻页只能保证不重不漏。不说清楚，用户会拿第一页当样本下结论。
        */}
        <p className="text-[10.5px] leading-snug text-slate-400">
          行序为本次查询返回的顺序（源库未指定 ORDER BY 时不保证业务顺序）；翻页只保证不重不漏。
        </p>

        <div className="flex flex-wrap gap-1">
          {dataset.columns.slice(0, 12).map((c) => (
            <span key={c.name} className="rounded bg-slate-50 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-500 ring-1 ring-slate-200">
              {c.name}
            </span>
          ))}
          {dataset.columns.length > 12 && <span className="text-[10.5px] text-slate-400">+{dataset.columns.length - 12} 列</span>}
        </div>
      </div>

      {/* 过期提示：必须显式说「这是历史快照」，否则用户会当成实时数据 */}
      {isExpired && (
        <div className="border-t border-amber-200 bg-amber-50 px-3.5 py-2.5">
          <p className="flex items-start gap-1.5 text-[11.5px] text-amber-800">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              <b>历史快照，结果表已过期</b>（保留 24 小时）。上方数据是当时的留存，不是实时结果；
              要继续查请重跑原查询。
            </span>
          </p>
          {page.kind === "expired" && page.inputSql && (
            <pre className="mt-1.5 max-h-24 overflow-auto rounded bg-white/70 p-1.5 font-mono text-[10.5px] leading-relaxed text-amber-900">
              {page.inputSql}
            </pre>
          )}
        </div>
      )}

      {/* 翻页 */}
      {pagerAvailable && (
        <div className="border-t border-slate-200 px-3.5 py-2">
          <button
            type="button"
            onClick={loadMore}
            disabled={page.kind === "loading"}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-slate-200 bg-white py-1.5 text-[11.5px] text-slate-600 hover:bg-slate-50 disabled:opacity-60"
          >
            {page.kind === "loading" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ChevronDown className="h-3.5 w-3.5" />}
            加载更多（已显示 {shown} / {formatNumber(total)} 行）
          </button>
        </div>
      )}
      {page.kind === "error" && (
        <p className="border-t border-slate-200 px-3.5 py-2 text-[11px] text-rose-600">
          <RefreshCw className="mr-1 inline h-3 w-3" />
          {page.message}
        </p>
      )}
    </section>
  );
}

function AssetBadge({ status }: { status: "available" | "expired" | "snapshot" }) {
  const map = {
    available: { text: "可用", cls: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
    expired: { text: "已过期", cls: "bg-amber-50 text-amber-700 ring-amber-200" },
    snapshot: { text: "快照", cls: "bg-slate-100 text-slate-500 ring-slate-200" },
  }[status];
  return (
    <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium ring-1", map.cls)}>{map.text}</span>
  );
}

