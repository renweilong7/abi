"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Check } from "lucide-react";
import { cn } from "./cn";

export type SelectOption = { value: string; label: string; hint?: string; group?: string };

/**
 * 多选下拉：勾选顺序即数组顺序（复合键关联依赖这个顺序，第 i 列配第 i 列）。
 * 已选项以序号徽标显示，便于确认配对顺序。
 */
export function MultiSelect({
  value,
  onChange,
  options,
  placeholder = "请选择（可多选）",
  searchable,
  disabled,
  ariaLabel,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  options: SelectOption[];
  placeholder?: string;
  searchable?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const boxRef = useRef<HTMLDivElement>(null);

  const filtered = query
    ? options.filter((o) => (o.label + (o.hint ?? "")).toLowerCase().includes(query.toLowerCase()))
    : options;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const toggle = (v: string) =>
    onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);

  const selected = value
    .map((v) => options.find((o) => o.value === v) ?? { value: v, label: v })
    .filter(Boolean);

  return (
    <div ref={boxRef} className="relative w-full">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "flex min-h-9 w-full items-center justify-between gap-2 rounded-lg border border-slate-300 bg-white px-3 py-1 text-left text-[13px] transition-colors",
          "hover:border-slate-400 focus-visible:border-brand-700 disabled:cursor-not-allowed disabled:bg-slate-50",
          open && "border-brand-700 ring-[3px] ring-brand-800/15",
        )}
      >
        {selected.length === 0 ? (
          <span className="py-1 text-slate-400">{placeholder}</span>
        ) : (
          <span className="flex flex-wrap gap-1 py-0.5">
            {selected.map((o, i) => (
              <span key={o.value} className="inline-flex items-center gap-1 rounded bg-brand-50 px-1.5 py-0.5 text-[11.5px] text-brand-800 ring-1 ring-inset ring-brand-600/15">
                <span className="num text-brand-600">{i + 1}</span>
                <span className="font-mono">{o.label}</span>
              </span>
            ))}
          </span>
        )}
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-slate-400 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="absolute z-40 mt-1 w-full min-w-[12rem] overflow-hidden rounded-lg border border-slate-200 bg-white shadow-pop animate-fade-in">
          {searchable && (
            <div className="border-b border-slate-100 p-1.5">
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索…"
                className="h-8 w-full rounded-md bg-slate-50 px-2 text-[13px] outline-none placeholder:text-slate-400 focus:bg-white focus:ring-1 focus:ring-brand-700"
              />
            </div>
          )}
          <ul role="listbox" aria-multiselectable className="max-h-64 overflow-y-auto py-1">
            {filtered.length === 0 && <li className="px-3 py-2 text-[12.5px] text-slate-400">没有匹配项</li>}
            {filtered.map((o) => {
              const idx = value.indexOf(o.value);
              return (
                <li key={o.value}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx >= 0}
                    onClick={() => toggle(o.value)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-slate-100",
                      idx >= 0 ? "text-slate-900" : "text-slate-700",
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{o.label}</span>
                      {o.hint && <span className="block truncate text-[11.5px] text-slate-400">{o.hint}</span>}
                    </span>
                    {idx >= 0 && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-brand-700">
                        <span className="num text-[11px]">{idx + 1}</span>
                        <Check className="h-3.5 w-3.5" />
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

/** 轻量下拉选择：支持搜索、键盘操作、空态说明 */
export function Select({
  value,
  onChange,
  options,
  placeholder = "请选择",
  searchable,
  width = "w-full",
  ariaLabel,
  disabled,
}: {
  value: string | null;
  onChange: (v: string) => void;
  options: SelectOption[];
  placeholder?: string;
  searchable?: boolean;
  width?: string;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.value === value);

  const filtered = query
    ? options.filter((o) => (o.label + (o.hint ?? "") + (o.group ?? "")).toLowerCase().includes(query.toLowerCase()))
    : options;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const choose = (v: string) => {
    onChange(v);
    setOpen(false);
    setQuery("");
  };

  return (
    <div ref={boxRef} className={cn("relative", width)}>
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            if (!open) setOpen(true);
            else setActive((i) => Math.min(i + 1, filtered.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter" && open) {
            e.preventDefault();
            if (filtered[active]) choose(filtered[active].value);
          } else if (e.key === "Escape") {
            setOpen(false);
          }
        }}
        className={cn(
          "flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-slate-300 bg-white px-3 text-left text-[13px] transition-colors",
          "hover:border-slate-400 focus-visible:border-brand-700 disabled:cursor-not-allowed disabled:bg-slate-50",
          open && "border-brand-700 ring-[3px] ring-brand-800/15",
        )}
      >
        <span className={cn("truncate", current ? "text-slate-900" : "text-slate-400")}>
          {current?.label ?? placeholder}
        </span>
        <ChevronDown className={cn("h-4 w-4 shrink-0 text-slate-400 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="absolute z-40 mt-1 w-full min-w-[12rem] overflow-hidden rounded-lg border border-slate-200 bg-white shadow-pop animate-fade-in">
          {searchable && (
            <div className="border-b border-slate-100 p-1.5">
              <input
                autoFocus
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
                placeholder="搜索…"
                className="h-8 w-full rounded-md bg-slate-50 px-2 text-[13px] outline-none placeholder:text-slate-400 focus:bg-white focus:ring-1 focus:ring-brand-700"
              />
            </div>
          )}
          <ul role="listbox" className="max-h-64 overflow-y-auto py-1">
            {filtered.length === 0 && <li className="px-3 py-2 text-[12.5px] text-slate-400">没有匹配项</li>}
            {filtered.map((o, i) => (
              <li key={o.value}>
                <button
                  type="button"
                  role="option"
                  aria-selected={o.value === value}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(o.value)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px]",
                    i === active ? "bg-slate-100 text-slate-900" : "text-slate-700",
                  )}
                >
                  <span className="min-w-0">
                    <span className="block truncate">{o.label}</span>
                    {o.hint && <span className="block truncate text-[11.5px] text-slate-400">{o.hint}</span>}
                  </span>
                  {o.value === value && <Check className="h-3.5 w-3.5 shrink-0 text-brand-700" />}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * 开关组件。
 *
 * 之前的实现用 label 包裹 button，并在 label 里再放文字 —— 点击文字区的任意位置
 * 都会触发 label 的默认行为，等价于「再点一次开关」，于是出现选中态被立刻切回去的观感；
 * 同时内联文字导致按钮内可点击区域异常。现在改为：按钮内部只放轨道与圆钮，
 * 文字独立渲染，点击文字显式切换一次，且键盘/读屏语义完整（role=switch + aria-checked）。
 */
export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled,
  size = "md",
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  size?: "sm" | "md";
  ariaLabel?: string;
}) {
  const dims =
    size === "sm"
      ? { track: "h-4 w-7", knob: "h-3 w-3", on: "translate-x-[14px]", off: "translate-x-[2px]" }
      : { track: "h-5 w-9", knob: "h-4 w-4", on: "translate-x-[18px]", off: "translate-x-[2px]" };

  const toggle = () => {
    if (!disabled) onChange(!checked);
  };

  return (
    <div
      className={cn(
        "inline-flex items-center gap-2.5 align-top",
        (label || description) && "items-start",
        disabled && "opacity-60",
      )}
    >
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel ?? (typeof label === "string" ? label : undefined)}
        disabled={disabled}
        onClick={toggle}
        className={cn(
          "relative inline-flex shrink-0 items-center rounded-full p-0 transition-colors duration-150 ease-out",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-800",
          dims.track,
          (label || description) && "mt-0.5",
          checked ? "bg-brand-800" : "bg-slate-300",
          disabled ? "cursor-not-allowed" : "cursor-pointer",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "pointer-events-none block rounded-full bg-white shadow-[0_1px_2px_rgba(15,23,42,0.25)] transition-transform duration-150 ease-out",
            dims.knob,
            checked ? dims.on : dims.off,
          )}
        />
      </button>
      {(label || description) && (
        <span
          className="min-w-0 select-none"
          onClick={toggle}
          style={{ cursor: disabled ? "not-allowed" : "pointer" }}
        >
          {label && <span className="block text-[13px] font-medium leading-5 text-slate-800">{label}</span>}
          {description && <span className="block text-[11.5px] leading-relaxed text-slate-500">{description}</span>}
        </span>
      )}
    </div>
  );
}
