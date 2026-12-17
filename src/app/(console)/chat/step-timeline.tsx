"use client";

/**
 * 执行步骤时间线
 *
 * 参照「通用 Agent 执行任务」的形态：按阶段分组，每一步一行，状态用图标 + 文字
 * （不只靠颜色，符合设计系统 §7 的反模式）。运行中的步骤有进度条与实时耗时。
 *
 * 设计取舍：
 *   - 不做折叠动画的「猜进度」：步骤状态完全来自服务端事件
 *   - 查资料的多次调用折叠成 `×N`，避免多工具流程摊成十几行
 *   - 每一步的「结论」是 Agent 真正拿到的东西（10 张候选表 / 5 行），而不是「已完成」
 */
import { Check, X, Loader2, Search, Table2, Database, Play, ChevronRight, FileDown, Terminal } from "lucide-react";
import { useState } from "react";
import { cn } from "@/components/ui/cn";
import type { StepPhase, TaskPhase, TaskStep } from "./chat-types";
import { stepLabel } from "./chat-types";

const PHASE_ICON: Record<StepPhase, React.ComponentType<{ className?: string }>> = {
  env: Database,
  discover: Search,
  inspect: Table2,
  execute: Play,
  analyze: Terminal,
  deliver: FileDown,
};

const PHASE_TONE: Record<StepPhase, string> = {
  env: "text-slate-600 bg-slate-100",
  discover: "text-sky-700 bg-sky-50",
  inspect: "text-violet-700 bg-violet-50",
  execute: "text-emerald-700 bg-emerald-50",
  analyze: "text-amber-700 bg-amber-50",
  deliver: "text-brand-700 bg-brand-50",
};

export function StepTimeline({
  phases,
  steps,
  running,
  elapsedMs,
}: {
  phases: TaskPhase[];
  steps: TaskStep[];
  running: boolean;
  elapsedMs: number;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});

  if (steps.length === 0) {
    return (
      <div className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50/60 px-4 py-3.5 text-[13px] text-slate-500">
        <Loader2 className="h-4 w-4 animate-spin text-brand-700" />
        正在把任务交给 Agent…
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {phases.map((p) => {
        const items = steps.filter((s) => s.phase === p.phase);
        if (items.length === 0) return null;
        const Icon = PHASE_ICON[p.phase];
        const done = items.every((s) => s.status !== "running");
        const failed = items.some((s) => s.status === "error");
        return (
          <section key={p.phase}>
            {/* 阶段标题：一眼看出现在在干什么 */}
            <div className="mb-2 flex items-center gap-2">
              <span className={cn("flex h-6 w-6 items-center justify-center rounded-md", PHASE_TONE[p.phase])}>
                <Icon className="h-3.5 w-3.5" />
              </span>
              <h3 className="text-[13px] font-semibold text-slate-800">{p.title}</h3>
              <span className="text-[11.5px] text-slate-400">{p.note}</span>
              <span className="ml-auto text-[11px] text-slate-400">
                {failed ? "有异常" : done ? "完成" : "进行中"}
              </span>
            </div>

            <ol className="space-y-1.5 border-l-2 border-slate-100 pl-3.5">
              {items.map((step) => {
                const expanded = open[step.id] ?? false;
                return (
                  <li key={step.id}>
                    <button
                      type="button"
                      onClick={() => setOpen((o) => ({ ...o, [step.id]: !expanded }))}
                      aria-expanded={expanded}
                      className={cn(
                        "group flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors",
                        "hover:bg-slate-50",
                      )}
                    >
                      <StepStatus status={step.status} />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span className="text-[13px] font-medium text-slate-800">{stepLabel(step)}</span>
                          {step.sideCalls ? (
                            <span className="num rounded bg-slate-100 px-1 text-[10.5px] text-slate-500">
                              ×{step.sideCalls}
                            </span>
                          ) : null}
                          {typeof step.durationMs === "number" && step.durationMs > 0 && (
                            <span className="num text-[11px] text-slate-400">{formatMs(step.durationMs)}</span>
                          )}
                        </span>
                        {step.summary && (
                          <span className={cn(
                            "mt-0.5 block truncate text-[12px]",
                            step.status === "error" ? "text-red-600" : "text-slate-500",
                          )}>
                            {step.summary}
                          </span>
                        )}
                      </span>
                      <ChevronRight
                        className={cn(
                          "mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-300 transition-transform group-hover:text-slate-400",
                          expanded && "rotate-90",
                        )}
                      />
                    </button>
                    {expanded && (
                      <div className="ml-7 mb-1.5 rounded-lg bg-slate-50 px-3 py-2 text-[11.5px] leading-relaxed text-slate-600">
                        <p>
                          <span className="font-medium text-slate-700">阶段：</span>
                          {p.title} · {p.note}
                        </p>
                        <p className="mt-1">
                          <span className="font-medium text-slate-700">Agent 得到：</span>
                          {step.summary || "（无摘要）"}
                        </p>
                        {step.sideCalls ? (
                          <p className="mt-1 text-slate-500">
                            该步骤包含 {step.sideCalls} 次资料查询（工具调用），已折叠显示。
                          </p>
                        ) : null}
                        <p className="mt-1 text-slate-400">
                          工具：{step.tool || "（阶段聚合）"}
                          {step.durationMs ? ` · 耗时 ${formatMs(step.durationMs)}` : ""}
                        </p>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        );
      })}

      {running && (
        <div className="flex items-center gap-2 pl-1 text-[12px] text-slate-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-brand-700" />
          Agent 执行中 · 已用 {formatMs(elapsedMs)}
          <span className="text-slate-300">·</span>
          <span className="text-slate-400">可随时停止</span>
        </div>
      )}
    </div>
  );
}

function StepStatus({ status }: { status: TaskStep["status"] }) {
  if (status === "running") {
    return <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-brand-700" aria-label="进行中" />;
  }
  if (status === "error") {
    return <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" aria-label="失败" />;
  }
  return <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" aria-label="完成" />;
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
