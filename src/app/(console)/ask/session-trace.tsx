"use client";

/**
 * 会话轨迹：整个会话的执行历史，按「轮次（turn）」聚合。
 *
 * 与结果卡片里的单次轨迹不同，这里是**会话级**视图：
 *   每个用户提问 = 一个 turn，turn 下挂这一次问数的全部执行节点
 *   （授权 / 召回 / 模型 / 修复 / 闸门 / 权限 / 执行 …）
 *
 * 参照 DSH 的轨迹页：顶部是统计与轮次总览条，下面按 turn 逐条展开。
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
  ShieldAlert,
  Wrench,
  HelpCircle,
  MessageSquare,
  ArrowDown,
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
  fallback: ArrowDown,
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

function ms(v: number): string {
  if (v < 1000) return `${v}ms`;
  return `${(v / 1000).toFixed(1)}s`;
}

export type Turn = {
  /** 用户消息 id */
  id: string;
  question: string;
  /** 该轮回答的状态与轨迹 */
  status?: "success" | "blocked" | "error" | "clarify" | "reply";
  trace?: Trace;
  createdAt: number;
};

export function SessionTrace({ turns }: { turns: Turn[] }) {
  const [open, setOpen] = useState<Set<string>>(new Set(turns.map((t) => t.id)));

  const stats = useMemo(() => {
    const withTrace = turns.filter((t) => t.trace);
    const totalMs = withTrace.reduce((n, t) => n + (t.trace?.totalMs ?? 0), 0);
    const spans = withTrace.reduce((n, t) => n + (t.trace?.spans.length ?? 0), 0);
    const tokens = withTrace.reduce(
      (n, t) => n + (t.trace?.spans.reduce((m, s) => m + (s.tokens ?? 0), 0) ?? 0),
      0,
    );
    return { totalMs, spans, tokens, traced: withTrace.length };
  }, [turns]);

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  if (turns.length === 0) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white px-4 py-10 text-center">
        <ListTree className="mx-auto h-5 w-5 text-slate-300" />
        <p className="mt-2 text-[13px] text-slate-500">这个会话还没有执行记录</p>
        <p className="mt-0.5 text-[11.5px] text-slate-400">在左侧提问后，这里会按轮次记录每一步执行过程</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* 会话统计 */}
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-[12px] text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <MessageSquare className="h-3.5 w-3.5 text-slate-400" />
          轮次 <span className="num font-medium text-slate-900">{turns.length}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <ListTree className="h-3.5 w-3.5 text-slate-400" />
          执行节点 <span className="num font-medium text-slate-900">{stats.spans}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 text-slate-400" />
          累计耗时 <span className="num font-medium text-slate-900">{ms(stats.totalMs)}</span>
        </span>
        {stats.tokens > 0 && (
          <span className="inline-flex items-center gap-1.5">
            <Coins className="h-3.5 w-3.5 text-slate-400" />
            tokens <span className="num font-medium text-slate-900">{stats.tokens}</span>
          </span>
        )}
      </div>

      {/* 轮次总览条：每轮一条，宽度按耗时占比 */}
      {stats.traced > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3">
          <p className="mb-2 text-[11.5px] font-medium text-slate-500">各轮耗时分布</p>
          <div className="relative flex h-2 w-full overflow-hidden rounded-full bg-slate-100">
            {turns.map((t, i) => {
              const w = t.trace ? (t.trace.totalMs / Math.max(stats.totalMs, 1)) * 100 : 0;
              return (
                <div
                  key={t.id}
                  className={cn(
                    "h-full",
                    i % 2 === 0 ? "bg-brand-600" : "bg-brand-400",
                    t.status === "error" && "bg-red-500",
                    t.status === "blocked" && "bg-amber-500",
                    t.status === "clarify" && "bg-slate-400",
                    t.status === "reply" && "bg-teal-600",
                  )}
                  style={{ width: `${w}%` }}
                  title={`第 ${i + 1} 轮 · ${ms(t.trace?.totalMs ?? 0)}`}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* 按轮次列出 */}
      <ol className="space-y-2">
        {turns.map((t, i) => (
          <li key={t.id}>
            <TurnCard
              index={i + 1}
              turn={t}
              open={open.has(t.id)}
              onToggle={() => toggle(t.id)}
            />
          </li>
        ))}
      </ol>
    </div>
  );
}

function TurnCard({
  index,
  turn,
  open,
  onToggle,
}: {
  index: number;
  turn: Turn;
  open: boolean;
  onToggle: () => void;
}) {
  const trace = turn.trace;
  const status = turn.status ?? "success";
  const StatusIcon =
    status === "success" ? CheckCircle2 : status === "clarify" ? HelpCircle : status === "blocked" ? AlertTriangle : XCircle;
  const statusColor =
    status === "success" ? "text-emerald-600" : status === "clarify" ? "text-slate-400" : status === "blocked" ? "text-amber-600" : "text-red-600";

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-start gap-2.5 px-4 py-2.5 text-left transition-colors hover:bg-slate-50"
      >
        <ChevronRight className={cn("mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform", open && "rotate-90")} />
        <span className="num mt-0.5 shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
          T{index}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-slate-800">{turn.question}</span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-slate-400">
            {trace ? (
              <>
                <span className="num">{trace.spans.length} 个节点</span>
                <span className="num">{ms(trace.totalMs)}</span>
                {trace.twoStage && <span className="text-brand-700">两阶段</span>}
              </>
            ) : (
              <span>无轨迹（升级前的记录）</span>
            )}
            <span>{new Date(turn.createdAt * 1000).toLocaleTimeString("zh-CN", { hour12: false })}</span>
          </span>
        </span>
        <StatusIcon className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", statusColor)} />
      </button>

      {open && trace && (
        <div className="border-t border-slate-100 bg-slate-50/40 px-4 py-2">
          <SpanList trace={trace} />
        </div>
      )}
      {open && !trace && (
        <p className="border-t border-slate-100 px-4 py-2 text-[11.5px] text-slate-400">
          这条记录产生于轨迹功能上线之前，没有执行数据。
        </p>
      )}
    </div>
  );
}

/** turn 内的执行节点列表（这一层不再显示时间轴，直接列节点） */
function SpanList({ trace }: { trace: Trace }) {
  return (
    <ol className="space-y-0.5 py-1">
      {trace.spans.map((s, i) => (
        <SpanRow key={s.id} span={s} isLast={i === trace.spans.length - 1} />
      ))}
    </ol>
  );
}

function SpanRow({ span, isLast }: { span: TraceSpan; isLast: boolean }) {
  const [open, setOpen] = useState(false);
  const Icon = KIND_ICON[span.kind] ?? FileText;
  const StatusIcon = STATUS_ICON[span.status];
  const hasDetail = Boolean(span.detail?.length);

  return (
    <li className="relative pl-5">
      {/* 连接线 */}
      {!isLast && <span className="absolute left-[7px] top-5 h-[calc(100%-10px)] w-px bg-slate-200" aria-hidden />}
      <span
        className={cn(
          "absolute left-0 top-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full ring-2 ring-white",
          span.status === "ok" && "bg-emerald-500",
          span.status === "warn" && "bg-amber-500",
          span.status === "error" && "bg-red-500",
          span.status === "skipped" && "bg-slate-300",
        )}
        aria-hidden
      />
      <button
        type="button"
        onClick={hasDetail ? () => setOpen((v) => !v) : undefined}
        aria-expanded={hasDetail ? open : undefined}
        className={cn(
          "flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-left",
          hasDetail ? "cursor-pointer hover:bg-white" : "cursor-default",
        )}
      >
        <ChevronRight
          className={cn("mt-0.5 h-3 w-3 shrink-0", hasDetail ? "text-slate-400" : "text-transparent", open && "rotate-90")}
        />
        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-slate-600 ring-1 ring-inset ring-slate-200">
          <Icon className="h-3 w-3" />
          {TRACE_KIND_META[span.kind]?.label ?? span.kind}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[12px] text-slate-700">
            {span.title}
            {span.summary && <span className="ml-1.5 text-slate-500">{span.summary}</span>}
          </span>
        </span>
        <span className="num shrink-0 text-[11px] text-slate-400">{ms(span.durationMs)}</span>
        {span.tokens ? <span className="num shrink-0 text-[11px] text-slate-400">{span.tokens} tk</span> : null}
        <StatusIcon className={cn("mt-0.5 h-3 w-3 shrink-0", STATUS_STYLE[span.status])} />
      </button>
      {open && hasDetail && (
        <div className="mb-1 ml-7 mr-2 space-y-1 rounded-md bg-white px-2.5 py-1.5 ring-1 ring-inset ring-slate-200">
          {span.detail!.map((d, i) => (
            <div key={i} className="flex gap-2 text-[11px]">
              <span className="w-16 shrink-0 text-slate-500">{d.label}</span>
              <pre
                className={cn(
                  "min-w-0 flex-1 whitespace-pre-wrap break-all",
                  d.mono ? "font-mono text-[10.5px] text-slate-700" : "text-slate-700",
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
