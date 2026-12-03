"use client";

import { useEffect, useMemo, useState } from "react";
import { Search, Table2, AlertTriangle, Loader2, Ruler, Sparkles } from "lucide-react";
import { PageHeader } from "@/components/ui/primitives";

/**
 * 检索召回调试
 *
 * 数据来源是 **search_assets 工具本体**（经 /api/recall 转发），不是本地重算：
 * 只有走同一个工具，这里的排序、加分、指标召回才与问数时一致。
 */

type MatchReason = { kind: string; text: string; token: string; strength: number };
type TableHit = {
  objectId: string;
  name: string;
  displayName: string;
  description: string;
  schemaName: string;
  domain: string;
  certified: boolean;
  score: number;
  rawScore?: number;
  matchReasons: MatchReason[];
  matchedColumns: { name: string; displayName: string; semanticType: string; role: string; matchReasons: MatchReason[] }[];
};
type MetricHit = {
  id: string;
  code: string;
  name: string;
  description: string;
  status: string;
  tableName?: string;
  tableNames?: string[];
  score: number;
  formula?: unknown;
};
type RecallResponse = {
  query: string;
  durationMs: number;
  tokens: string[];
  tables: TableHit[];
  metrics: MetricHit[];
  unmatchedTokens: string[];
  tableCount: number;
  metricCount: number;
  possiblyTruncated: boolean;
  totalMs: number;
  error?: string;
};

const KIND_LABEL: Record<string, string> = {
  name: "字段名",
  tableName: "表名",
  displayName: "中文名",
  alias: "别名",
  keyword: "关键词",
  tag: "标签",
  comment: "注释",
  sample: "样例值",
  metric: "指标",
};

/** 按命中理由给文本加底色 */
function Highlight({ text, reasons }: { text: string; reasons: MatchReason[] }) {
  if (!text) return <span className="text-slate-400">—</span>;
  const terms = [...new Set(reasons.map((r) => r.text.toLowerCase()))].filter(Boolean).sort((a, b) => b.length - a.length);
  if (terms.length === 0) return <>{text}</>;
  const lower = text.toLowerCase();
  const spans: [number, number][] = [];
  for (const t of terms) {
    let from = 0;
    for (;;) {
      const i = lower.indexOf(t, from);
      if (i < 0) break;
      if (!spans.some(([s, e]) => i < e && i + t.length > s)) spans.push([i, i + t.length]);
      from = i + t.length;
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const out: React.ReactNode[] = [];
  let cur = 0;
  for (const [s, e] of spans) {
    if (s > cur) out.push(text.slice(cur, s));
    out.push(
      <mark key={`${s}-${e}`} className="rounded bg-amber-100 px-0.5 text-amber-900">
        {text.slice(s, e)}
      </mark>,
    );
    cur = e;
  }
  if (cur < text.length) out.push(text.slice(cur));
  return <>{out}</>;
}

function ReasonChips({ reasons }: { reasons: MatchReason[] }) {
  if (!reasons?.length) return null;
  const seen = new Set<string>();
  return (
    <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
      {reasons.map((r, i) => {
        const key = `${r.kind}|${r.text}|${r.token}`;
        if (seen.has(key)) return null;
        seen.add(key);
        return (
          <span
            key={`${key}-${i}`}
            className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600"
            title={`命中「${r.text}」，强度 ${r.strength.toFixed(2)}`}
          >
            {KIND_LABEL[r.kind] ?? r.kind}：{r.text}
            <span className="ml-1 text-slate-400">×{r.strength.toFixed(2)}</span>
          </span>
        );
      })}
    </span>
  );
}

export function RecallLabClient({
  datasources,
}: {
  datasources: { id: string; name: string; tableCount: number }[];
}) {
  const [query, setQuery] = useState("");
  const [dsId, setDsId] = useState(datasources[0]?.id ?? "");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<RecallResponse | null>(null);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const kw = query.trim();

  useEffect(() => {
    if (!kw) {
      setData(null);
      setError("");
      return;
    }
    /**
     * 防抖：调试时经常连续改关键词，避免每敲一个字都跑一次完整召回。
     * 350ms 后仍未变化才真正请求。
     */
    const t = setTimeout(async () => {
      setLoading(true);
      setError("");
      try {
        const sp = new URLSearchParams({ q: kw });
        if (dsId) sp.set("datasourceId", dsId);
        const res = await fetch(`/api/recall?${sp}`);
        const body = await res.json();
        if (!res.ok) {
          setError(body?.error ?? `请求失败（${res.status}）`);
          setData(null);
        } else {
          setData(body as RecallResponse);
        }
      } catch (e) {
        setError((e as Error).message);
        setData(null);
      } finally {
        setLoading(false);
      }
    }, 350);
    return () => clearTimeout(t);
  }, [kw, dsId]);

  const tables = data?.tables ?? [];
  const metrics = data?.metrics ?? [];

  return (
    <div className="space-y-5">
      <PageHeader
        title="检索召回调试"
        description="直接调用 search_assets 工具本体：看到的就是问数时 Agent 拿到的真实召回结果（排序、加分、指标召回完全一致）。"
      />

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[320px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              className="input pl-9"
              placeholder="输入业务问题或关键词，例如：各渠道退货率、风力、日前气象预测"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
          </div>
          <select className="input w-56" value={dsId} onChange={(e) => setDsId(e.target.value)}>
            {datasources.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}（{d.tableCount} 张表）
              </option>
            ))}
          </select>
        </div>

        {kw && (
          <div className="mt-3 flex flex-wrap items-center gap-4 text-sm text-slate-600">
            {loading ? (
              <span className="flex items-center gap-1.5 text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> 召回中…
              </span>
            ) : data ? (
              <>
                <span>
                  表 <b className="text-slate-900">{data.tableCount}</b> · 指标 <b className="text-slate-900">{data.metricCount}</b> ·
                  耗时 <b className="text-slate-900">{data.durationMs}</b> ms
                </span>
                {data.possiblyTruncated && (
                  <span className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800">
                    已取满 topK=50，可能还有更多候选未展示
                  </span>
                )}
              </>
            ) : null}
          </div>
        )}
      </div>

      {kw && data && data.tokens?.length > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">分词结果（召回按这些片段去撞词表）</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {data.tokens.map((t) => (
              <span key={t} className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-700">
                {t}
              </span>
            ))}
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>
      )}

      {kw && data && data.unmatchedTokens?.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-amber-900">
            <AlertTriangle className="h-4 w-4" />
            未被任何资产覆盖的片段（{data.unmatchedTokens.length}）
          </div>
          <p className="mt-1 text-xs text-amber-700">
            这些是句子里<strong>没被任何词表项整体覆盖</strong>的片段（工具原始输出，非页面推断）。
            有召回时它不代表「没数据」——常见于用长短语命中（如「白天风力」命中后，剩下的「风力」仍算未覆盖）；
            只有在<strong>整句都没召回</strong>时，才大概率指向别名 / 关键词没配。
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {data.unmatchedTokens.map((t) => (
              <span key={t} className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-900">
                {t}
              </span>
            ))}
          </div>
        </div>
      )}

      {metrics.length > 0 && (
        <div className="space-y-2">
          <p className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-400">指标（派生字段）</p>
          {metrics.map((m) => (
            <div key={m.id} className="rounded-xl border border-slate-200 bg-white px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Ruler className="h-4 w-4 text-slate-500" />
                <span className="font-medium text-slate-900">{m.name}</span>
                <span className="font-mono text-xs text-slate-400">{m.code}</span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">{m.status}</span>
                {(m.tableNames ?? []).length > 0 && (
                  <span className="text-xs text-slate-500">涉及：{(m.tableNames ?? []).join("、")}</span>
                )}
                <span className="ml-auto rounded bg-slate-900 px-1.5 py-0.5 text-[11px] font-medium text-white">
                  {Number(m.score).toFixed(2)}
                </span>
              </div>
              {m.description && <p className="mt-1 text-xs text-slate-500">{m.description}</p>}
            </div>
          ))}
        </div>
      )}

      <div className="space-y-2">
        {tables.map((t, i) => {
          const key = `${t.schemaName}.${t.name}`;
          const open = expanded.has(key);
          return (
            <div key={key} className="rounded-xl border border-slate-200 bg-white">
              <button
                className="flex w-full items-center gap-2 px-4 py-3 text-left"
                onClick={() => {
                  const next = new Set(expanded);
                  open ? next.delete(key) : next.add(key);
                  setExpanded(next);
                }}
              >
                <span className="w-5 shrink-0 text-right text-xs text-slate-400">{i + 1}</span>
                <Table2 className="h-4 w-4 shrink-0 text-slate-500" />
                <span className="font-medium text-slate-900">
                  <Highlight text={t.name} reasons={t.matchReasons} />
                </span>
                {t.displayName && t.displayName !== t.name && (
                  <span className="text-sm text-slate-600">
                    <Highlight text={t.displayName} reasons={t.matchReasons} />
                  </span>
                )}
                <span className="text-xs text-slate-400">{t.schemaName}</span>
                {t.certified && (
                  <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-700">已认证</span>
                )}
                <span className="ml-auto flex items-center gap-2">
                  <span className="text-xs text-slate-500">
                    {open ? "收起" : `${t.matchedColumns?.length ?? 0} 个命中字段`}
                  </span>
                  <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[11px] font-medium text-white">
                    {Number(t.score).toFixed(2)}
                  </span>
                </span>
              </button>
              {open && (
                <div className="border-t border-slate-100 px-4 py-2">
                  {t.matchReasons?.length > 0 && (
                    <div className="pb-1 text-xs text-slate-500">
                      表级命中 <ReasonChips reasons={t.matchReasons} />
                    </div>
                  )}
                  {(t.matchedColumns?.length ?? 0) === 0 ? (
                    <p className="py-1 text-xs text-slate-400">只命中了表本身，没有字段命中。</p>
                  ) : (
                    t.matchedColumns.map((c) => (
                      <div key={c.name} className="flex flex-wrap items-center gap-2 border-b border-slate-50 py-1.5 text-sm last:border-0">
                        <span className="font-mono text-slate-800">
                          <Highlight text={c.name} reasons={c.matchReasons} />
                        </span>
                        {c.displayName && c.displayName !== c.name && (
                          <span className="text-slate-600">
                            <Highlight text={c.displayName} reasons={c.matchReasons} />
                          </span>
                        )}
                        <span className="text-[11px] text-slate-400">{c.semanticType}</span>
                        <ReasonChips reasons={c.matchReasons} />
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          );
        })}

        {kw && !loading && data && tables.length === 0 && metrics.length === 0 && (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">
            <Sparkles className="mx-auto mb-2 h-5 w-5 text-slate-300" />
            没有召回任何资产。看上方「未被覆盖的片段」——多半是别名 / 关键词还没配。
          </div>
        )}
      </div>
    </div>
  );
}
