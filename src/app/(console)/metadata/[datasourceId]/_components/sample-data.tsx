import {
  Eye, Loader2,
} from "lucide-react";
import { useState } from "react";
import { api } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";

/* ------------------------------------------------------------------ 样例数据 */

export function SampleData({ tableId }: { tableId: string }) {
  const [sample, setSample] = useState<{ columns: { name: string; type: string }[]; rows: Record<string, unknown>[]; error?: string } | null>(null);
  const [loading, setLoading] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const r = await api<{ sample: NonNullable<typeof sample> }>(`/api/catalog/${tableId}?sample=1`);
      setSample(r.sample ?? null);
    } catch {
      setSample({ columns: [], rows: [], error: "加载失败" });
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2 className="card-title">样例数据</h2>
          <p className="mt-0.5 text-[11.5px] text-slate-500">预览会应用你的行级过滤与列级遮蔽</p>
        </div>
        <button type="button" className="btn-secondary btn-sm" onClick={load} disabled={loading}>
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
          {sample ? "刷新" : "加载 20 行"}
        </button>
      </div>
      {sample ? (
        sample.error ? (
          <p className="px-4 py-6 text-center text-[12.5px] text-amber-700">{sample.error}</p>
        ) : sample.rows.length === 0 ? (
          <p className="px-4 py-6 text-center text-[12.5px] text-slate-400">没有可见数据（可能全部被行级权限过滤）</p>
        ) : (
          <div className="max-h-72 overflow-auto">
            <table className="data-table">
              <thead>
                <tr>
                  {sample.columns.map((c) => (
                    <th key={c.name}>{c.name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sample.rows.map((r, i) => (
                  <tr key={i}>
                    {sample.columns.map((c) => {
                      const v = r[c.name];
                      const num = typeof v === "number";
                      return (
                        <td key={c.name} className={cn("max-w-[220px] truncate", num && "num text-right")}>
                          {v === null || v === undefined ? <span className="text-slate-300">NULL</span> : String(v)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : (
        <p className="px-4 py-6 text-center text-[12.5px] text-slate-400">点击「加载」查看样例数据</p>
      )}
    </section>
  );
}

