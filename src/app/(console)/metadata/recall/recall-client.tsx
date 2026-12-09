"use client";

import { useEffect, useState } from "react";
import { Search, Table2, AlertTriangle, Loader2, Ruler, Sparkles, Plus, X } from "lucide-react";
import { PageHeader } from "@/components/ui/primitives";

/**
 * 检索召回调试
 *
 * 数据来源是 **search_assets 工具本体**（经 /api/recall 转发），不是本地重算：
 * 只有走同一个工具，这里的排序、IDF、域过滤、指标召回才与问数时一致。
 *
 * 输入的是**关键词数组**（每个是一个完整词条），与工具本体的 `keywords[]` 一一对应。
 * 页面上不再展示「分词结果」：新匹配器**不做切词**，展示分词只会误导调试者。
 */

type MatchReason = {
  keyword: string;
  field: string;
  matchedTerm: string;
  matchMode: "exact" | "phrase_contains";
  strength: number;
  columnName?: string;
  supports?: MatchReason[];
};
type TableHit = {
  objectId: string;
  name: string;
  displayName: string;
  description: string;
  schemaName: string;
  domain: string;
  certified: boolean;
  score: number;
  rawScore: number;
  matchedKeywords: string[];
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
  requiredTables?: { tableName: string; domainName: string }[];
  outOfDomainTableNames?: string[];
  scopeStatus?: "in_scope" | "cross_domain_dependencies";
  score: number;
  rawScore?: number;
  formula?: unknown;
};
type KeywordMatch = { keyword: string; status: "matched" | "weak_match" | "unmatched"; matchedTableCount: number; matchedMetricCount: number };
type RecallResponse = {
  keywords: string[];
  scope?: { datasourceIds: string[]; domains: { id: string; key: string; name: string }[]; includesUnclassified: boolean; tableCount: number };
  durationMs: number;
  tables: TableHit[];
  metrics: MetricHit[];
  keywordMatches: KeywordMatch[];
  unmatchedTokens: string[];
  truncated: boolean;
  tableCount: number;
  metricCount: number;
  possiblyTruncated: boolean;
  totalMs: number;
  error?: string;
};

/** 命中字段类型 → 中文标签（与 search-assets.ts 的 MatchField 一一对应） */
const FIELD_LABEL: Record<string, string> = {
  tableName: "表名",
  tableDisplayName: "表中文名",
  tableAlias: "表别名",
  tableKeyword: "表关键词",
  tableComment: "表注释",
  columnName: "字段名",
  columnDisplayName: "字段中文名",
  columnAlias: "字段别名",
  columnTag: "字段标签",
  columnKeyword: "字段关键词",
  columnComment: "字段注释",
  metricName: "指标名",
  metricKey: "指标 key",
  metricAlias: "指标别名",
  metricKeyword: "指标关键词",
  metricComment: "指标说明",
};

/** 按命中的词典条目给文本加底色（高亮的是「治理资产上配的词」，不是输入的任意子串） */
function Highlight({ text, reasons }: { text: string; reasons: MatchReason[] }) {
  if (!text) return <span className="text-slate-400">—</span>;
  const terms = [...new Set(reasons.flatMap((r) => [r.matchedTerm, ...(r.supports ?? []).map((s) => s.matchedTerm)]))]
    .map((t) => t.toLowerCase())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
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
        const key = `${r.keyword}|${r.field}|${r.matchedTerm}`;
        if (seen.has(key)) return null;
        seen.add(key);
        return (
          <span
            key={`${key}-${i}`}
            className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600"
            title={`关键词「${r.keyword}」命中${FIELD_LABEL[r.field] ?? r.field}「${r.matchedTerm}」（${r.matchMode}，强度 ${r.strength.toFixed(2)}）`}
          >
            {r.keyword} → {FIELD_LABEL[r.field] ?? r.field}：{r.matchedTerm}
            <span className="ml-1 text-slate-400">×{r.strength.toFixed(2)}</span>
          </span>
        );
      })}
      {reasons.flatMap((r) =>
        (r.supports ?? []).map((s, i) => (
          <span
            key={`sup-${s.keyword}-${s.field}-${i}`}
            className="rounded bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-500"
            title={`补充证据：${FIELD_LABEL[s.field] ?? s.field}「${s.matchedTerm}」（注释不参与计分）`}
          >
            + {FIELD_LABEL[s.field] ?? s.field}：{s.matchedTerm}
          </span>
        )),
      )}
    </span>
  );
}

const STATUS_STYLE: Record<KeywordMatch["status"], string> = {
  matched: "bg-emerald-100 text-emerald-800",
  weak_match: "bg-amber-100 text-amber-800",
  unmatched: "bg-red-100 text-red-800",
};
const STATUS_LABEL: Record<KeywordMatch["status"], string> = {
  matched: "命中",
  weak_match: "仅注释提及",
  unmatched: "未命中",
};

export function RecallLabClient({
  datasources,
  domains,
}: {
  datasources: { id: string; name: string; tableCount: number }[];
  domains: { id: string; key: string; name: string }[];
}) {
  const [keywords, setKeywords] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [dsId, setDsId] = useState(datasources[0]?.id ?? "");
  const [domainKey, setDomainKey] = useState("");
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<RecallResponse | null>(null);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const addKeyword = () => {
    const t = draft.trim();
    if (!t) return;
    setKeywords((prev) => (prev.includes(t) ? prev : [...prev, t]));
    setDraft("");
  };
  const removeKeyword = (t: string) => setKeywords((prev) => prev.filter((x) => x !== t));

  const key = keywords.join("\u0000");

  useEffect(() => {
    if (keywords.length === 0) {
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
        const sp = new URLSearchParams();
        for (const k of keywords) sp.append("kw", k);
        if (dsId) sp.set("datasourceId", dsId);
        if (domainKey) sp.set("domains", domainKey);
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, dsId, domainKey]);

  const tables = data?.tables ?? [];
  const metrics = data?.metrics ?? [];
  const hasKw = keywords.length > 0;

  return (
    <div className="space-y-5">
      <PageHeader
        title="检索召回调试"
        description="直接调用 search_assets 工具本体：看到的就是问数时 Agent 拿到的真实召回结果（排序、IDF、范围过滤、指标召回完全一致）。"
      />

      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[320px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              className="input pl-9"
              placeholder="输入一个关键词后回车确认，例如：退货率 / 品类 / 客单价（每个词条单独匹配，不切词）"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addKeyword();
                } else if (e.key === "Backspace" && !draft && keywords.length) {
                  setKeywords((prev) => prev.slice(0, -1));
                }
              }}
              autoFocus
            />
          </div>
          <button type="button" className="btn-secondary" onClick={addKeyword} disabled={!draft.trim()}>
            <Plus className="h-4 w-4" /> 加入
          </button>
          <select className="input w-56" value={dsId} onChange={(e) => setDsId(e.target.value)}>
            {datasources.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}（{d.tableCount} 张表）
              </option>
            ))}
          </select>
          <select className="input w-44" value={domainKey} onChange={(e) => setDomainKey(e.target.value)} title="业务域是范围过滤，不是加分项">
            <option value="">全部业务域</option>
            {domains.map((d) => (
              <option key={d.id} value={d.key}>
                {d.name}
              </option>
            ))}
          </select>
        </div>

        {hasKw && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-slate-500">关键词：</span>
            {keywords.map((k) => (
              <span key={k} className="inline-flex items-center gap-1 rounded bg-slate-900 px-2 py-0.5 text-xs text-white">
                {k}
                <button type="button" onClick={() => removeKeyword(k)} className="text-slate-300 hover:text-white" title="移除">
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {hasKw && (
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
                {data.scope && (
                  <span className="text-xs text-slate-500">
                    范围：{data.scope.tableCount} 张可检索表
                    {data.scope.includesUnclassified ? "（含未归类）" : `（限定 ${data.scope.domains.map((d) => d.name).join("、")}）`}
                  </span>
                )}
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

      {error && <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>}

      {hasKw && data && (data.keywordMatches?.length ?? 0) > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-medium text-slate-500">逐关键词命中状态（未命中判断的唯一来源）</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {data.keywordMatches.map((k) => (
              <span
                key={k.keyword}
                className={`rounded px-2 py-0.5 text-xs ${STATUS_STYLE[k.status]}`}
                title={`命中表 ${k.matchedTableCount} 张 · 命中指标 ${k.matchedMetricCount} 个`}
              >
                {k.keyword} · {STATUS_LABEL[k.status]}（表 {k.matchedTableCount} / 指标 {k.matchedMetricCount}）
              </span>
            ))}
          </div>
          <p className="mt-2 text-xs text-slate-500">
            <strong>未命中</strong>说明本范围内没有对应资产（换词条，或去掉业务域再全局搜）；
            <strong>仅注释提及</strong>说明这个词只出现在注释里，可信度低，不要据此认定它就是目标表。
          </p>
        </div>
      )}

      {hasKw && data && data.unmatchedTokens?.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
          <div className="flex items-center gap-2 text-sm font-medium text-amber-900">
            <AlertTriangle className="h-4 w-4" />
            未命中的关键词（{data.unmatchedTokens.length}）
          </div>
          <p className="mt-1 text-xs text-amber-700">
            这些关键词在<strong>本次检索范围</strong>内没有任何表或指标命中。常见原因是别名 / 关键词还没配，
            或者资产在别的业务域（去掉域过滤再搜一次）。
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
          <p className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
            指标（派生字段）· 分数只与其它指标比较，不与表分混排
          </p>
          {metrics.map((m) => (
            <div key={m.id} className="rounded-xl border border-slate-200 bg-white px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Ruler className="h-4 w-4 text-slate-500" />
                <span className="font-medium text-slate-900">{m.name}</span>
                <span className="font-mono text-xs text-slate-400">{m.code}</span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">{m.status}</span>
                {(m.tableNames ?? []).length > 0 && (
                  <span className="text-xs text-slate-500">依赖：{(m.tableNames ?? []).join("、")}</span>
                )}
                {m.scopeStatus === "cross_domain_dependencies" && (
                  <span
                    className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800"
                    title={`域外依赖：${(m.outOfDomainTableNames ?? []).join("、")}`}
                  >
                    有域外依赖
                  </span>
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
          const rowKey = `${t.schemaName}.${t.name}`;
          const open = expanded.has(rowKey);
          return (
            <div key={rowKey} className="rounded-xl border border-slate-200 bg-white">
              <button
                className="flex w-full items-center gap-2 px-4 py-3 text-left"
                onClick={() => {
                  const next = new Set(expanded);
                  open ? next.delete(rowKey) : next.add(rowKey);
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
                {t.domain && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">{t.domain}</span>}
                {t.certified && <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] text-emerald-700">已认证</span>}
                <span className="ml-auto flex items-center gap-2">
                  <span className="text-[11px] text-slate-500">命中：{(t.matchedKeywords ?? []).join("、")}</span>
                  <span className="text-xs text-slate-500">{open ? "收起" : `${t.matchedColumns?.length ?? 0} 个命中字段`}</span>
                  <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[11px] font-medium text-white">{Number(t.score).toFixed(2)}</span>
                </span>
              </button>
              {open && (
                <div className="border-t border-slate-100 px-4 py-2">
                  <div className="pb-1 text-xs text-slate-500">
                    rawScore <span className="font-mono text-slate-700">{Number(t.rawScore).toFixed(3)}</span>
                    {t.matchReasons?.length > 0 && (
                      <>
                        {" "}
                        · 表级命中 <ReasonChips reasons={t.matchReasons} />
                      </>
                    )}
                  </div>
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

        {hasKw && !loading && data && tables.length === 0 && metrics.length === 0 && (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-500">
            <Sparkles className="mx-auto mb-2 h-5 w-5 text-slate-300" />
            没有召回任何资产。看上方「未命中的关键词」——多半是别名 / 关键词还没配，或资产在别的业务域。
          </div>
        )}
      </div>
    </div>
  );
}
