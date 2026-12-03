"use client";

/**
 * 结果面板
 *
 * 与旧「回答卡片」的区别：
 *   - 旧卡片把 SQL / 图表 / 表格塞进一个 tab 组，读的时候要来回切
 *   - 这里是**分区并列**：结论在上，数据/图表在下，SQL 与依据折叠在右侧，
 *     「为什么是这个答案」和「答案是什么」同时可见（设计系统 §1 原则 2：可解释）
 *
 * 每个区块都只在有内容时出现 —— 空区块比没有区块更糟，用户会以为加载失败。
 */
import { useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Filter,
  EyeOff,
  ShieldCheck,
  Table2,
  Link2,
  Lightbulb,
  Loader2,
} from "lucide-react";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from "recharts";
import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/utils";
import type { TaskOutcome } from "./chat-types";
import { DatasetAssetCard } from "./dataset-asset-card";
import { evidenceTableKey } from "./asset-logic";

const PALETTE = ["#1E40AF", "#D97706", "#059669", "#7C3AED", "#DC2626", "#0891B2", "#65A30D", "#DB2777"];
const TOOLTIP_STYLE: React.CSSProperties = {
  borderRadius: 8,
  border: "1px solid #e2e8f0",
  fontSize: 12,
  boxShadow: "0 8px 24px -6px rgb(15 23 42 / 0.12)",
};

/**
 * 结果面板：表格 / 图表 / SQL / 依据 / 权限 / 提醒。
 *
 * **不含文字结论** —— 结论已经在对话流里，右栏再重复一遍既占地方又让人分不清主次。
 * 右栏的定位是「点开某一轮，看它的数据与可核对的东西」。
 */
export function ResultPanel({ outcome }: { outcome: Partial<TaskOutcome> }) {
  const hasAnything = outcome.dataset || outcome.query || outcome.evidence || outcome.warnings?.length;
  if (!hasAnything) return null;

  return (
    <div className="space-y-4">

      {/*
        一轮里可能跑了很多次查询：这里先把「本轮全部结果集」列出来，再给出当前选中的那一张。
        顺序刻意是「清单 → 主结果」：用户先知道这一轮总共产出了什么，才不会把最后一张
        （常常是 1 行的核对表）当成「我要的明细」。
      */}
      <TurnResultsSection outcome={outcome} />

      {/* 主结果集：身份 / 可用性 / 翻页（多步分析后结果是一张 PG 表） */}
      {outcome.dataset && <DatasetAssetCard dataset={outcome.dataset} />}

      {/* 数据与图表 */}
      {outcome.dataset && outcome.dataset.rows.length > 0 && (
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-3.5 py-2.5">
            <div className="flex items-center gap-1.5">
              <BarChart3 className="h-3.5 w-3.5 text-slate-400" />
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">结果</h3>
              <span className={cn("num text-[11px]", outcome.dataset.isComplete === false ? "text-amber-700" : "text-slate-400")}>
                {formatNumber(outcome.dataset.totalRows)} 行
                {outcome.dataset.isComplete === false ? " · 未取全" : ""}
              </span>
            </div>
            <DownloadCsv rows={outcome.dataset.rows} />
          </div>
          <ResultView outcome={outcome} />
        </section>
      )}

      {/* 执行过的 SQL */}
      {outcome.query && (
        <section className="rounded-xl border border-slate-200 bg-white">
          <Collapsible
            icon={<Code2 className="h-3.5 w-3.5" />}
            title="执行的 SQL"
            hint={outcome.query.limitAppended ? "已自动追加 LIMIT" : undefined}
            defaultOpen={false}
          >
            <div className="space-y-2">
              {outcome.query.sql && outcome.query.sql.trim() !== outcome.query.executedSql.trim() && (
                <SqlBlock label="Agent 生成" sql={outcome.query.sql} />
              )}
              <SqlBlock label="实际执行（含权限改写）" sql={outcome.query.executedSql} tone="emerald" />
            </div>
          </Collapsible>
        </section>
      )}

      {/* 依据：用了哪些表 / 指标 / 术语 */}
      {outcome.evidence && <EvidenceSection evidence={outcome.evidence} />}

      {/* 权限改写 */}
      {outcome.query && <PolicySection query={outcome.query} />}

      {/* 提醒 */}
      {outcome.warnings && outcome.warnings.length > 0 && (
        <section className="rounded-xl border border-amber-200 bg-amber-50/60 p-3.5">
          <div className="mb-1.5 flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
            <h3 className="text-[12px] font-semibold uppercase tracking-wide text-amber-800">需要注意</h3>
          </div>
          <ul className="space-y-1 text-[12.5px] leading-relaxed text-amber-900">
            {outcome.warnings.map((w) => (
              <li key={w} className="flex gap-1.5">
                <span className="text-amber-500">·</span>
                <span>{w}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 本轮结果集清单 */

/**
 * 本轮全部结果集（按执行顺序）+ 切换查看。
 *
 * 为什么需要它：`dataset` 是「最后一次 execute_sql」。一轮追问里，模型答话前
 * 常常还要补一次核对（1 行的口径表），于是右栏最显眼的「结果」永远不是用户要的那张明细。
 * 不猜、不按规则挑：把每次查询的行数 / 列数 / 备注摆出来，用户点哪张看哪张。
 *
 * 只有一次查询时整段隐藏 —— 那时清单和下面的主结果卡是同一个东西，重复展示只会占地方。
 */
function TurnResultsSection({ outcome }: { outcome: Partial<TaskOutcome> }) {
  const results = outcome.results ?? [];
  const leadRunId = results[results.length - 1]?.runId;
  /** 选中的是「本轮最新的那一张」，还是用户在看历史结果 */
  const [picked, setPicked] = useState<string | null>(leadRunId ?? null);
  /** 被选中那张的翻页追加行（只在用户主动切换时才需要） */
  const [extra, setExtra] = useState<{ runId: string; rows: Record<string, unknown>[]; hasMore: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  if (results.length <= 1) return null;

  const active = results.find((r) => r.runId === picked) ?? results[results.length - 1];
  const isLead = active.runId === leadRunId;
  const rows = active.runId && extra?.runId === active.runId ? [...active.rows, ...extra.rows] : active.rows;
  const hasMore = active.runId && extra?.runId === active.runId ? extra.hasMore : active.hasMore;

  const pick = (runId: string | undefined) => {
    setError("");
    setPicked(runId ?? null);
  };

  const loadMore = async () => {
    if (!active.runId) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/query-runs/${encodeURIComponent(active.runId)}?offset=${rows.length}&limit=100`);
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status === 410) {
        setError("结果表已过期，数据取不到了（保留 24 小时）");
        return;
      }
      if (!res.ok) {
        setError(String(body.error ?? "加载失败"));
        return;
      }
      const next = (body.rows as Record<string, unknown>[]) ?? [];
      setExtra({ runId: active.runId, rows: [...rows, ...next], hasMore: body.hasMore === true });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-200 px-3.5 py-2.5">
        <div className="flex items-center gap-1.5">
          <Table2 className="h-3.5 w-3.5 text-slate-400" />
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">本轮结果集</h3>
        </div>
        <span className="num text-[11px] text-slate-400">共 {results.length} 次查询</span>
      </div>

      <ul className="divide-y divide-slate-100">
        {results.map((r) => {
          const isActive = r.runId === active.runId;
          return (
            <li key={`${r.index}-${r.runId ?? "snapshot"}`}>
              <button
                type="button"
                onClick={() => pick(r.runId)}
                aria-pressed={isActive}
                className={cn(
                  "flex w-full items-baseline gap-2 px-3.5 py-2 text-left transition-colors",
                  isActive ? "bg-brand-50/60" : "hover:bg-slate-50",
                )}
              >
                <span className={cn("num w-4 shrink-0 text-[10.5px]", isActive ? "text-brand-700" : "text-slate-400")}>
                  {r.index}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={cn("block truncate text-[12px]", isActive ? "font-medium text-slate-900" : "text-slate-700")}>
                    {r.label}
                  </span>
                  <span className="num text-[10.5px] text-slate-400">
                    {formatNumber(r.totalRows)} 行 · {r.columns.length} 列
                    {r.isComplete === false ? " · 已截断" : ""}
                    {r.runId ? "" : " · 未落盘"}
                  </span>
                </span>
                {isLead && <span className="badge-slate shrink-0 text-[10px]">最后一查</span>}
              </button>
            </li>
          );
        })}
      </ul>

      {/* 选中的不是最后一张时，才需要把它的数据补出来（最后一张就是下面的主结果卡） */}
      {!isLead && (
        <div className="border-t border-slate-200">
          <div className="flex items-center justify-between px-3.5 py-1.5">
            <span className="text-[11px] text-slate-500">正在查看第 {active.index} 次查询</span>
            <button type="button" onClick={() => pick(leadRunId)} className="text-[11px] text-brand-700 hover:underline">
              回到最后一次查询
            </button>
          </div>
          <div className="px-3 pb-3">
            <ResultTable rows={rows.slice(0, 200)} />
            {hasMore && (
              <button
                type="button"
                onClick={loadMore}
                disabled={loading}
                className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-slate-200 py-1.5 text-[11.5px] text-slate-600 hover:bg-slate-50 disabled:opacity-60"
              >
                {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ChevronDown className="h-3.5 w-3.5" />}
                加载更多（已显示 {rows.length} / {formatNumber(active.totalRows)} 行）
              </button>
            )}
            {error && <p className="mt-1 text-[11px] text-rose-600">{error}</p>}
          </div>
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ 结果视图 */

function ResultView({ outcome }: { outcome: Partial<TaskOutcome> }) {
  const [tab, setTab] = useState<"chart" | "table">(outcome.chart?.type && outcome.chart.type !== "table" ? "chart" : "table");
  const rows = outcome.dataset?.rows ?? [];
  const chart = outcome.chart ?? { type: "table" as const };
  const canChart = chart.type !== "table" && chart.xField && (chart.yFields?.length ?? 0) > 0 && rows.length > 0;

  return (
    <>
      {canChart && (
        <div className="flex items-center border-b border-slate-100 px-2">
          {(
            [
              { key: "chart", label: "图表", icon: BarChart3 },
              { key: "table", label: "数据表", icon: Table2 },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(t.key)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 border-b-2 px-2.5 text-[12px] font-medium transition-colors",
                  active ? "border-brand-800 text-brand-800" : "border-transparent text-slate-500 hover:text-slate-800",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>
      )}
      <div className="p-3">
        {tab === "chart" && canChart ? <ChartView outcome={outcome} /> : <ResultTable rows={rows} />}
      </div>
    </>
  );
}

function ChartView({ outcome }: { outcome: Partial<TaskOutcome> }) {
  const rows = outcome.dataset?.rows ?? [];
  const chart = outcome.chart ?? { type: "table" as const };
  const x = chart.xField ?? "";
  const ys = chart.yFields ?? [];
  const data = rows.slice(0, 80).map((r) => {
    const o: Record<string, unknown> = { __x: String(r[x] ?? "") };
    for (const y of ys) o[y] = toNumber(r[y]);
    return o;
  });

  if (chart.type === "kpi") {
    const key = ys[0];
    return (
      <div className="flex flex-col items-center justify-center py-8">
        <span className="text-[12px] text-slate-500">{key}</span>
        <span className="num mt-1 text-[32px] font-semibold tracking-tight text-slate-900">
          {shortNum(toNumber(rows[0]?.[key]))}
        </span>
      </div>
    );
  }

  if (chart.type === "pie") {
    const y = ys[0];
    const pieData = data.slice(0, 8).map((d) => ({ name: String(d.__x), value: Number(d[y]) }));
    return (
      <div className="flex flex-col items-center gap-3 sm:flex-row sm:justify-center">
        <div className="h-[240px] w-full sm:w-[300px]">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie data={pieData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={88} innerRadius={44} paddingAngle={1} isAnimationActive={false}>
                {pieData.map((_, i) => (
                  <Cell key={i} fill={PALETTE[i % PALETTE.length]} stroke="#fff" strokeWidth={1.5} />
                ))}
              </Pie>
              <Tooltip formatter={(v) => shortNum(Number(v))} contentStyle={TOOLTIP_STYLE} />
            </PieChart>
          </ResponsiveContainer>
        </div>
        <ul className="w-full max-w-[220px] space-y-1.5">
          {pieData.map((d, i) => {
            const total = pieData.reduce((s, x) => s + x.value, 0) || 1;
            return (
              <li key={d.name} className="flex items-center gap-2 text-[12px]">
                <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: PALETTE[i % PALETTE.length] }} />
                <span className="min-w-0 flex-1 truncate text-slate-700">{d.name}</span>
                <span className="num text-slate-500">{((d.value / total) * 100).toFixed(1)}%</span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div style={{ width: "100%", height: 280, minWidth: 0 }}>
      <ResponsiveContainer width="100%" height="100%">
        {chart.type === "line" ? (
          <LineChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: 4 }}>
            <CartesianGrid stroke="#eef2f7" vertical={false} />
            <XAxis dataKey="__x" tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={{ stroke: "#e2e8f0" }} minTickGap={16} />
            <YAxis tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={false} width={64} tickFormatter={(v) => shortNum(v)} />
            <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v) => shortNum(Number(v))} />
            {ys.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
            {ys.map((y, i) => (
              <Line key={y} type="monotone" dataKey={y} stroke={PALETTE[i % PALETTE.length]} strokeWidth={2}
                dot={data.length <= 20 ? { r: 2.5 } : false} activeDot={{ r: 4 }} name={y} isAnimationActive={false} />
            ))}
          </LineChart>
        ) : (
          <BarChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: 4 }}>
            <CartesianGrid stroke="#eef2f7" vertical={false} />
            <XAxis dataKey="__x" tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={{ stroke: "#e2e8f0" }}
              interval={0} angle={data.length > 10 ? -25 : 0} textAnchor={data.length > 10 ? "end" : "middle"} height={data.length > 10 ? 56 : 30} />
            <YAxis tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={false} width={64} tickFormatter={(v) => shortNum(v)} />
            <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v) => shortNum(Number(v))} cursor={{ fill: "rgba(30,64,175,0.05)" }} />
            {ys.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
            {ys.map((y, i) => (
              <Bar key={y} dataKey={y} fill={PALETTE[i % PALETTE.length]} radius={[3, 3, 0, 0]} maxBarSize={44} name={y} isAnimationActive={false} />
            ))}
          </BarChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}

function ResultTable({ rows }: { rows: Record<string, unknown>[] }) {
  if (rows.length === 0) {
    return <p className="py-6 text-center text-[12.5px] text-slate-400">没有返回数据行</p>;
  }
  const keys = Object.keys(rows[0]);
  return (
    <div className="max-h-[420px] overflow-auto rounded-lg border border-slate-200">
      <table className="data-table">
        <thead>
          <tr>
            {keys.map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, 200).map((r, i) => (
            <tr key={i}>
              {keys.map((k) => (
                <td
                  key={k}
                  className={cn(
                    typeof r[k] === "number" ? "num text-right" : "",
                    /^\d+(\.\d+)?$/.test(String(r[k] ?? "")) ? "num text-right" : "",
                  )}
                >
                  {formatCell(r[k])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ 依据 */

function EvidenceSection({ evidence }: { evidence: NonNullable<TaskOutcome["evidence"]> }) {
  const empty = evidence.tables.length === 0 && evidence.metrics.length === 0;
  if (empty) return null;
  return (
    <section className="rounded-xl border border-slate-200 bg-white">
      <Collapsible icon={<Link2 className="h-3.5 w-3.5" />} title="口径与依据" defaultOpen>
        <div className="space-y-3">
          {evidence.metrics.length > 0 && (
            <div>
              <p className="mb-1 text-[11.5px] font-medium text-slate-500">指标口径</p>
              <ul className="space-y-1">
                {evidence.metrics.map((m) => (
                  <li key={m.id ?? m.name} className="rounded-lg bg-violet-50/60 px-2.5 py-1.5 text-[12px]">
                    <span className="font-medium text-violet-900">{m.name}</span>
                    {m.agg && <span className="ml-1.5 text-violet-700">{m.agg}</span>}
                    {m.expression && <span className="num ml-1.5 text-[11.5px] text-slate-600">{m.expression}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {evidence.tables.length > 0 && (
            <div>
              <p className="mb-1 text-[11.5px] font-medium text-slate-500">用到的表</p>
              <ul className="space-y-1">
                {evidence.tables.slice(0, 12).map((t, i) => (
                  /**
                   * key 必须**全局唯一**。拼接里 `objectId` 与 `schemaName` 之间原先漏了分隔符，
                   * `obj_xxx` + `pd.public_da_tie_line_plan` 会粘成一个串；一旦同一张表在不同来源
                   * 出现两次（search_assets 与 get_table_detail 都登记过），就会撞成重复 key。
                   * 这里用显式分隔符 + 下标兜底：即使上游数据有重复，渲染也不会炸。
                   */
                  <li
                    key={evidenceTableKey(t, i)}
                    className="flex flex-wrap items-baseline gap-x-2 text-[12px]"
                  >
                    <span className="badge-blue">
                      <Table2 className="h-3 w-3" />
                      {t.schemaName && t.schemaName !== "main" ? `${t.schemaName}.` : ""}
                      {t.name}
                    </span>
                    {t.certified && <span className="badge-amber">已认证</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}


          {evidence.unmatchedTokens.length > 0 && (
            <div className="flex items-start gap-1.5 rounded-lg bg-amber-50 px-2.5 py-2 text-[12px] text-amber-900">
              <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
              <span>
                这些说法在治理资产里没有对应项：<span className="font-medium">{evidence.unmatchedTokens.join("、")}</span>
                。如果结论与预期不符，可能是缺少相应的表 / 字段 / 指标口径。
              </span>
            </div>
          )}
        </div>
      </Collapsible>
    </section>
  );
}

/* ------------------------------------------------------------------ 权限 */

function PolicySection({ query }: { query: NonNullable<TaskOutcome["query"]> }) {
  const hasRow = query.rowFilters.length > 0;
  const hasMask = query.columnMasks.length > 0;
  const hasDefault = query.defaultFilters.length > 0;
  if (!hasRow && !hasMask && !hasDefault) return null;

  return (
    <section className="rounded-xl border border-blue-200 bg-blue-50/50 p-3.5">
      <div className="mb-2 flex items-center gap-1.5">
        <ShieldCheck className="h-3.5 w-3.5 text-blue-700" />
        <h3 className="text-[12px] font-semibold uppercase tracking-wide text-blue-800">数据权限已生效</h3>
      </div>
      <ul className="space-y-1 text-[12px] leading-relaxed text-blue-900">
        {query.rowFilters.map((f, i) => (
          <li key={`r${i}`} className="flex items-start gap-1.5">
            <Filter className="mt-0.5 h-3 w-3 shrink-0" />
            <span>
              行级过滤：
              <span className="num">{f.column}</span> {opText(f.operator)} [{f.values.join(", ") || "按授权解析"}] · {f.scopeName}
              {f.table ? ` · ${f.table}` : ""}
            </span>
          </li>
        ))}
        {query.defaultFilters.map((f, i) => (
          <li key={`d${i}`} className="flex items-start gap-1.5">
            <Filter className="mt-0.5 h-3 w-3 shrink-0" />
            <span>
              表级默认筛选：<span className="num">{f.table}</span> <span className="num text-[11.5px]">{f.sql}</span>
            </span>
          </li>
        ))}
        {query.columnMasks.map((m, i) => (
          <li key={`m${i}`} className="flex items-start gap-1.5">
            <EyeOff className="mt-0.5 h-3 w-3 shrink-0" />
            <span>
              列级脱敏：<span className="num">{m.column}</span> {m.action === "mask" ? "已遮蔽" : "禁止访问"} · {m.scopeName}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------------------------------------------ 小组件 */

function Collapsible({
  icon,
  title,
  hint,
  children,
  defaultOpen,
}: {
  icon: React.ReactNode;
  title: string;
  hint?: string;
  children: React.ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-3.5 py-2.5 text-left"
      >
        <ChevronRight className={cn("h-3.5 w-3.5 text-slate-400 transition-transform", open && "rotate-90")} />
        <span className="text-slate-400">{icon}</span>
        <span className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">{title}</span>
        {hint && <span className="badge-slate ml-1">{hint}</span>}
      </button>
      {open && <div className="px-3.5 pb-3.5">{children}</div>}
    </div>
  );
}

function SqlBlock({ sql, label, tone }: { sql: string; label: string; tone?: "emerald" }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sql);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用时静默失败 */
    }
  };
  return (
    <div className={cn("rounded-lg border", tone === "emerald" ? "border-emerald-200 bg-emerald-50/40" : "border-slate-200 bg-slate-50")}>
      <div className="flex items-center justify-between px-2.5 py-1.5">
        <span className={cn("text-[11px] font-medium", tone === "emerald" ? "text-emerald-800" : "text-slate-600")}>
          {label}
        </span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-white hover:text-slate-800"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="num max-h-[320px] overflow-auto px-2.5 pb-2.5 text-[11.5px] leading-relaxed text-slate-800">
        {sql}
      </pre>
    </div>
  );
}

function DownloadCsv({ rows }: { rows: Record<string, unknown>[] }) {
  const download = () => {
    const keys = Object.keys(rows[0] ?? {});
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [keys.join(","), ...rows.map((r) => keys.map((k) => esc(r[k])).join(","))].join("\n");
    const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "task-result.csv";
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <button type="button" onClick={download} className="btn-ghost btn-sm">
      <Download className="h-3.5 w-3.5" />
      CSV
    </button>
  );
}

/* ------------------------------------------------------------------ 格式化 */

function toNumber(v: unknown): number {
  if (typeof v === "number") return v;
  const n = Number(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function shortNum(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${(v / 1e8).toFixed(1)}亿`;
  if (abs >= 1e4) return `${(v / 1e4).toFixed(abs >= 1e6 ? 0 : 1)}万`;
  return String(Math.round(v * 100) / 100);
}

function formatCell(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "number") return formatNumber(v, 4);
  return String(v);
}

function opText(op: string): string {
  return op === "in" ? "∈" : op === "not_in" ? "∉" : op;
}
