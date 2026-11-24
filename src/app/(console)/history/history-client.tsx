"use client";

import { Fragment, useState } from "react";
import { Search, ShieldCheck, AlertTriangle, CheckCircle2, XCircle, Code2, Copy, Check, Sparkles } from "lucide-react";
import { PageHeader, EmptyState, StatCard, Badge } from "@/components/ui/primitives";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { cn } from "@/components/ui/cn";

type Item = {
  id: string;
  question: string;
  status: string;
  sql: string;
  guardedSql: string;
  rowCount: number;
  durationMs: number;
  tokens: number;
  errorMessage: string;
  createdAt: number;
  userName: string;
  datasourceName: string;
  context: { metrics?: { name: string }[]; tables?: { name: string }[]; notes?: string[] };
};

const STATUS: Record<string, { label: string; tone: "green" | "amber" | "red" }> = {
  success: { label: "成功", tone: "green" },
  blocked: { label: "已拦截", tone: "amber" },
  error: { label: "失败", tone: "red" },
};

export function HistoryPage({
  items,
  stats,
  isAdmin,
}: {
  items: Item[];
  stats: { total: number; success: number; blocked: number; error: number; avgMs: number; tokens: number };
  isAdmin: boolean;
  canAudit: boolean;
}) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [open, setOpen] = useState<string | null>(null);

  const filtered = items.filter((i) => {
    if (status !== "all" && i.status !== status) return false;
    if (!q) return true;
    const kw = q.toLowerCase();
    return i.question.toLowerCase().includes(kw) || i.sql.toLowerCase().includes(kw) || i.userName.includes(q);
  });

  return (
    <div>
      <PageHeader
        title="问数记录"
        description={isAdmin ? "全部用户近 30 天的问数记录与审计线索：问题、生成的 SQL、命中上下文、耗时与拦截原因。" : "你近 30 天的问数记录，可回放 SQL 与治理上下文。"}
      />

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <StatCard label="近 30 天问数" value={formatNumber(stats.total)} icon={<Sparkles className="h-4 w-4" />} />
        <StatCard label="成功" value={formatNumber(stats.success)} tone="green" icon={<CheckCircle2 className="h-4 w-4" />} />
        <StatCard label="被拦截" value={formatNumber(stats.blocked)} tone="amber" icon={<ShieldCheck className="h-4 w-4" />} />
        <StatCard label="失败" value={formatNumber(stats.error)} tone="slate" icon={<XCircle className="h-4 w-4" />} />
        <StatCard label="平均耗时 / tokens" value={`${stats.avgMs}ms`} sub={`${formatNumber(stats.tokens)} tokens`} tone="violet" />
      </div>

      <div className="mb-3 flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input className="input input-icon" placeholder="搜索问题、SQL 或用户" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索问数记录" />
        </div>
        <select className="select w-[160px]" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="按状态筛选">
          <option value="all">全部状态</option>
          <option value="success">成功</option>
          <option value="blocked">已拦截</option>
          <option value="error">失败</option>
        </select>
      </div>

      {items.length === 0 ? (
        <div className="card">
          <EmptyState icon={<Sparkles className="h-5 w-5" />} title="还没有问数记录" description="去「智能问数」提一个业务问题试试。" />
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>问题</th>
                {isAdmin && <th>用户</th>}
                <th>状态</th>
                <th className="text-right">行数</th>
                <th className="text-right">耗时</th>
                <th>时间</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {filtered.map((i) => {
                const st = STATUS[i.status] ?? STATUS.error;
                return (
                  <Fragment key={i.id}>
                    <tr>
                      <td className="max-w-[380px]">
                        <p className="truncate font-medium text-slate-900">{i.question}</p>
                        <div className="mt-0.5 flex flex-wrap gap-1">
                          {i.context.metrics?.slice(0, 3).map((m) => (
                            <span key={m.name} className="badge-amber">
                              {m.name}
                            </span>
                          ))}
                          {i.context.tables?.slice(0, 3).map((t) => (
                            <span key={t.name} className="badge-slate">
                              {t.name}
                            </span>
                          ))}
                        </div>
                      </td>
                      {isAdmin && <td className="text-slate-600">{i.userName}</td>}
                      <td>
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </td>
                      <td className="num text-right">{i.rowCount}</td>
                      <td className="num text-right">{i.durationMs}ms</td>
                      <td className="whitespace-nowrap text-[12px] text-slate-500">{formatDateTime(i.createdAt)}</td>
                      <td className="text-right">
                        <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setOpen(open === i.id ? null : i.id)} aria-label="查看详情">
                          <Code2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                    {open === i.id && (
                      <tr>
                        <td colSpan={isAdmin ? 7 : 6} className="bg-slate-50">
                          <div className="space-y-2 py-1.5">
                            {i.errorMessage && (
                              <p className={cn("flex items-start gap-1.5 text-[12px]", i.status === "blocked" ? "text-amber-800" : "text-red-700")}>
                                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                {i.errorMessage}
                              </p>
                            )}
                            {i.context.notes && i.context.notes.length > 0 && (
                              <p className="text-[11.5px] text-slate-500">上下文提示：{i.context.notes.join("；")}</p>
                            )}
                            {i.sql && <CodeBlock title="模型生成 SQL" code={i.sql} />}
                            {i.guardedSql && i.guardedSql.trim() !== i.sql.trim() && <CodeBlock title="实际执行 SQL（含权限改写）" code={i.guardedSql} />}
                            {!i.sql && !i.errorMessage && <p className="text-[12px] text-slate-400">无 SQL 记录</p>}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={isAdmin ? 7 : 6} className="py-10 text-center text-slate-400">
                    没有匹配的记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function CodeBlock({ title, code }: { title: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-2.5 py-1">
        <span className="text-[11px] font-medium text-slate-500">{title}</span>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-white"
          onClick={() => {
            void navigator.clipboard?.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="max-h-56 overflow-auto px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-800">{code}</pre>
    </div>
  );
}
