import type { ReactNode } from "react";
import { cn } from "./cn";

export function Badge({
  tone = "slate",
  children,
  icon,
  className,
  title,
}: {
  tone?: "green" | "amber" | "red" | "blue" | "slate" | "violet";
  children: ReactNode;
  icon?: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span className={cn(`badge-${tone}`, className)} title={title}>
      {icon}
      {children}
    </span>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-14 text-center", className)}>
      {icon && (
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-400">
          {icon}
        </div>
      )}
      <p className="text-[14px] font-medium text-slate-800">{title}</p>
      {description && <p className="mt-1 max-w-md text-[12.5px] leading-relaxed text-slate-500">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  breadcrumb,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  breadcrumb?: ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        {breadcrumb && <div className="mb-1.5 text-[12px] text-slate-500">{breadcrumb}</div>}
        <h1 className="text-[22px] font-semibold leading-tight tracking-[-0.01em] text-slate-900">{title}</h1>
        {description && <p className="mt-1 text-[13px] leading-relaxed text-slate-500">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function StatCard({
  label,
  value,
  sub,
  icon,
  tone = "brand",
  href,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  icon?: ReactNode;
  tone?: "brand" | "green" | "amber" | "violet" | "slate";
  href?: string;
}) {
  const toneCls = {
    brand: "bg-brand-50 text-brand-700",
    green: "bg-emerald-50 text-emerald-700",
    amber: "bg-amber-50 text-amber-700",
    violet: "bg-violet-50 text-violet-700",
    slate: "bg-slate-100 text-slate-600",
  }[tone];
  const inner = (
    <>
      <div className="flex items-start justify-between gap-3">
        <p className="text-[12px] font-medium text-slate-500">{label}</p>
        {icon && <span className={cn("flex h-8 w-8 items-center justify-center rounded-lg", toneCls)}>{icon}</span>}
      </div>
      <p className="num mt-2 text-[26px] font-semibold leading-none tracking-tight text-slate-900">{value}</p>
      {sub && <p className="mt-2 text-[12px] text-slate-500">{sub}</p>}
    </>
  );
  return href ? (
    <a href={href} className="card block px-4 py-3.5 transition-shadow hover:shadow-pop">
      {inner}
    </a>
  ) : (
    <div className="card px-4 py-3.5">{inner}</div>
  );
}

export function ProgressBar({ value, tone = "brand" }: { value: number; tone?: "brand" | "green" | "amber" | "red" }) {
  const color = {
    brand: "bg-brand-700",
    green: "bg-emerald-500",
    amber: "bg-amber-500",
    red: "bg-red-500",
  }[tone];
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <div className={cn("h-full rounded-full transition-[width] duration-300", color)} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

export function Tabs({
  value,
  onChange,
  items,
}: {
  value: string;
  onChange: (v: string) => void;
  items: { value: string; label: ReactNode; count?: number; icon?: ReactNode }[];
}) {
  return (
    <div role="tablist" className="flex items-center gap-1 overflow-x-auto scrollbar-none border-b border-slate-200">
      {items.map((it) => {
        const active = it.value === value;
        return (
          <button
            key={it.value}
            role="tab"
            aria-selected={active}
            type="button"
            onClick={() => onChange(it.value)}
            className={cn(
              "-mb-px inline-flex h-10 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 text-[13px] font-medium transition-colors",
              active
                ? "border-brand-800 text-brand-800"
                : "border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700",
            )}
          >
            {it.icon}
            {it.label}
            {typeof it.count === "number" && (
              <span className={cn("num rounded px-1 text-[11px]", active ? "bg-brand-50 text-brand-700" : "bg-slate-100 text-slate-500")}>
                {it.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function Field({ label, hint, required, children, className }: { label: string; hint?: ReactNode; required?: boolean; children: ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label className="label">
        {label}
        {required && <span className="ml-0.5 text-red-500">*</span>}
      </label>
      {children}
      {hint && <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">{hint}</p>}
    </div>
  );
}
