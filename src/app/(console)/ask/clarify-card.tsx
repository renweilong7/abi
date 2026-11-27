"use client";

/**
 * 澄清卡片（Human-in-the-loop）
 *
 * 用户可以直接在卡片上点选 / 补充，然后就地继续问数，
 * 而不是看完一句话再自己重新输入一遍。
 *
 * 交互约定：
 *   - 有 options：渲染成可点选的选项；multiple=false 时单选，点选即高亮
 *   - allowfreeText（默认开）：补充输入框，回车即提交
 *   - 提交后卡片变为「已回答」的只读态，避免重复提交与状态漂移
 */
import { useEffect, useMemo, useState } from "react";
import { Check, Info, Loader2, Send, Sparkles } from "lucide-react";
import { cn } from "@/components/ui/cn";
import type { AskResult, ClarifyRequest } from "./types";

export type ClarifySubmit = {
  selected: string[];
  text: string;
};

export function ClarifyCard({
  result,
  answered,
  readonly,
  onSubmit,
}: {
  result: AskResult;
  /** 已经回答过（本轮已提交） */
  answered?: { selected: string[]; text: string } | null;
  /** 历史回放：卡片只读，不提供继续按钮 */
  readonly?: boolean;
  onSubmit: (answer: ClarifySubmit) => void;
}) {
  const req: ClarifyRequest = useMemo(
    () => result.clarify ?? { question: result.explanation ?? "请补充信息", allowfreeText: true },
    [result.clarify, result.explanation],
  );

  const [selected, setSelected] = useState<string[]>(answered?.selected ?? []);
  const [text, setText] = useState(answered?.text ?? "");
  const [submitting, setSubmitting] = useState(false);

  // 父组件完成提交（拿到新结果）后复位
  useEffect(() => {
    if (!answered) return;
    setSelected(answered.selected);
    setText(answered.text);
    setSubmitting(false);
  }, [answered]);

  const options = req.options ?? [];
  const multiple = req.multiple === true;
  const isDone = Boolean(answered) || Boolean(readonly);

  function toggle(value: string) {
    if (isDone || submitting) return;
    if (multiple) {
      setSelected((prev) => (prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value]));
    } else {
      setSelected((prev) => (prev[0] === value ? [] : [value]));
    }
  }

  function submit() {
    if (isDone || submitting) return;
    if (selected.length === 0 && !text.trim()) return;
    setSubmitting(true);
    onSubmit({ selected, text: text.trim() });
  }

  const canSubmit = (selected.length > 0 || text.trim().length > 0) && !isDone && !submitting;

  return (
    <div className="flex gap-2.5">
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700">
        <Info className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-3.5 py-3">
          <p className="flex items-center gap-1.5 text-[13px] font-medium text-amber-900">
            <Sparkles className="h-3.5 w-3.5" />
            {result.title || "需要你确认一下"}
          </p>
          <p className="mt-1 text-[13px] leading-relaxed text-amber-900/90">{req.question}</p>
          {req.from === "plan" && (
            <p className="mt-1 text-[11.5px] text-amber-800/70">
              系统已经找到相关表，只差口径 —— 选好后会直接出结果。
            </p>
          )}

          {/* 选项 */}
          {options.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {options.map((o) => {
                const active = selected.includes(o.value);
                return (
                  <button
                    key={o.value}
                    type="button"
                    disabled={isDone || submitting}
                    onClick={() => toggle(o.value)}
                    title={o.hint}
                    className={cn(
                      "group inline-flex max-w-full items-center gap-1 rounded-lg border px-2.5 py-1.5 text-left text-[12.5px] transition",
                      active
                        ? "border-amber-400 bg-amber-100 text-amber-900"
                        : "border-amber-200 bg-white/70 text-amber-900/80 hover:border-amber-300 hover:bg-white",
                      (isDone || submitting) && "cursor-default opacity-70",
                    )}
                  >
                    {active && <Check className="h-3 w-3 shrink-0" />}
                    <span className="truncate">{o.label}</span>
                    {o.hint && <span className="hidden shrink-0 text-[11px] text-amber-700/60 sm:inline">· {o.hint}</span>}
                  </button>
                );
              })}
            </div>
          )}

          {/* 自由补充 + 提交 */}
          {req.allowfreeText !== false && !isDone && (
            <div className="mt-2.5 flex items-center gap-1.5">
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  }
                }}
                disabled={submitting}
                placeholder={options.length ? "也可以直接补充说明…" : "直接说明你的口径…"}
                className="min-w-0 flex-1 rounded-lg border border-amber-200 bg-white/80 px-2.5 py-1.5 text-[12.5px] text-slate-800 outline-none placeholder:text-amber-800/40 focus:border-amber-400"
              />
              <button
                type="button"
                onClick={submit}
                disabled={!canSubmit}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition",
                  canSubmit ? "bg-amber-600 text-white hover:bg-amber-700" : "bg-amber-200/60 text-amber-900/40",
                )}
              >
                {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                继续
              </button>
            </div>
          )}

          {answered && (
            <p className="mt-2 flex items-center gap-1.5 text-[12px] text-amber-800/80">
              <Check className="h-3.5 w-3.5" />
              已回答：{[...answered.selected, answered.text].filter(Boolean).join("；")}
            </p>
          )}
          {readonly && !answered && (
            <p className="mt-2 text-[12px] text-amber-800/60">这是历史轮次的澄清，如需补充请在下方输入框继续提问。</p>
          )}
        </div>
      </div>
    </div>
  );
}
