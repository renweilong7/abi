"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Search, Ruler, Trash2, BadgeCheck, Calculator } from "lucide-react";
import { PageHeader, EmptyState } from "@/components/ui/primitives";
import { api, useToast } from "@/components/ui/toast";
import { DerivedFieldModal } from "@/components/govern/derived-field-modal";

/**
 * 指标中心：**只管理派生字段**
 *
 * 指标的唯一形态是「派生字段」（`fields.kind = "derived"` + `derived_fields`），
 * 见 docs/field-entity-design.md 与 docs/semantic-assets-concept.md。
 * 旧的 `metrics` 表（度量列 + 聚合方式 + 自由文本表达式）已下线：
 * 它与派生字段是两套并行的「指标」实现，同一件事存两处，模型不知道按哪个算。
 *
 * 口径的表达方式因此也变了：不再是 `agg + metricColumn + expression` 三段文本，
 * 而是一棵**结构化公式树**（`derived_fields.formula`），可以自底向上推导类型、
 * 检测循环依赖、编译成 SQL。
 */
type Status = "draft" | "certified" | "deprecated";

/** `/api/fields` 全局列表返回的一项（派生字段） */
export type DerivedItem = {
  id: string;
  objectId: string | null;
  key: string;
  displayName: string;
  dataType: string;
  enabled: boolean;
  code: string;
  status: Status;
  unit: string;
  folder: string;
  owner: string;
  description: string;
  format: string;
  tableName: string;
  datasourceName: string;
  tableNames: string[];
};

const STATUS_LABEL: Record<string, string> = { draft: "草稿", certified: "已认证", deprecated: "已废弃" };
const TYPE_LABEL: Record<string, string> = {
  decimal: "小数",
  integer: "整数",
  percentage: "百分比",
  string: "文本",
  boolean: "布尔",
  timestamp: "时间",
};

export function MetricsPage({ items, canWrite }: { items: DerivedItem[]; canWrite: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);

  const grouped = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const list = items.filter(
      (i) =>
        !kw ||
        i.displayName.toLowerCase().includes(kw) ||
        i.key.toLowerCase().includes(kw) ||
        i.code.toLowerCase().includes(kw) ||
        i.description.toLowerCase().includes(kw),
    );
    const map = new Map<string, DerivedItem[]>();
    for (const i of list) {
      const key = i.folder || "未分类";
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(i);
    }
    return Array.from(map.entries());
  }, [items, q]);

  async function remove(i: DerivedItem) {
    if (!confirm(`删除指标「${i.displayName || i.key}」？\n\n被其他指标引用时会被拒绝，需先处理引用关系。`)) return;
    try {
      await api(`/api/fields?id=${i.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  async function certify(i: DerivedItem, next: Status) {
    try {
      await api("/api/fields", { method: "PATCH", body: JSON.stringify({ id: i.id, status: next }) });
      toast.push({ kind: "success", title: next === "certified" ? "已认证" : "已撤销认证" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    }
  }

  return (
    <div>
      <PageHeader
        title="指标中心"
        description="指标是「派生字段」：由字段计算得出，具备结构化公式与可推导类型。口径随 search_assets 的 metrics[] 下发给模型，无需额外查询。"
        actions={
          canWrite && (
            <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" />
              新增指标
            </button>
          )
        }
      />

      <div className="relative mb-3 max-w-md">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input
          className="input input-icon"
          placeholder="搜索指标名称、标识、编码或说明"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="搜索指标"
        />
      </div>

      {items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Ruler className="h-5 w-5" />}
            title="还没有定义指标"
            description="指标由字段计算得出：选择输入字段、填写公式，系统会自动推导类型与格式。"
            action={
              canWrite && (
                <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
                  新增指标
                </button>
              )
            }
          />
        </div>
      ) : (
        <div className="space-y-4">
          {grouped.map(([folder, list]) => (
            <section key={folder} className="card overflow-hidden">
              <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/60 px-4 py-2">
                <h2 className="text-[12.5px] font-semibold text-slate-600">{folder}</h2>
                <span className="text-[11.5px] text-slate-400">{list.length} 个指标</span>
              </div>
              <div className="table-wrap rounded-none border-0">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>指标</th>
                      <th>类型 / 格式</th>
                      <th>涉及表</th>
                      <th>说明</th>
                      <th>状态</th>
                      {canWrite && <th />}
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((m) => (
                      <tr key={m.id}>
                        <td>
                          <p className="font-medium text-slate-900">{m.displayName || m.key}</p>
                          <p className="font-mono text-[11px] text-slate-400">{m.code || m.key}</p>
                        </td>
                        <td>
                          <span className="text-[12px] text-slate-700">{TYPE_LABEL[m.dataType] ?? m.dataType}</span>
                          {m.unit && <p className="mt-0.5 text-[11px] text-slate-400">单位 {m.unit}</p>}
                        </td>
                        <td className="max-w-[200px]">
                          <p className="text-[12px] text-slate-700">{(m.tableNames.length ? m.tableNames : [m.tableName || "—"]).join("、")}</p>
                          <p className="text-[11px] text-slate-400">{m.datasourceName}</p>
                        </td>
                        <td className="max-w-[220px]">
                          <p className="truncate text-[12px] text-slate-600" title={m.description}>
                            {m.description || "—"}
                          </p>
                        </td>
                        <td>
                          {m.status === "certified" ? (
                            <button type="button" disabled={!canWrite} onClick={() => certify(m, "draft")} title="点击撤销认证">
                              <span className="badge-amber">
                                <BadgeCheck className="h-3 w-3" />
                                已认证
                              </span>
                            </button>
                          ) : m.status === "deprecated" ? (
                            <span className="badge-slate">已废弃</span>
                          ) : (
                            <button type="button" disabled={!canWrite} onClick={() => certify(m, "certified")} title="点击认证">
                              <span className="badge-slate hover:bg-emerald-50 hover:text-emerald-700">
                                {STATUS_LABEL[m.status] ?? m.status} · 去认证
                              </span>
                            </button>
                          )}
                        </td>
                        {canWrite && (
                          <td>
                            <div className="flex items-center justify-end gap-1">
                              {/*
                                指标的口径由「输入 + 公式」构成，编辑它等价于重建依赖关系，
                                当前只提供删除后重建（避免静默改坏已被引用的口径）。
                              */}
                              <button
                                type="button"
                                className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50"
                                onClick={() => remove(m)}
                                aria-label="删除"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      )}

      <DerivedFieldModal
        open={creating}
        onClose={() => setCreating(false)}
        onSaved={() => {
          setCreating(false);
          router.refresh();
        }}
      />
    </div>
  );
}
