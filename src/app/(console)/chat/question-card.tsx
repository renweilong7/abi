"use client";

/**
 * Agent 的提问卡片（`ask_user`）
 *
 * 为什么要单独一张卡：模型提问时本轮**没有结束**，只是停下来等人。
 * 如果把问题当成普通的助手正文塞进对话流，用户会以为这一轮已经答完了；
 * 做成卡片 + 明确的「等你回答」状态，用户才知道自己现在该做什么。
 *
 * 三种形态：
 *   - 待回答：问题 + 选项（可选）+ 「其他」自由输入
 *   - 已回答：显示用户选了什么（折叠掉选项，避免误以为还能改）
 *   - 已失效：超时 / 本轮结束 / 已停止，说明为什么没答上
 */
import { useState } from "react";
import { HelpCircle, CheckCircle2, Loader2, CircleSlash } from "lucide-react";
import { cn } from "@/components/ui/cn";
import type { TurnQuestion } from "./chat-types";

export function QuestionCard({
  question,
  active,
  onAnswer,
}: {
  question: TurnQuestion;
  /** 当前就在等这一题（同一轮最多一个） */
  active: boolean;
  onAnswer: (q: TurnQuestion, text: string) => void;
}) {
  const [custom, setCustom] = useState("");
  const answered = Boolean(question.answer);
  const closed = Boolean(question.closedReason);
  const options = question.options ?? [];
  const canType = active && !answered && !closed && question.allowCustom;

  return (
    <div
      className={cn(
        "rounded-xl border px-3 py-2.5",
        active && !answered && !closed
          ? "border-brand-300 bg-brand-50/50"
          : "border-slate-200 bg-slate-50/60",
      )}
    >
      <div className="flex items-start gap-2">
        <HelpCircle
          className={cn("mt-0.5 h-4 w-4 shrink-0", active && !answered && !closed ? "text-brand-700" : "text-slate-400")}
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
              {question.kind === "confirm" ? "需要你确认" : "需要你补充"}
            </span>
            {active && !answered && !closed && (
              <span className="inline-flex items-center gap-1 text-[11px] text-brand-700">
                <Loader2 className="h-3 w-3 animate-spin" />
                等你回答
              </span>
            )}
            {answered && (
              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                <CheckCircle2 className="h-3 w-3" />
                已回答
              </span>
            )}
            {!answered && closed && (
              <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                <CircleSlash className="h-3 w-3" />
                {closedReasonText(question.closedReason!)}
              </span>
            )}
          </div>

          <p className="whitespace-pre-wrap text-[13.5px] font-medium leading-relaxed text-slate-900">
            {question.question}
          </p>
          {question.context && (
            <p className="whitespace-pre-wrap text-[12px] leading-relaxed text-slate-500">{question.context}</p>
          )}

          {/* 已回答：只留一句「你答了什么」 */}
          {answered ? (
            <p className="rounded-md bg-white px-2 py-1.5 text-[12.5px] text-slate-700 ring-1 ring-slate-200">
              {question.answer}
            </p>
          ) : !closed ? (
            <div className="space-y-1.5">
              {options.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      disabled={!active}
                      onClick={() => onAnswer(question, opt)}
                      className={cn(
                        "rounded-lg border px-2.5 py-1.5 text-left text-[12.5px] transition-colors",
                        active
                          ? "border-slate-300 bg-white text-slate-800 hover:border-brand-400 hover:bg-brand-50"
                          : "cursor-not-allowed border-slate-200 bg-white/60 text-slate-400",
                      )}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              )}
              {canType && (
                <div className="flex items-center gap-1.5">
                  <input
                    value={custom}
                    onChange={(e) => setCustom(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && custom.trim()) {
                        e.preventDefault();
                        onAnswer(question, custom.trim());
                      }
                    }}
                    placeholder={options.length > 0 ? "或者直接输入你的答案…" : "输入你的答案…"}
                    className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-[12.5px] outline-none focus:border-brand-700"
                    aria-label="回答"
                  />
                  <button
                    type="button"
                    disabled={!custom.trim()}
                    onClick={() => onAnswer(question, custom.trim())}
                    className="btn-primary h-8 shrink-0 px-2.5 text-[12.5px] disabled:opacity-50"
                  >
                    发送
                  </button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function closedReasonText(reason: NonNullable<TurnQuestion["closedReason"]>): string {
  switch (reason) {
    case "timeout":
      return "超时未回答，模型已按假设继续";
    case "aborted":
      return "本轮已停止";
    case "run_ended":
      return "本轮已结束";
    default:
      return "当前环境无法提问";
  }
}
