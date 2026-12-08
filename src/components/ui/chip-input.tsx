"use client";

import { useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import { cn } from "./cn";

/**
 * 多值芯片输入：输入回车/逗号即成为一个条目，点 × 删除。
 *
 * 用于字段的**别名**与**关键词**——两者都是自由词表，区别只在语义：
 *   别名保义（等价叫法），关键词不保义（检索线索）。
 */
export function ChipInput({
  value,
  onChange,
  placeholder,
  max,
  disabled,
  className,
  tone = "slate",
}: {
  value: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  max?: number;
  disabled?: boolean;
  className?: string;
  tone?: "slate" | "brand" | "violet";
}) {
  const [text, setText] = useState("");
  const full = typeof max === "number" && value.length >= max;

  const chipCls = {
    slate: "bg-slate-100 text-slate-700",
    brand: "bg-brand-50 text-brand-700",
    violet: "bg-violet-50 text-violet-700",
  }[tone];

  function commit() {
    const v = text.trim();
    if (!v) return;
    if (value.some((x) => x.toLowerCase() === v.toLowerCase())) {
      setText("");
      return;
    }
    if (full) return;
    onChange([...value, v]);
    setText("");
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" || e.key === "," || e.key === "，") {
      e.preventDefault();
      commit();
    } else if (e.key === "Backspace" && !text && value.length) {
      onChange(value.slice(0, -1));
    }
  }

  return (
    <div className={cn("flex flex-wrap items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-1", className)}>
      {value.map((v) => (
        <span key={v} className={cn("inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px]", chipCls)}>
          {v}
          {!disabled && (
            <button
              type="button"
              className="opacity-50 hover:opacity-100"
              onClick={() => onChange(value.filter((x) => x !== v))}
              aria-label={`删除 ${v}`}
            >
              <X className="h-2.5 w-2.5" />
            </button>
          )}
        </span>
      ))}
      {!disabled && !full && (
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={commit}
          placeholder={value.length ? "" : placeholder}
          className="min-w-[60px] flex-1 border-0 bg-transparent p-0 text-[11.5px] outline-none placeholder:text-slate-300"
        />
      )}
      {full && <span className="text-[10.5px] text-slate-400">已达上限 {max}</span>}
    </div>
  );
}

/**
 * 受控标签选择器：**只能从词表里选**，不接受自由文本。
 *
 * 这是标签与关键词的分界：标签是受控枚举（业务域归属），
 * 允许自由文本会立刻退化成关键词，失去"可聚合、可统计"的能力。
 */
export function TagPicker({
  value,
  options,
  onChange,
  disabled,
  placeholder = "选择标签",
  className,
}: {
  value: string[];
  options: { key: string; name: string; description?: string; enabled: boolean }[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const byKey = new Map(options.map((o) => [o.key, o]));

  function toggle(k: string) {
    onChange(value.includes(k) ? value.filter((x) => x !== k) : [...value, k]);
  }

  return (
    <div className={cn("relative", className)}>
      <div className="flex min-h-[26px] flex-wrap items-center gap-1 rounded-md border border-slate-200 bg-white px-1.5 py-1">
        {value.map((k) => {
          const o = byKey.get(k);
          return (
            <span key={k} className="inline-flex items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-700" title={o?.description || (o ? o.name : "标签已失效")}>
              {o?.name ?? k}
              {!disabled && (
                <button type="button" className="opacity-50 hover:opacity-100" onClick={() => toggle(k)} aria-label={`移除 ${o?.name ?? k}`}>
                  <X className="h-2.5 w-2.5" />
                </button>
              )}
            </span>
          );
        })}
        {!disabled && (
          <button type="button" onClick={() => setOpen((v) => !v)} className="rounded px-1 text-[11px] text-slate-400 hover:bg-slate-100 hover:text-slate-600">
            {value.length ? "+ 添加" : placeholder}
          </button>
        )}
      </div>
      {open && !disabled && (
        <>
          <button type="button" className="fixed inset-0 z-30 cursor-default" aria-label="关闭" onClick={() => setOpen(false)} />
          <div className="absolute left-0 top-full z-40 mt-1 max-h-64 w-64 overflow-auto rounded-md border border-slate-200 bg-white p-1 shadow-pop">
            {options.length === 0 ? (
              <p className="px-2 py-3 text-center text-[11.5px] text-slate-400">词表为空，请先在「标签管理」中新建</p>
            ) : (
              options
                .filter((o) => o.enabled)
                .map((o) => (
                  <button
                    key={o.key}
                    type="button"
                    onClick={() => toggle(o.key)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-[12px] hover:bg-slate-50",
                      value.includes(o.key) && "bg-emerald-50/60",
                    )}
                  >
                    <span className="min-w-0 truncate text-slate-800">{o.name}</span>
                    <span className="shrink-0 text-[10.5px] text-slate-400">{o.description ?? ""}</span>
                  </button>
                ))
            )}
          </div>
        </>
      )}
    </div>
  );
}
