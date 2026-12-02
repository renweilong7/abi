"use client";

/**
 * 会话级资产清单
 *
 * 回答「这次对话一共产出了哪些数据」。与单轮资产卡的分工：
 *   - `DatasetAssetCard`：**这一轮**的产出长什么样（在结果面板里）
 *   - 本组件：**整个会话**的产出台账（在右栏「资产」标签页）
 *
 * 后端 `/api/conversations/assets` 用 `turns.outcome.dataset.runId` 收集 runId，
 * 但**可用性实时查 `query_runs`** —— 不信快照。会话能放很久，结果表只活 24h。
 *
 * 为什么不放到主时间线：资产是「回顾视角」，不是「过程视角」。
 * 塞进对话流会和每一轮的结果卡重复，还会把对话拉长。
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Copy, Database, History, Loader2, RefreshCw } from "lucide-react";
import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/utils";

export type ConversationAsset = {
  runId: string;
  turnId: string;
  turnSeq: number;
  question: string;
  datasourceId: string;
  columns: { name: string; type: string }[];
  totalRows: number;
  isComplete: boolean;
  available: boolean;
  expiresAt: string | null;
  inputSql: string;
  createdAt: string;
};

export function ConversationAssets({
  conversationId,
  /** 点击资产时跳到对应轮次 */
  onJumpToTurn,
  /** 会话轮次变化时刷新（新的一轮产出了新资产） */
  refreshKey,
}: {
  conversationId: string | null;
  onJumpToTurn?: (turnId: string) => void;
  refreshKey?: number;
}) {
  const [assets, setAssets] = useState<ConversationAsset[] | null>(null);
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
      const body = (await res.json()) as { assets?: ConversationAsset[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? "加载失败");
      setAssets(body.assets ?? []);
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

      {assets.map((a) => (
        <AssetRow key={a.runId} asset={a} onJump={onJumpToTurn} />
      ))}

      <p className="px-0.5 pt-1 text-[11px] leading-relaxed text-slate-400">
        结果集保留 24 小时。在 <code className="rounded bg-slate-100 px-1">execute_sql</code> 里用
        <code className="mx-0.5 rounded bg-slate-100 px-1">DATASOURCE=workspace</code> 与
        <code className="ml-0.5 rounded bg-slate-100 px-1">abi://&lt;runId&gt;</code> 可以对这些结果做二次计算。
      </p>
    </div>
  );
}

function AssetRow({ asset, onJump }: { asset: ConversationAsset; onJump?: (turnId: string) => void }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(asset.runId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用：用户仍可手动选中 */
    }
  };

  return (
    <div
      className={cn(
        "rounded-lg border bg-white px-2.5 py-2",
        asset.available ? "border-slate-200" : "border-amber-200 bg-amber-50/40",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => onJump?.(asset.turnId)}
          className="min-w-0 flex-1 text-left"
          title={onJump ? "跳到这一轮" : undefined}
        >
          <p className="line-clamp-1 text-[12px] text-slate-700">
            <span className="mr-1 text-slate-400">#{asset.turnSeq}</span>
            {asset.question}
          </p>
        </button>
        {asset.available ? (
          <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
            可用
          </span>
        ) : (
          <span className="flex shrink-0 items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200">
            <History className="h-2.5 w-2.5" />
            已过期
          </span>
        )}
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
      </div>

      {!asset.available && (
        <p className="mt-1 flex items-start gap-1 text-[10.5px] leading-snug text-amber-800">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          历史快照，结果表已过期（保留 24 小时）。原 SQL 仍可复用。
        </p>
      )}
    </div>
  );
}
