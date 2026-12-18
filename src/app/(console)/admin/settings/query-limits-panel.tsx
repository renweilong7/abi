"use client";

import { useEffect, useState } from "react";
import { Loader2, RotateCcw, Save, SlidersHorizontal } from "lucide-react";
import { api, useToast } from "@/components/ui/toast";
import { DATE_PRESETS, type DatePreset } from "@/types/dashboard";
import { DATE_PRESET_LABELS, datePresetMaxDays } from "@/lib/query-limits";

type Payload = {
  settings: {
    recall: { maxTables: number };
    query: { maxRows: number };
    dashboard: { defaultDatePreset: DatePreset; maxDateSpanDays: number };
  };
  limits: {
    maxTables: { min: number; max: number };
    queryMaxRows: { min: number; max: number };
    dashboardMaxDateSpanDays: { min: number; max: number };
  };
};

export function QueryLimitsPanel({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const [current, setCurrent] = useState<Payload["settings"]["query"] & Payload["settings"]["dashboard"] | null>(null);
  const [maxRows, setMaxRows] = useState(1000);
  const [defaultDatePreset, setDefaultDatePreset] = useState<DatePreset>("last_30d");
  const [maxDateSpanDays, setMaxDateSpanDays] = useState(366);
  const [limits, setLimits] = useState({
    query: { min: 1, max: 1000 },
    date: { min: 1, max: 3650 },
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api<Payload>("/api/admin/settings")
      .then((r) => {
        if (!alive) return;
        setCurrent({ ...r.settings.query, ...r.settings.dashboard });
        setMaxRows(r.settings.query.maxRows);
        setDefaultDatePreset(r.settings.dashboard.defaultDatePreset);
        setMaxDateSpanDays(r.settings.dashboard.maxDateSpanDays);
        setLimits({
          query: r.limits.queryMaxRows,
          date: r.limits.dashboardMaxDateSpanDays,
        });
      })
      .catch((e: Error) => {
        if (alive) toast.push({ kind: "error", title: "读取查询限制失败", description: e.message });
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const presetTooLong = datePresetMaxDays(defaultDatePreset) > maxDateSpanDays;
  const dirty =
    current !== null &&
    (maxRows !== current.maxRows ||
      defaultDatePreset !== current.defaultDatePreset ||
      maxDateSpanDays !== current.maxDateSpanDays);

  async function save() {
    if (presetTooLong) return;
    setSaving(true);
    try {
      const r = await api<Payload>("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({
          query: { maxRows },
          dashboard: { defaultDatePreset, maxDateSpanDays },
        }),
      });
      setCurrent({ ...r.settings.query, ...r.settings.dashboard });
      setMaxRows(r.settings.query.maxRows);
      setDefaultDatePreset(r.settings.dashboard.defaultDatePreset);
      setMaxDateSpanDays(r.settings.dashboard.maxDateSpanDays);
      toast.push({
        kind: "success",
        title: "查询限制已保存",
        description: `全局行数 ${r.settings.query.maxRows}，默认 ${DATE_PRESET_LABELS[r.settings.dashboard.defaultDatePreset]}，最长 ${r.settings.dashboard.maxDateSpanDays} 天`,
      });
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card max-w-2xl p-4">
      <div className="flex items-center gap-2 text-[12.5px] font-medium text-slate-700">
        <SlidersHorizontal className="h-4 w-4 text-slate-400" />
        查询与看板限制
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-slate-500">
        全局行数上限由问数与看板共用；看板时间限制只作用于看板图表。普通用户不能修改这些设置。
      </p>

      {loading ? (
        <div className="mt-4 flex items-center gap-2 text-[12px] text-slate-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          读取中…
        </div>
      ) : (
        <>
          <div className="mt-4 grid gap-4">
            <div>
              <label htmlFor="query-max-rows" className="text-[12px] font-medium text-slate-600">
                全局单次查询最大行数（问数 / 看板共用）
              </label>
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  id="query-max-rows"
                  type="number"
                  min={limits.query.min}
                  max={limits.query.max}
                  value={maxRows}
                  disabled={!canEdit || saving}
                  onChange={(e) => {
                    const v = Math.round(Number(e.target.value));
                    if (!Number.isFinite(v)) return;
                    setMaxRows(Math.min(limits.query.max, Math.max(limits.query.min, v)));
                  }}
                  className="input w-28 text-center font-mono"
                />
                <span className="text-[11.5px] text-slate-400">
                  可选 {limits.query.min}~{limits.query.max} 行；看板超限直接报错不截断，问数以该上限为结果窗口
                </span>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="dashboard-default-date" className="text-[12px] font-medium text-slate-600">
                  看板默认日期范围
                </label>
                <select
                  id="dashboard-default-date"
                  className="select mt-1.5 h-9 text-[12px]"
                  value={defaultDatePreset}
                  disabled={!canEdit || saving}
                  onChange={(e) => setDefaultDatePreset(e.target.value as DatePreset)}
                >
                  {DATE_PRESETS.map((p) => (
                    <option key={p} value={p} disabled={datePresetMaxDays(p) > maxDateSpanDays}>
                      {DATE_PRESET_LABELS[p]}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                  只用于换算看板打开时的初始开始/结束日期；看板日期框本身只显示开始/结束日期。
                </p>
              </div>
              <div>
                <label htmlFor="dashboard-max-date" className="text-[12px] font-medium text-slate-600">
                  最大日期跨度（天）
                </label>
                <input
                  id="dashboard-max-date"
                  type="number"
                  min={limits.date.min}
                  max={limits.date.max}
                  value={maxDateSpanDays}
                  disabled={!canEdit || saving}
                  onChange={(e) => {
                    const v = Math.round(Number(e.target.value));
                    if (!Number.isFinite(v)) return;
                    setMaxDateSpanDays(Math.min(limits.date.max, Math.max(limits.date.min, v)));
                  }}
                  className="input mt-1.5 w-32 text-center font-mono"
                />
              </div>
            </div>
            {presetTooLong && (
              <p className="text-[11.5px] text-red-600">
                默认日期范围「{DATE_PRESET_LABELS[defaultDatePreset]}」最多可能超过{" "}
                {datePresetMaxDays(defaultDatePreset)} 天，不能大于最大日期跨度 {maxDateSpanDays} 天。请调整其中一项。
              </p>
            )}
          </div>

          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void save()}
              disabled={!canEdit || !dirty || saving || presetTooLong}
              className="btn-primary btn-sm"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              保存
            </button>
            {dirty && current && (
              <button
                type="button"
                onClick={() => {
                  setMaxRows(current.maxRows);
                  setDefaultDatePreset(current.defaultDatePreset);
                  setMaxDateSpanDays(current.maxDateSpanDays);
                }}
                disabled={saving}
                className="btn-secondary btn-sm"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                撤销
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
