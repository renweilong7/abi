"use client";

/**
 * 执行中的实时活动条
 *
 * 解决的问题：旧版在执行期间只显示「执行中」三个字，用户看不出 Agent 在动还是卡住了。
 *
 * 这里把**服务端已经发生的事**翻译成看得见的进度：
 *   - 当前在做什么（正在跑的工具 + 它的参数摘要）
 *   - 已经跑了多久（本地秒表，不依赖服务端再发事件）
 *   - 已经完成了多少步
 *   - 最近几步发生了什么（滚动的一行小字）
 *
 * 注意：这里展示的都是**已发生事实**，不做「预计剩余时间」这类猜测。
 */
import { useEffect, useState } from "react";
import { Loader2, Check, Zap, Wrench, Brain } from "lucide-react";
import type { TaskStep, TraceItem } from "./chat-types";
import { stepLabel, TOOL_LABEL } from "./chat-types";
import { formatMs } from "./step-timeline";

export function LiveActivity({ turn, running }: { turn: TurnItemLike; running: boolean }) {
  const [now, setNow] = useState(() => Date.now());

  // 秒表：只在执行中走，停下就冻结
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [running]);

  if (!running) return null;

  const elapsed = Math.max(0, now - turn.startedAt);
  const runningStep = turn.steps.find((s) => s.status === "running");
  const doneSteps = turn.steps.filter((s) => s.status !== "running").length;
  const runningTool = turn.trace.find((t) => t.kind === "tool" && t.status === "running");
  const runningModel = turn.trace.find((t) => t.kind === "model" && t.status === "running");

  /**
   * 当前动作：优先工具（用户更关心「在查什么」），其次模型。
   *
   * 三轮兜底都直接用服务端给的原文/计数，**不在这里现算**：
   * 模型还在思考时界面上唯一能变的就是秒表 —— 动作文字跟着帧数乱跳，
   * 会让「卡住了」和「正在干活」更难分辨。
   */
  const action = runningTool
    ? `正在执行 ${toolLabel(runningTool)}`
    : runningModel
      ? `模型思考中（${runningModel.title}）`
      : turn.steps.length === 0
        ? "正在规划…"
        : "等待下一步…";

  const detail = runningTool?.summary ?? (runningStep ? stepLabel(runningStep) : "");

  return (
    <div className="rounded-lg border border-brand-200 bg-brand-50/50 px-3 py-2">
      <div className="flex items-center gap-2">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-brand-700" />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-brand-900">{action}</span>
        <span className="num shrink-0 text-[11.5px] tabular-nums text-brand-700">{formatMs(elapsed)}</span>
      </div>

      {/* 进度提示：完成步数 + 当前步骤摘要（有就显示） */}
      <div className="mt-1 flex items-center gap-2 text-[11.5px] text-slate-600">
        {detail && <span className="min-w-0 truncate">{detail}</span>}
        <span className="shrink-0 text-slate-400">
          {doneSteps > 0 ? `已完成 ${doneSteps} 步` : "尚未完成步骤"}
          {turn.trace.length > 0 ? ` · ${turn.trace.length} 条轨迹` : ""}
        </span>
      </div>

      {/* 最近几条轨迹：让用户看到「确实在动」 */}
      <RecentTrace items={turn.trace} />
    </div>
  );
}

/** 最近 3 条已完成的轨迹，一行一条 */
function RecentTrace({ items }: { items: TraceItem[] }) {
  const recent = items.filter((t) => t.status !== "running").slice(-3).reverse();
  if (recent.length === 0) return null;
  return (
    <ul className="mt-1.5 space-y-0.5">
      {recent.map((t) => (
        <li key={t.id} className="flex items-center gap-1.5 text-[11px] text-slate-500">
          <TraceIcon kind={t.kind} />
          <span className="min-w-0 flex-1 truncate">{t.summary || t.title}</span>
          {t.durationMs !== undefined && <span className="num shrink-0 text-slate-400">{formatMs(t.durationMs)}</span>}
        </li>
      ))}
    </ul>
  );
}

function TraceIcon({ kind }: { kind: TraceItem["kind"] }) {
  if (kind === "tool") return <Wrench className="h-2.5 w-2.5 shrink-0 text-amber-600" />;
  if (kind === "model") return <Brain className="h-2.5 w-2.5 shrink-0 text-violet-600" />;
  if (kind === "error") return <Zap className="h-2.5 w-2.5 shrink-0 text-red-600" />;
  return <Check className="h-2.5 w-2.5 shrink-0 text-slate-400" />;
}

/**
 * 轨迹项的工具名 → 展示名。
 *
 * 轨迹的 `title` 是工具原始名（`execute_sql`），直接印给用户读不懂；
 * 映射不到（新工具还没加进 TOOL_LABEL）时原样显示，宁可露出工具名也不显示空白。
 */
function toolLabel(item: TraceItem): string {
  return TOOL_LABEL[item.title] ?? item.title;
}

/** 组件只依赖这几项（避免把整个 TurnItem 类型耦合进展示层） */
type TurnItemLike = {
  startedAt: number;
  steps: TaskStep[];
  trace: TraceItem[];
};
