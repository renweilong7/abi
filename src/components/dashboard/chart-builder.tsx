"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleAlert, ExternalLink, Loader2, Send, Sparkles, Square, X } from "lucide-react";
import { Markdown } from "@/components/ui/markdown";
import { QuestionCard } from "@/app/(console)/chat/question-card";
import { useConversationStream } from "@/app/(console)/chat/use-conversation-stream";
import type { TurnItem } from "@/app/(console)/chat/chat-types";
import { finalAnswerMarkdown } from "@/lib/answer-text";
import type { DashboardChart } from "@/types/dashboard";
import { cn } from "@/components/ui/cn";

function StepLine({ turn }: { turn: TurnItem }) {
  if (turn.status === "running" && turn.steps.length === 0) {
    return (
      <div className="flex items-center gap-2 text-[12px] text-slate-500">
        <Loader2 className="h-3.5 w-3.5 animate-spin text-brand-700" />
        正在理解需求、查找数据…
      </div>
    );
  }
  if (turn.steps.length === 0) return null;
  const last = turn.steps[turn.steps.length - 1]!;
  const Icon = last.status === "error" ? CircleAlert : last.status === "running" ? Loader2 : CheckCircle2;
  return (
    <div className="flex items-start gap-2 text-[11.5px] text-slate-500">
      <Icon
        className={cn(
          "mt-0.5 h-3.5 w-3.5 shrink-0",
          last.status === "error" ? "text-red-500" : last.status === "running" ? "animate-spin text-brand-700" : "text-emerald-600",
        )}
      />
      <span className="min-w-0">
        <span className="font-medium text-slate-600">{last.tool || "步骤"}</span>
        {last.summary ? ` · ${last.summary}` : ""}
        {turn.steps.length > 1 ? ` · 共 ${turn.steps.length} 步` : ""}
      </span>
    </div>
  );
}

/**
 * AI 建图工作区：描述 → Agent 探查/校验/保存图表。
 * 保存结果进入「我的图表」；固定到总览由用户手动操作，Agent 没有固定工具。
 */
export function ChartBuilder({
  open,
  onClose,
  onTurnFinished,
  onOpenLibrary,
  initialPrompt,
  targetChart,
}: {
  open: boolean;
  onClose: () => void;
  onTurnFinished: () => void;
  onOpenLibrary: () => void;
  initialPrompt?: string;
  /** 传入则进入「用 AI 修改已有图表」 */
  targetChart?: DashboardChart | null;
}) {
  const [input, setInput] = useState(initialPrompt ?? "");
  const { turns, conversationId, running, pendingQuestion, ask, answer, stop, reset } = useConversationStream();
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** 每次打开最多把外部 seed 填进输入框一次，避免用户编辑时被 props 覆盖 */
  const appliedPromptRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    if (initialPrompt !== undefined && appliedPromptRef.current !== initialPrompt) {
      setInput(initialPrompt);
      appliedPromptRef.current = initialPrompt;
    }
    inputRef.current?.focus();
  }, [open, initialPrompt]);

  useEffect(() => {
    if (!open) {
      reset();
      setInput("");
      appliedPromptRef.current = undefined;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom || running) el.scrollTop = el.scrollHeight;
  }, [turns.length, turns[turns.length - 1]?.streamText.length, running]);

  if (!open) return null;

  const submit = async () => {
    const q = input.trim();
    if (!q || running || pendingQuestion) return;
    setInput("");
    const question =
      targetChart && turns.length === 0
        ? `请修改图表「${targetChart.title}」（chartId=${targetChart.id}）。先用 get_chart 读取当前定义，再用 update_chart 保存新版本。用户要求：${q}`
        : q;
    await ask({ question, conversationId, mode: "chart" });
    onTurnFinished();
  };

  return (
    <div className="fixed inset-0 z-[60]">
      <div
        className="absolute inset-0 bg-slate-900/30"
        onClick={() => {
          if (!running) onClose();
        }}
        aria-hidden
      />
      <aside
        className="absolute inset-y-0 right-0 flex w-full max-w-[520px] flex-col border-l border-slate-200 bg-white shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-label={targetChart ? "AI 修改图表" : "AI 建图"}
      >
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-slate-200 px-4">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-amber-500 to-amber-600 text-white shadow-sm">
            <Sparkles className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-[14px] font-semibold text-slate-900">{targetChart ? "AI 修改图表" : "AI 建图"}</h2>
            <p className="text-[11px] text-slate-500">
              {targetChart
                ? `正在修改：${targetChart.title}。保存后成为新版本，旧版本保留。`
                : "描述想看的指标与维度，Agent 建好并校验后保存到「我的图表」"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={running}
            aria-label="关闭"
            title={running ? "执行中，请先停止" : "关闭"}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div ref={scrollRef} className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
          {turns.length === 0 && (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/70 p-4">
              {targetChart ? (
                <>
                  <p className="text-[12.5px] font-medium text-slate-700">正在修改「{targetChart.title}」</p>
                  <p className="mt-2 text-[12px] leading-relaxed text-slate-500">
                    Agent 会先读取当前定义，再按你的描述生成新版本并校验。比如：改成按周汇总、把大区筛选设为默认显示、改成堆叠柱状图。
                  </p>
                  <p className="mt-3 text-[11px] text-slate-400">SQL 与口径引用的变更也会随新版本保留；旧版本可回滚。</p>
                </>
              ) : (
                <>
                  <p className="text-[12.5px] font-medium text-slate-700">可以这样描述：</p>
                  <ul className="mt-2 space-y-1.5 text-[12px] leading-relaxed text-slate-500">
                    <li>· 近 30 天每天的订单量趋势，按大区可筛选</li>
                    <li>· 本月各渠道的 GMV 占比，按渠道筛选</li>
                    <li>· 最近 90 天各品类的销量，用堆叠柱状图</li>
                  </ul>
                  <p className="mt-3 text-[11px] text-slate-400">
                    建图会按你当前的数据权限执行；默认近 30 天，单图最多 1000 行。
                  </p>
                </>
              )}
            </div>
          )}

          {turns.map((turn) => {
            const answerText = finalAnswerMarkdown(turn.outcome) || turn.streamText;
            const live = turn.status === "running" || turn.status === "waiting";
            return (
              <div key={turn.turnId} className="space-y-2">
                <div className="flex justify-end">
                  <div className="max-w-[90%] rounded-2xl rounded-tr-md bg-brand-800 px-3.5 py-2 text-[13px] leading-relaxed text-white">
                    {turn.question}
                  </div>
                </div>
                <div className="space-y-2 pl-1">
                  <StepLine turn={turn} />
                  {turn.questions?.map((q) => (
                    <QuestionCard
                      key={q.id}
                      question={q}
                      active={pendingQuestion?.id === q.id}
                      onAnswer={(question, text) => void answer(question, text)}
                    />
                  ))}
                  {answerText && <Markdown className="text-[13.5px]">{answerText}</Markdown>}
                  {turn.error && <p className="text-[12px] text-red-600">{turn.error}</p>}
                  {!live && turn.status === "success" && !answerText && !turn.error && (
                    <p className="text-[12px] text-slate-500">本轮已完成。</p>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <footer className="shrink-0 border-t border-slate-200 p-3">
          <div className="relative">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void submit();
                }
              }}
              rows={2}
              disabled={running || Boolean(pendingQuestion)}
              placeholder={
                pendingQuestion
                  ? "请先回答上面的问题"
                  : targetChart
                    ? "描述你想怎么改，例如：改成按周汇总、增加一个渠道筛选"
                    : "例如：近 30 天每天各渠道销售额趋势，按天，支持按大区筛选"
              }
              className="textarea resize-none pr-12"
            />
            {running ? (
              <button
                type="button"
                onClick={stop}
                className="absolute bottom-2 right-2 inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100"
                aria-label="停止"
                title="停止"
              >
                <Square className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void submit()}
                disabled={running || Boolean(pendingQuestion) || !input.trim()}
                className="absolute bottom-2 right-2 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-brand-800 text-white transition-colors hover:bg-brand-900 disabled:opacity-40"
                aria-label="发送"
                title="发送（Ctrl/Cmd + Enter）"
              >
                <Send className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-slate-400">
            <span>
              {targetChart
                ? "修改会生成新版本；是否固定仍由你在界面手动决定。"
                : "建好的图不会自动固定；在「我的图表」里手动固定到总览。"}
            </span>
            <button
              type="button"
              disabled={running}
              onClick={onOpenLibrary}
              title={running ? "执行中，请先停止" : "打开我的图表"}
              className="inline-flex shrink-0 items-center gap-1 font-medium text-brand-700 hover:underline disabled:opacity-40"
            >
              我的图表
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </footer>
      </aside>
    </div>
  );
}
