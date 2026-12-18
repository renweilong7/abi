"use client";

/**
 * 会话级资产清单
 *
 * 回答「这次对话一共产出了哪些数据」，是右栏**唯一**的内容。
 *
 * 结果本身不再有第二个视图：结论、执行步骤、导出链接都在对话流里那一轮上，
 * 表格预览也在这里按行展开（点一下就看前 20 行）+ 原 SQL。
 * 过去那套「结果面板 / 资产面板」双标签是同一份数据的两套入口，
 * 用户要在两个标签之间来回切换才能回答「这一步查出来的是什么、它还活着吗」。
 *
 * 后端 `/api/conversations/assets` 直接查台账 `query_runs`（一次成功执行 = 一个资产），
 * 可用性**实时算** —— 不信快照。会话能放很久，结果表只活 24h。
 *
 * 为什么必须按轮分组：一轮追问里 Agent 会跑很多次查询（探查 → 明细 → 核对），
 * 平铺成一列时，「672 行的那张明细」和「1 行的核对表」看起来一样重要，
 * 用户会以为最后那条就是自己的答案。分组后，「第 N 问」成为天然的阅读单元。
 *
 * 为什么不放到主时间线：资产是「回顾视角」，不是「过程视角」。
 * 塞进对话流会和每一轮的内容重复，还会把对话拉长。
 */
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, BarChart3, Check, ChevronDown, ChevronRight, Copy, Database, History, Loader2, RefreshCw } from "lucide-react";
import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/utils";
import { stashChartBuildSeed } from "@/lib/chart-build-seed";
import { groupAssets, type ConversationAsset } from "./asset-grouping";

export type { ConversationAsset };

export function ConversationAssets({
  conversationId,
  /** 会话轮次变化时刷新（新一轮产出了新资产） */
  refreshKey,
  /** 当前打开的那一轮：它的结果排最前，其余轮次按时间倒序 */
  currentTurnId,
}: {
  conversationId: string | null;
  refreshKey?: number;
  currentTurnId?: string | null;
}) {
  const [assets, setAssets] = useState<ConversationAsset[] | null>(null);
  /** 结果工作区没启用时，所有结果都会是 snapshot —— 给出确切原因，而不是让用户反复重试 */
  const [wsReason, setWsReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!conversationId) {
      setAssets([]);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/conversations/assets?id=${encodeURIComponent(conversationId)}`);
      const body = (await res.json()) as {
        assets?: ConversationAsset[];
        error?: string;
        workspace?: { enabled: boolean; reason: string };
      };
      if (!res.ok) throw new Error(body.error ?? "加载失败");
      setAssets(body.assets ?? []);
      setWsReason(body.workspace && !body.workspace.enabled ? body.workspace.reason : "");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (!conversationId) {
    return <p className="py-10 text-center text-[12px] text-slate-400">这次对话还没有产出结果集</p>;
  }

  if (loading && assets === null) {
    return (
      <p className="flex items-center justify-center gap-1.5 py-10 text-[12px] text-slate-400">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        读取中…
      </p>
    );
  }

  if (error) {
    return (
      <p className="py-10 text-center text-[12px] text-rose-600">
        {error}
        <button type="button" onClick={() => void load()} className="ml-2 underline">
          重试
        </button>
      </p>
    );
  }

  if (!assets || assets.length === 0) {
    return (
      <p className="py-10 text-center text-[12px] text-slate-400">
        这次对话还没有产出结果集。
        <br />
        执行一次查询后会在这里看到它的 runId 与可用状态。
      </p>
    );
  }

  const usable = assets.filter((a) => a.available).length;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between px-0.5">
        <p className="text-[11.5px] text-slate-500">
          共 <b className="num">{assets.length}</b> 个结果集 · 当前可用 <b className="num text-emerald-700">{usable}</b> 个
        </p>
        <button type="button" onClick={() => void load()} className="btn-ghost btn-sm px-1.5" title="刷新可用性">
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
        </button>
      </div>

      {wsReason && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-600">
          <b>结果工作区未启用</b>（{wsReason}）。
          开启后每次查询的结果会持久化成 PG 表（保留 24 小时），这里才会显示「可用」，
          也才能翻页、才能用 <code className="rounded bg-white px-1">abi://</code> 做多步分析。
        </div>
      )}

      {groupAssets(assets, currentTurnId).map((group) => (
        <section key={group.key} className="space-y-1.5">
          <div className="flex items-baseline gap-1.5 px-0.5">
            <span className="badge-slate shrink-0 text-[10px]">{group.title}</span>
            <span className="min-w-0 truncate text-[11.5px] text-slate-500" title={group.question}>
              {group.question || "（没有记录问题）"}
            </span>
            <span className="num ml-auto shrink-0 text-[10.5px] text-slate-400">{group.assets.length} 个</span>
          </div>
          {group.assets.map((a) => (
            <AssetRow key={a.runId} asset={a} />
          ))}
        </section>
      ))}

      <p className="px-0.5 pt-1 text-[11px] leading-relaxed text-slate-400">
        结果集保留 24 小时。在 <code className="rounded bg-slate-100 px-1">execute_sql</code> 里用
        <code className="mx-0.5 rounded bg-slate-100 px-1">DATASOURCE=workspace</code> 与
        <code className="ml-0.5 rounded bg-slate-100 px-1">abi://&lt;runId&gt;</code> 可以对这些结果做二次计算。
      </p>
    </div>
  );
}

function AssetRow({ asset }: { asset: ConversationAsset }) {
  const router = useRouter();
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);
  /** 数据只在**展开时**拉：列表里几十个资产，不该一进来就全请求一遍 */
  const [preview, setPreview] = useState<{ rows: Record<string, unknown>[]; columns: { name: string; type: string }[] } | null>(null);
  const [loadingRows, setLoadingRows] = useState(false);
  const [rowsErr, setRowsErr] = useState("");

  const toggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (preview || asset.status !== "available") return;
    setLoadingRows(true);
    setRowsErr("");
    try {
      const res = await fetch(`/api/query-runs/${encodeURIComponent(asset.runId)}?offset=0&limit=20`);
      const body = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        setRowsErr(res.status === 410 ? "结果表已过期" : String(body.error ?? "读取失败"));
        return;
      }
      setPreview({
        rows: (body.rows as Record<string, unknown>[]) ?? [],
        columns: (body.columns as { name: string; type: string }[]) ?? asset.columns,
      });
    } catch (e) {
      setRowsErr((e as Error).message);
    } finally {
      setLoadingRows(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(asset.runId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用：用户仍可手动选中 */
    }
  };

  const buildChart = () => {
    stashChartBuildSeed({
      runId: asset.runId,
      question: asset.question,
      datasourceId: asset.datasourceId,
      label: asset.label,
      columns: asset.columns,
      isPrimary: asset.isPrimary,
    });
    router.push("/");
  };

  /**
   * 标题：优先用模型写的 label。模型没写（早期数据）时**不能再退回一个通用名** ——
   * 一堆「未命名查询」在资产列表里等于没有名字，只留行数至少能说出「这张表有多大」。
   */
  const title = asset.label?.trim() || `${formatNumber(asset.totalRows)} 行结果`;

  return (
    <div
      className={cn(
        "rounded-lg border bg-white px-2.5 py-2",
        asset.status === "expired"
          ? "border-amber-200 bg-amber-50/40"
          : asset.status === "snapshot"
            ? "border-slate-200 bg-slate-50/50"
            : "border-slate-200",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => void toggle()}
          className="flex min-w-0 flex-1 items-start gap-1 text-left"
          title="展开查看前 20 行"
        >
          {open ? (
            <ChevronDown className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />
          ) : (
            <ChevronRight className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />
          )}
          <span className="min-w-0 truncate text-[12px] text-slate-700">{title}</span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {asset.isPrimary && (
            <span
              className="rounded bg-brand-50 px-1.5 py-0.5 text-[10px] font-medium text-brand-800 ring-1 ring-brand-200"
              title="这一轮模型最终答复所依据的结果集（按现有口径 = 最后一次执行的那条查询）"
            >
              最终答复
            </span>
          )}
          {asset.status === "available" && (
            <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
              可用
            </span>
          )}
          {asset.status === "expired" && (
            <span className="flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200">
              <History className="h-2.5 w-2.5" />
              已过期
            </span>
          )}
          {asset.status === "snapshot" && (
            <span
              className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 ring-1 ring-slate-200"
              title="当时没有写入结果表"
            >
              未持久化
            </span>
          )}
        </div>
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={copy}
          title="复制 runId"
          className="group inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-600 hover:bg-slate-200"
        >
          <Database className="h-2.5 w-2.5 opacity-60" />
          {asset.runId}
          {copied ? <Check className="h-2.5 w-2.5 text-brand-600" /> : <Copy className="h-2.5 w-2.5 opacity-50 group-hover:opacity-100" />}
        </button>
        <span className="num text-[10.5px] text-slate-400">
          {formatNumber(asset.totalRows)} 行 · {asset.columns.length} 列
          {asset.isComplete ? "" : " · 已截断"}
        </span>
        {asset.maskedColumns.length > 0 && (
          <span className="text-[10.5px] text-amber-700" title={asset.maskedColumns.join(", ")}>
            脱敏 {asset.maskedColumns.length} 列
          </span>
        )}
        <button
          type="button"
          onClick={buildChart}
          title="带着这次查询去建图：AI 会重新提炼日期/条件筛选，不会直接固定"
          className="inline-flex items-center gap-1 rounded border border-brand-200 bg-brand-50 px-1.5 py-0.5 text-[10.5px] font-medium text-brand-700 hover:bg-brand-100"
        >
          <BarChart3 className="h-2.5 w-2.5" />
          做成图表
        </button>
      </div>

      {asset.status === "expired" && (
        <p className="mt-1 flex items-start gap-1 text-[10.5px] leading-snug text-amber-800">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          历史快照，结果表已过期（保留 24 小时）。原 SQL 仍可复用。
        </p>
      )}
      {asset.status === "snapshot" && (
        <p className="mt-1 flex items-start gap-1 text-[10.5px] leading-snug text-slate-500">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          当时没有写入结果表（部署未启用结果工作区，或写入失败），只有这次对话里的快照。
        </p>
      )}

      {/* 展开：前 20 行预览 */}
      {open && (
        <div className="mt-2 border-t border-slate-100 pt-2">
          {loadingRows && (
            <p className="flex items-center gap-1 text-[11px] text-slate-400">
              <Loader2 className="h-3 w-3 animate-spin" />
              读取中…
            </p>
          )}
          {rowsErr && <p className="text-[11px] text-rose-600">{rowsErr}</p>}
          {!loadingRows && !rowsErr && asset.status !== "available" && (
            <p className="text-[11px] leading-snug text-slate-500">
              {asset.status === "expired"
                ? "结果表已过期，数据取不到了。可以复制下方的原 SQL 重新执行来恢复。"
                : "当时没有持久化，数据取不到了——它已经不在任何地方（只有这一轮对话里用过它的中间结果）。"}
            </p>
          )}
          {preview && preview.rows.length > 0 && (
            <div className="max-h-64 overflow-auto rounded border border-slate-200">
              <table className="w-full border-collapse text-[10.5px]">
                <thead className="sticky top-0 bg-slate-50">
                  <tr>
                    {preview.columns.map((c) => (
                      <th key={c.name} className="whitespace-nowrap border-b border-slate-200 px-1.5 py-1 text-left font-medium text-slate-500">
                        {c.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r, i) => (
                    <tr key={i} className="odd:bg-white even:bg-slate-50/60">
                      {preview.columns.map((c) => (
                        <td key={c.name} className="max-w-[160px] truncate border-b border-slate-100 px-1.5 py-0.5 text-slate-700" title={String(r[c.name] ?? "")}>
                          {r[c.name] === null || r[c.name] === undefined ? <span className="text-slate-300">null</span> : String(r[c.name])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {preview && preview.rows.length === 0 && !rowsErr && (
            <p className="text-[11px] text-slate-400">这一页没有数据</p>
          )}
          <details className="mt-1.5">
            <summary className="cursor-pointer text-[10.5px] text-slate-400 hover:text-slate-600">查看原 SQL</summary>
            <pre className="mt-1 max-h-40 overflow-auto rounded bg-slate-50 p-1.5 font-mono text-[10px] leading-relaxed text-slate-600">
              {asset.inputSql}
            </pre>
          </details>
        </div>
      )}
    </div>
  );
}
