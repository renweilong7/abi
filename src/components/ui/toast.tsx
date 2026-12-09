"use client";

import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { CheckCircle2, AlertTriangle, XCircle, Info, X } from "lucide-react";
import { cn } from "./cn";

type ToastKind = "success" | "error" | "info" | "warning";
type Toast = { id: number; kind: ToastKind; title: string; description?: string };

const ToastContext = createContext<{ push: (t: Omit<Toast, "id">) => void }>({ push: () => {} });

export function useToast() {
  return useContext(ToastContext);
}

const ICON: Record<ToastKind, React.ComponentType<{ className?: string }>> = {
  success: CheckCircle2,
  error: XCircle,
  warning: AlertTriangle,
  info: Info,
};

const TONE: Record<ToastKind, string> = {
  success: "text-emerald-600",
  error: "text-red-600",
  warning: "text-amber-600",
  info: "text-blue-600",
};

export function Toaster() {
  const [items, setItems] = useState<Toast[]>([]);
  const seed = useRef(0);

  const remove = useCallback((id: number) => setItems((prev) => prev.filter((t) => t.id !== id)), []);

  const push = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = ++seed.current;
      setItems((prev) => [...prev.slice(-4), { ...t, id }]);
      setTimeout(() => remove(id), t.kind === "error" ? 6000 : 3500);
    },
    [remove],
  );

  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={value}>
      <div
        aria-live="polite"
        aria-atomic="false"
        className="fixed bottom-4 right-4 z-[100] flex w-[min(92vw,380px)] flex-col gap-2"
      >
        {items.map((t) => {
          const Icon = ICON[t.kind];
          return (
            <div key={t.id} className="card flex items-start gap-2.5 px-3.5 py-3 shadow-pop animate-fade-in">
              <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", TONE[t.kind])} aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-slate-900">{t.title}</p>
                {t.description && (
                  <p className="mt-0.5 text-[12px] leading-relaxed text-slate-500 break-words">{t.description}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => remove(t.id)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                aria-label="关闭提示"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

/** 统一的 fetch 封装：自动抛错并带出后端 message */
/**
 * API 错误：除了一句 `message`，还带上服务端给的**逐条**校验问题 `issues`。
 *
 * 为什么需要：业务口径之类的表单会一次报出多条问题（变量名重复 + 标签不在词表 + 同名口径…），
 * 只显示第一条会让人改一个、提交一次、再看到下一条。`Error` 本身不携带结构化数据，
 * 所以挂一个子类出来——调用方 `instanceof ApiError` 就能拿到全部 issues。
 */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly issues: string[] = [],
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T & { error?: string; issues?: string[] }) : ({} as T & { error?: string; issues?: string[] });
  if (!res.ok) {
    throw new ApiError(
      (data as { error?: string }).error || `请求失败（${res.status}）`,
      res.status,
      Array.isArray((data as { issues?: string[] }).issues) ? (data as { issues: string[] }).issues : [],
    );
  }
  return data as T;
}
