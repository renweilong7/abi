"use client";

/**
 * 轨迹视图：参照 DSH 的执行轨迹设计。
 *
 * 结构（自上而下）：
 *   ① 统计头：时长 / 步骤数 / token
 *   ② 甘特条：按 span 的真实 startMs + durationMs 画出时间轴，颜色区分环节类型
 *   ③ 明细列表：每一步一行，左侧类型徽标 + 标题 + 摘要，可展开看输入输出
 *
 * 关键：所有时长都是服务端实测的，不是前端定时器假装出来的进度。
 */
import { useMemo, useState } from "react";
import {
  ChevronRight,
  Clock,
  Coins,
  ListTree,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  MinusCircle,
  ShieldCheck,
  Search,
  FileText,
  Cpu,
  Network,
  GitMerge,
  Calculator,
  ShieldAlert,
  RotateCcw,
  Wrench,
  ArrowDown,
  MessageSquare,
} from "lucide-react";
import { cn } from "@/components/ui/cn";
import { TRACE_KIND_META, type Trace, type TraceKind, type TraceSpan } from "./trace-types";

const KIND_ICON: Record<TraceKind, React.ComponentType<{ className?: string }>> = {
  auth: ShieldCheck,
  recall: Search,
  intent: ArrowDown,
  reply: MessageSquare,
  prompt: FileText,
  llm: Cpu,
  plan: FileText,
  wide: Network,
  calc: GitMerge,
  fixup: Wrench,
  guard: ShieldAlert,
  policy: ShieldCheck,
  execute: ListTree,
  fallback: RotateCcw,
};

const STATUS_ICON = {
  ok: CheckCircle2,
  warn: AlertTriangle,
  error: XCircle,
  skipped: MinusCircle,
} as const;

const STATUS_STYLE = {
  ok: "text-emerald-600",
  warn: "text-amber-600",
  error: "text-red-600",
  skipped: "text-slate-400",
} as const;

/** 毫秒格式化：<1s 显示 ms，否则 x.xs */
function ms(v: number): string {
  if (v < 1000) return `${v}ms`;
  return `${(v / 1000).toFixed(1)}s`;
}

export function TracePanel({ trace }: { trace: Trace }) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const spans = trace.spans;
  const total = Math.max(trace.totalMs, 1);
  const tokenSum = spans.reduce((n, s) => n + (s.tokens ?? 0), 0);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  // 甘特条：把每个 span 映射成横向位置与宽度
  const bars = useMemo(
    () =>
      spans.map((s) => {
        const left = (s.startMs / total) * 100;
        const width = Math.max((s.durationMs / total) * 100, 0.6);
        return { span: s, left, width };
      }),
    [spans, total],
  );

  return (
    <div className="rounded-xl border border-slate-200 bg-white">
      {/* 统计头 */}
      <div className="flex flex-wrap items-center gap-4 border-b border-slate-100 px-4 py-2.5 text-[12px] text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 text-slate-400" />
          总耗时 <span className="num font-medium text-slate-900">{ms(trace.totalMs)}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <ListTree className="h-3.5 w-3.5 text-slate-400" />
          步骤 <span className="num font-medium text-slate-900">{spans.length}</span>
        </span>
        {tokenSum > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <Coins className="h-3.5 w-3.5 text-slate-400" />
            tokens <span className="num font-medium text-slate-900">{tokenSum}</span>
          </span>
        )}
        <span className="ml-auto">
          {trace.twoStage ? (
            <span className="badge-blue">两阶段宽表</span>
          ) : (
            <span className="badge-slate">单阶段</span>
          )}
        </span>
      </div>

      {/* 甘特条 */}
      <div className="border-b border-slate-100 px-4 py-3">
        <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-100">
          {bars.map(({ span, left, width }) => (
            <div
              key={span.id}
              className={cn(
                "absolute top-0 h-full rounded-full transition-[opacity]",
                TRACE_KIND_META[span.kind]?.color ?? "bg-slate-400",
                span.status === "error" && "bg-red-500",
                span.status === "warn" && "opacity-80",
              )}
              style={{ left: `${left}%`, width: `${width}%` }}
              title={`${span.title} · ${ms(span.durationMs)}`}
            />
          ))}
        </div>
        {/* 图例 */}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          {Array.from(new Set(spans.map((s) => s.kind))).map((k) => (
            <span key={k} className="inline-flex items-center gap-1 text-[11px] text-slate-500">
              <span className={cn("h-2 w-2 rounded-full", TRACE_KIND_META[k]?.color)} />
              {TRACE_KIND_META[k]?.label ?? k}
            </span>
          ))}
        </div>
      </div>

      {/* 明细列表 */}
      <ol className="divide-y divide-slate-100">
        {spans.map((s) => (
          <TraceRow key={s.id} span={s} open={expanded.has(s.id)} onToggle={() => toggle(s.id)} total={total} />
        ))}
      </ol>
    </div>
  );
}

function TraceRow({
  span,
  open,
  onToggle,
  total,
}: {
  span: TraceSpan;
  open: boolean;
  onToggle: () => void;
  total: number;
}) {
  const Icon = KIND_ICON[span.kind] ?? FileText;
  const StatusIcon = STATUS_ICON[span.status];
  const hasDetail = Boolean(span.detail?.length);

  return (
    <li>
      <button
        type="button"
        onClick={hasDetail ? onToggle : undefined}
        aria-expanded={hasDetail ? open : undefined}
        className={cn(
          "flex w-full items-start gap-2.5 px-4 py-2 text-left transition-colors",
          hasDetail ? "cursor-pointer hover:bg-slate-50" : "cursor-default",
        )}
      >
        <ChevronRight
          className={cn(
            "mt-0.5 h-3.5 w-3.5 shrink-0",
            hasDetail ? "text-slate-400" : "text-transparent",
            open && "rotate-90",
          )}
        />
        <span
          className={cn(
            "mt-0.5 inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium",
            "bg-slate-100 text-slate-600",
          )}
        >
          <Icon className="h-3 w-3" />
          {TRACE_KIND_META[span.kind]?.label ?? span.kind}
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-[12.5px] font-medium text-slate-800">{span.title}</span>
            {span.summary && <span className="text-[12px] text-slate-500">{span.summary}</span>}
          </span>
          {/* 时间轴刻度 */}
          <span className="mt-1 flex items-center gap-2">
            <span className="relative h-1 w-24 overflow-hidden rounded-full bg-slate-100">
              <span
                className={cn("absolute top-0 h-full rounded-full", TRACE_KIND_META[span.kind]?.color ?? "bg-slate-400")}
                style={{
                  left: `${(span.startMs / total) * 100}%`,
                  width: `${Math.max((span.durationMs / total) * 100, 2)}%`,
                }}
              />
            </span>
            <span className="num text-[11px] text-slate-400">{ms(span.durationMs)}</span>
            {span.tokens ? <span className="num text-[11px] text-slate-400">{span.tokens} tk</span> : null}
          </span>
        </span>

        <StatusIcon className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", STATUS_STYLE[span.status])} aria-label={span.status} />
      </button>

      {open && hasDetail && (
        <div className="ml-[3.25rem] mr-4 mb-2.5 space-y-1.5 rounded-lg bg-slate-50 px-3 py-2">
          {span.detail!.map((d, i) => (
            <div key={i} className="flex gap-2 text-[11.5px]">
              <span className="w-20 shrink-0 text-slate-500">{d.label}</span>
              <pre
                className={cn(
                  "min-w-0 flex-1 whitespace-pre-wrap break-all",
                  d.mono ? "font-mono text-[11px] text-slate-700" : "text-slate-700",
                )}
              >
                {d.value}
              </pre>
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

/** 没有轨迹时的占位（老会话回放） */
export function TraceEmpty() {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-4 py-8 text-center">
      <ListTree className="mx-auto h-5 w-5 text-slate-300" />
      <p className="mt-2 text-[12.5px] text-slate-500">这条记录没有执行轨迹</p>
      <p className="mt-0.5 text-[11.5px] text-slate-400">轨迹从本次升级后的问数开始记录</p>
    </div>
  );
}
