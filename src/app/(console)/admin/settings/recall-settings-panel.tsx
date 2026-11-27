"use client";

/**
 * 检索设置面板
 *
 * 只做「运行期可调、不改变数据语义」的参数。当前是检索 TopN：
 * 每次问数从数据源里挑多少张候选表交给模型。
 *
 * 取值过大：prompt 膨胀、模型反而更难选准；
 * 取值过小：相关表可能漏在外面。范围由后端 clamp（1~20）。
 */
import { useEffect, useState } from "react";
import { Loader2, RotateCcw, Save, SlidersHorizontal } from "lucide-react";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";

type Payload = {
  settings: { recall: { maxTables: number } };
  limits: { maxTables: { min: number; max: number } };
};

const PRESETS = [
  { v: 4, label: "精简", hint: "表少、速度快，容易漏表" },
  { v: 6, label: "默认", hint: "推荐" },
  { v: 10, label: "宽松", hint: "候选更全，prompt 更长" },
];

export function RecallSettingsPanel({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const [current, setCurrent] = useState<number | null>(null);
  const [draft, setDraft] = useState<number>(6);
  const [limits, setLimits] = useState({ min: 1, max: 20 });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api<Payload>("/api/admin/settings")
      .then((r) => {
        if (!alive) return;
        setCurrent(r.settings.recall.maxTables);
        setDraft(r.settings.recall.maxTables);
        setLimits(r.limits.maxTables);
      })
      .catch((e: Error) => {
        if (alive) toast.push({ kind: "error", title: "读取设置失败", description: e.message });
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function save() {
    setSaving(true);
    try {
      const r = await api<Payload>("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({ recall: { maxTables: draft } }),
      });
      setCurrent(r.settings.recall.maxTables);
      setDraft(r.settings.recall.maxTables);
      toast.push({ kind: "success", title: "已保存", description: `检索 TopN 现在是 ${r.settings.recall.maxTables} 张` });
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const dirty = current !== null && draft !== current;

  return (
    <section className="card max-w-2xl p-4">
      <div className="flex items-center gap-2 text-[12.5px] font-medium text-slate-700">
        <SlidersHorizontal className="h-4 w-4 text-slate-400" />
        检索设置
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-slate-500">
        每次问数会从数据源里按相关度挑出候选表交给模型。TopN 是候选表的上限 ——
        调大可覆盖更多表，但提示词会变长；调小更快，但相关表可能被挤出去。
      </p>

      {loading ? (
        <div className="mt-4 flex items-center gap-2 text-[12px] text-slate-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          读取中…
        </div>
      ) : (
        <>
          <div className="mt-4 flex items-end gap-3">
            <div>
              <label htmlFor="topn" className="text-[12px] font-medium text-slate-600">
                候选表上限（TopN）
              </label>
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  id="topn"
                  type="number"
                  min={limits.min}
                  max={limits.max}
                  value={draft}
                  disabled={!canEdit || saving}
                  onChange={(e) => {
                    const v = Math.round(Number(e.target.value));
                    if (!Number.isFinite(v)) return;
                    setDraft(Math.min(limits.max, Math.max(limits.min, v)));
                  }}
                  className="input w-24 text-center font-mono"
                />
                <span className="text-[11.5px] text-slate-400">
                  可选 {limits.min}~{limits.max} 张
                </span>
              </div>
            </div>
            <div className="ml-auto flex gap-1.5">
              {PRESETS.map((p) => (
                <button
                  key={p.v}
                  type="button"
                  disabled={!canEdit || saving}
                  title={p.hint}
                  onClick={() => setDraft(p.v)}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-[12px] transition",
                    draft === p.v
                      ? "border-brand-300 bg-brand-50 text-brand-700"
                      : "border-slate-200 bg-white text-slate-600 hover:border-slate-300",
                    (!canEdit || saving) && "cursor-not-allowed opacity-50",
                  )}
                >
                  {p.label} {p.v}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={save}
              disabled={!canEdit || !dirty || saving}
              className="btn-primary btn-sm"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              保存
            </button>
            {dirty && (
              <button
                type="button"
                onClick={() => setDraft(current ?? 6)}
                disabled={saving}
                className="btn-secondary btn-sm"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                撤销
              </button>
            )}
            <span className="ml-auto text-[11.5px] text-slate-400">
              {current !== null && (
                <>
                  当前生效：<span className="font-mono text-slate-600">{current}</span> 张
                </>
              )}
            </span>
          </div>

          {!canEdit && (
            <p className="mt-3 text-[11.5px] text-amber-700">你没有「维护系统设置」权限，只能查看。</p>
          )}
        </>
      )}
    </section>
  );
}
