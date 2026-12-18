"use client";

import { useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { MultiSelect, Select } from "@/components/ui/select";
import type { FilterValue } from "@/types/dashboard";
import type { DashboardFilterGroup } from "@/lib/dashboard-filter-bindings";

type GroupValue = FilterValue | undefined;

function enumList(value: GroupValue): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string" && value) return [value];
  return [];
}

function draftFromNumber(value: GroupValue, operator: string): string | string[] {
  if (operator === "between") {
    if (Array.isArray(value) && value.length >= 2) return [String(value[0] ?? ""), String(value[1] ?? "")];
    return ["", ""];
  }
  if (typeof value === "number") return String(value);
  return "";
}

/** 数值分组控件用草稿串保存输入，避免输入 "." / "-" 时被父组件重新格式化 */
function NumberGroupControl({
  group,
  value,
  onChange,
}: {
  group: DashboardFilterGroup;
  value: GroupValue;
  onChange: (value: FilterValue) => void;
}) {
  const [draft, setDraft] = useState<string | string[]>(() => draftFromNumber(value, group.operator));
  const between = group.operator === "between";

  if (between) {
    const arr = Array.isArray(draft) ? draft : ["", ""];
    const setPart = (index: number, next: string) => {
      const pair = [arr[0] ?? "", arr[1] ?? ""];
      pair[index] = next;
      setDraft(pair);
      const a = pair[0].trim();
      const b = pair[1].trim();
      if (a === "" || b === "") {
        onChange(null);
        return;
      }
      const na = Number(a);
      const nb = Number(b);
      onChange(Number.isFinite(na) && Number.isFinite(nb) ? [na, nb] : null);
    };
    return (
      <div>
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
          <input
            type="number"
            step="any"
            aria-label={`${group.label}最小值`}
            placeholder="最小值"
            className="input h-8 text-[12px]"
            value={arr[0] ?? ""}
            onChange={(e) => setPart(0, e.target.value)}
          />
          <span className="text-slate-400">~</span>
          <input
            type="number"
            step="any"
            aria-label={`${group.label}最大值`}
            placeholder="最大值"
            className="input h-8 text-[12px]"
            value={arr[1] ?? ""}
            onChange={(e) => setPart(1, e.target.value)}
          />
        </div>
      </div>
    );
  }

  return (
    <input
      type="number"
      step="any"
      aria-label={`${group.label}数值`}
      placeholder="数值"
      className="input h-8 text-[12px]"
      value={typeof draft === "string" ? draft : ""}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        if (next.trim() === "") {
          onChange(null);
          return;
        }
        const n = Number(next);
        onChange(Number.isFinite(n) ? n : null);
      }}
    />
  );
}

export function DashboardFilterBar({
  groups,
  values,
  onChange,
}: {
  groups: DashboardFilterGroup[];
  values: Record<string, FilterValue>;
  onChange: (key: string, signature: string, value: FilterValue) => void;
}) {
  if (groups.length === 0) return null;

  return (
    <div className="mb-4 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <SlidersHorizontal className="h-4 w-4 shrink-0 text-slate-400" />
        <p className="text-[12px] font-medium text-slate-700">看板筛选</p>
        <span className="ml-auto text-[11px] text-slate-400">同组图表共享此值；只作用于显式绑定的卡片</span>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        {groups.map((group) => {
          const value = values[group.key];
          const key = `${group.key}:${group.signature}`;
          return (
            <div key={key} className="min-w-[172px] max-w-[260px] flex-1">
              <label className="label flex items-center justify-between gap-2">
                <span className="truncate">{group.label}</span>
                <span className="shrink-0 text-[10px] font-normal text-slate-400">绑定 {group.chartIds.length} 张图</span>
              </label>
              {group.kind === "enum" && group.operator === "eq" && (
                <Select
                  value={enumList(value)[0] ?? null}
                  onChange={(v) => onChange(group.key, group.signature, v ? [v] : [])}
                  options={[{ value: "", label: "全部" }, ...(group.options ?? []).map((v) => ({ value: v, label: v }))]}
                  placeholder="全部"
                  ariaLabel={group.label}
                />
              )}
              {group.kind === "enum" && group.operator !== "eq" && (
                <MultiSelect
                  value={enumList(value)}
                  onChange={(v) => onChange(group.key, group.signature, v)}
                  options={(group.options ?? []).map((v) => ({ value: v, label: v }))}
                  placeholder="全部"
                  ariaLabel={group.label}
                />
              )}
              {group.kind === "number" && (
                <NumberGroupControl
                  group={group}
                  value={value}
                  onChange={(v) => onChange(group.key, group.signature, v)}
                />
              )}
              {group.kind === "text" && (
                <input
                  className="input h-8 text-[12px]"
                  aria-label={group.label}
                  placeholder={group.operator === "eq" ? "等于…" : "包含…"}
                  value={typeof value === "string" ? value : ""}
                  onChange={(e) => onChange(group.key, group.signature, e.target.value)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
