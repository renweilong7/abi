"use client";

/**
 * 步骤的输入 / 输出渲染器（轨迹面板与会话轨迹共用）。
 *
 * 三步渲染，从「一眼能看懂的」到「调试要看的」：
 *   ① 指标行：一行一个统计（表数、置信度、耗时 …），带语义色
 *   ② 结构化表格：召回的候选表、宽表的 JOIN 决策、结果列 …
 *   ③ 文本块：SQL、prompt、命中词、提示 …（长内容默认折叠，可复制）
 *
 * 老记录只有扁平的 detail 键值对，spanOutput() 会把它归一成 ③ 的形态，
 * 所以这里不需要为历史数据写第二套渲染。
 */
import { useState } from "react";
import { ChevronRight, Copy, Check, ArrowRight, User, Bot, Settings2 } from "lucide-react";
import { cn } from "@/components/ui/cn";
import {
  spanOutput,
  type TraceMessage,
  type TraceOutput,
  type TraceSection,
  type TraceSpan,
  type TraceTable,
} from "./trace-types";

const TONE_TEXT: Record<NonNullable<TraceSection["tone"]>, string> = {
  default: "text-slate-800",
  muted: "text-slate-500",
  warn: "text-amber-700",
  error: "text-red-700",
  success: "text-emerald-700",
};

const TONE_CELL: Record<NonNullable<TraceSection["tone"]>, string> = {
  default: "text-slate-700",
  muted: "text-slate-400",
  warn: "bg-amber-50 text-amber-800",
  error: "bg-red-50 text-red-700",
  success: "text-emerald-700 font-medium",
};

/** 折叠里的内容计数，用在「输入 / 输出」标题上 */
function countOf(o?: TraceOutput): number {
  if (!o) return 0;
  return (o.metrics?.length ?? 0) + (o.tables?.length ?? 0) + (o.sections?.length ?? 0) + (o.messages?.length ?? 0);
}

/**
 * 一步的输入输出。
 *
 * layout 决定排布：
 *   split  —— 左右分栏「输入 → 输出」，用于整页的轨迹视图（宽）
 *   stack  —— 上下堆叠，用于对话里的折叠面板（窄，左右分栏会把表格压扁）
 */
export function SpanIO({ span, dense = false, layout = "split" }: { span: TraceSpan; dense?: boolean; layout?: "split" | "stack" }) {
  const output = spanOutput(span);
  if (!span.input && !output) return null;
  const split = layout === "split";

  return (
    <div className={cn("grid gap-2", split && !dense && "md:grid-cols-2")}>
      <IOColumn label="输入" output={span.input} direction="in" dense={dense} compact={!split} />
      <IOColumn label="输出" output={output} direction="out" dense={dense} compact={!split} />
    </div>
  );
}

function IOColumn({
  label,
  output,
  direction,
  dense,
  compact,
}: {
  label: string;
  output?: TraceOutput;
  direction: "in" | "out";
  dense: boolean;
  /** 窄容器：表格隐藏次要列（分数构成 / 命中原因收进 tooltip） */
  compact: boolean;
}) {
  const arrow = direction === "in" ? ArrowRight : undefined;
  const n = countOf(output);
  return (
    <section
      className={cn(
        "min-w-0 rounded-lg ring-1 ring-inset",
        direction === "in" ? "bg-slate-50/80 ring-slate-200" : "bg-white ring-slate-200",
      )}
    >
      <header className="flex items-center gap-1.5 border-b border-slate-200/70 px-2 py-1">
        {arrow ? <ArrowRight className="h-3 w-3 text-slate-400" /> : null}
        <h4 className="text-[11px] font-semibold tracking-wide text-slate-600">{label}</h4>
        {n > 0 && <span className="num text-[10.5px] text-slate-400">{n} 项</span>}
        {output?.summary && direction === "out" && (
          <span className="ml-auto max-w-[60%] truncate text-[10.5px] text-slate-400" title={output.summary}>
            {output.summary}
          </span>
        )}
      </header>
      <div className={cn("space-y-1.5 px-2 py-1.5", dense && "space-y-1")}>
        {n === 0 ? (
          <p className="py-0.5 text-[11px] text-slate-400">（本步没有记录{label}）</p>
        ) : (
          <>
            {output?.metrics?.length ? <Metrics items={output.metrics} /> : null}
            {output?.messages?.length ? <Messages items={output.messages} /> : null}
            {output?.tables?.map((t, i) => (
              <DataTable key={`t${i}`} table={t} dense={dense} compact={compact} />
            ))}
            {output?.sections?.map((s, i) => (
              <TextSection key={`s${i}`} section={s} dense={dense} />
            ))}
          </>
        )}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ 指标行 */

function Metrics({ items }: { items: NonNullable<TraceOutput["metrics"]> }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
      {items.map((m, i) => (
        <div key={i} className="contents">
          <dt className="whitespace-nowrap text-[11px] text-slate-500">{m.label}</dt>
          <dd className={cn("min-w-0 break-words text-[11px] leading-snug", TONE_TEXT[m.tone ?? "default"])}>{m.value || "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

/* ------------------------------------------------------------------ 消息列表 */

const ROLE_META: Record<TraceMessage["role"], { label: string; icon: typeof User; box: string }> = {
  system: { label: "system", icon: Settings2, box: "border-violet-200 bg-violet-50/60 text-violet-900" },
  user: { label: "user", icon: User, box: "border-sky-200 bg-sky-50/60 text-sky-900" },
  assistant: { label: "assistant", icon: Bot, box: "border-emerald-200 bg-emerald-50/50 text-emerald-900" },
};

/**
 * 真正发给模型的消息，**一条一张卡片**。
 *
 * 这里刻意不拼「【系统提示词】…【对话】…」那种整段文本：
 * 那样看到的是「一坨 prompt」，会让人误以为请求里只有一条消息。
 * 每条标出 role、序号、字符数，长内容折叠后可展开全文。
 */
function Messages({ items }: { items: TraceMessage[] }) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1 text-[10px] text-slate-500">
        <span className="font-medium">messages</span>
        <span className="num">共 {items.length} 条</span>
        <span className="text-slate-400">（实际请求体，按顺序发送）</span>
      </div>
      {items.map((m, i) => (
        <MessageCard key={i} message={m} index={i} />
      ))}
    </div>
  );
}

function MessageCard({ message, index }: { message: TraceMessage; index: number }) {
  const meta = ROLE_META[message.role] ?? ROLE_META.user;
  const Icon = meta.icon;
  const long = message.content.length > 240 || message.content.includes("\n");
  const [open, setOpen] = useState(!long);
  const [copied, setCopied] = useState(false);

  return (
    <div className="rounded-md bg-white ring-1 ring-inset ring-slate-200">
      <div className="flex items-center gap-1.5 px-1.5 py-0.5">
        <span className={cn("inline-flex items-center gap-1 rounded border px-1 py-0 text-[9.5px] font-medium", meta.box)}>
          <Icon className="h-2.5 w-2.5" />
          {meta.label}
        </span>
        <span className="num text-[9.5px] text-slate-400">#{index + 1}</span>
        <span className="num text-[9.5px] text-slate-400">{message.content.length} 字符</span>
        <div className="ml-auto flex items-center gap-1">
          {long && (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="inline-flex items-center gap-0.5 text-[9.5px] font-medium text-slate-500 hover:text-slate-800"
            >
              <ChevronRight className={cn("h-2.5 w-2.5 transition-transform", open && "rotate-90")} />
              {open ? "收起" : "展开全文"}
            </button>
          )}
          <button
            type="button"
            title="复制"
            aria-label={`复制第 ${index + 1} 条消息`}
            onClick={() => {
              void navigator.clipboard?.writeText(message.content);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
            className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            {copied ? <Check className="h-2.5 w-2.5 text-emerald-600" /> : <Copy className="h-2.5 w-2.5" />}
          </button>
        </div>
      </div>
      <pre
        className={cn(
          "overflow-auto whitespace-pre-wrap break-all border-t border-slate-200/70 px-1.5 py-1 font-mono text-[10.5px] leading-relaxed",
          open ? "max-h-[320px]" : "max-h-[110px]",
          "text-slate-700",
        )}
      >
        {message.content || "（空）"}
      </pre>
    </div>
  );
}

/* ------------------------------------------------------------------ 文本块 */

function TextSection({ section, dense }: { section: TraceSection; dense: boolean }) {
  const [open, setOpen] = useState(!section.collapsed);
  const [copied, setCopied] = useState(false);
  const long = section.value.length > 120 || section.value.includes("\n");
  const preview =
    section.value.length > 800 && !open ? `${section.value.slice(0, 800)}…` : section.value;

  return (
    <div className="rounded-md bg-slate-50/80 ring-1 ring-inset ring-slate-200/70">
      <div className="flex items-center gap-1 px-1.5 py-0.5">
        {long ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-slate-500 hover:text-slate-800"
          >
            <ChevronRight className={cn("h-2.5 w-2.5 transition-transform", open && "rotate-90")} />
            {section.label}
          </button>
        ) : (
          <span className="text-[10.5px] font-medium text-slate-500">{section.label}</span>
        )}
        <span className={cn("ml-auto num text-[10px] text-slate-400", section.tone === "warn" && "text-amber-600", section.tone === "error" && "text-red-600")}>
          {section.mono ? `${section.value.length} 字符` : ""}
        </span>
        <button
          type="button"
          title="复制"
          aria-label={`复制${section.label}`}
          onClick={() => {
            void navigator.clipboard?.writeText(section.value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
          className="rounded p-0.5 text-slate-400 hover:bg-white hover:text-slate-700"
        >
          {copied ? <Check className="h-2.5 w-2.5 text-emerald-600" /> : <Copy className="h-2.5 w-2.5" />}
        </button>
      </div>
      <pre
        className={cn(
          "max-h-[280px] overflow-auto whitespace-pre-wrap break-all border-t border-slate-200/70 px-1.5 py-1 text-[10.5px] leading-relaxed",
          section.mono ? "font-mono" : "font-sans",
          TONE_TEXT[section.tone ?? "default"],
          dense && "max-h-[200px]",
        )}
      >
        {preview || "—"}
      </pre>
    </div>
  );
}

/* ------------------------------------------------------------------ 表格 */

function DataTable({ table, dense, compact }: { table: TraceTable; dense: boolean; compact: boolean }) {
  const [all, setAll] = useState(false);
  const limit = dense ? 12 : 30;
  const rows = all ? table.rows : table.rows.slice(0, limit);
  const highlight = new Set(table.highlight ?? []);
  // 窄容器只画前 5 列：轨迹面板里最常见的是「排名 / 表 / 分数 / 状态 / 命中列 / 构成 / 原因」，
  // 把后两列收进 tooltip，否则每列都被挤到只剩几个字
  const cols = compact ? table.columns.map((_, i) => i).slice(0, 5) : table.columns.map((_, i) => i);
  const shownNames = new Set(compact ? table.columns.slice(0, 5) : table.columns);

  if (table.rows.length === 0) {
    return (
      <div className="flex items-baseline gap-1 text-[10.5px] text-slate-400">
        <span className="font-medium text-slate-500">{table.label}</span>
        <span>无记录</span>
        {table.note && <span className="min-w-0 truncate">· {table.note}</span>}
      </div>
    );
  }

  return (
    <div className="rounded-md bg-white ring-1 ring-inset ring-slate-200">
      <div className="flex items-baseline gap-1 px-1.5 py-0.5">
        <span className="text-[10.5px] font-medium text-slate-500">{table.label}</span>
        <span className="num text-[10px] text-slate-400">{table.rows.length} 行</span>
      </div>
      <div className="max-h-[240px] overflow-auto border-t border-slate-200/70">
        <table className="w-full border-collapse text-left text-[10.5px]">
          <thead className="sticky top-0 bg-slate-50/95 backdrop-blur">
            <tr>
              {cols.map((ci) => (
                <th key={ci} className="whitespace-nowrap px-1.5 py-0.5 font-medium text-slate-500">
                  {table.columns[ci]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr
                key={ri}
                className={cn("border-t border-slate-100", highlight.has(ri) && "bg-brand-50/50")}
              >
                {cols.map((ci) => {
                  const cell = r[ci];
                  const tone = table.tones?.[`${ri}:${ci}`];
                  // 紧凑模式下被隐藏的列，挂成 tooltip 不至于丢失信息
                  const extra = compact
                    ? table.columns
                        .map((c, j) => [c, r[j]] as const)
                        .filter(([c, v]) => !shownNames.has(c) && v !== null && v !== undefined && v !== "")
                        .map(([c, v]) => `${c}：${v}`)
                        .join("\n")
                    : "";
                  return (
                    <td
                      key={ci}
                      className={cn(
                        "max-w-[260px] px-1.5 py-0.5 align-top",
                        compact && "max-w-[160px]",
                        ci === 0 && "num",
                        tone ? TONE_CELL[tone] : "text-slate-700",
                        tone === "default" && "text-slate-700",
                      )}
                      title={[cell === null || cell === undefined ? "" : String(cell), extra].filter(Boolean).join("\n\n")}
                    >
                      <span className="line-clamp-2 break-all">{cell === null || cell === undefined || cell === "" ? "—" : String(cell)}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center gap-2 px-1.5 py-1 text-[10px] text-slate-400">
        {table.note && <span className="min-w-0 flex-1 leading-relaxed">{table.note}</span>}
        {table.rows.length > limit && (
          <button
            type="button"
            onClick={() => setAll((v) => !v)}
            className="ml-auto shrink-0 font-medium text-brand-700 hover:underline"
          >
            {all ? "收起" : `显示全部 ${table.rows.length} 行`}
          </button>
        )}
      </div>
    </div>
  );
}
