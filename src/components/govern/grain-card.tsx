"use client";

/**
 * 业务粒度（Grain）配置卡片
 *
 * 语义：**这张表的一行代表什么** —— 用哪几列的组合唯一定位一行，例如
 *   事实订单  → order_id                    一行 = 一个订单
 *   订单商品  → order_no + sku_id           一行 = 一个订单里的一个商品
 *   行为流水  → customer_id + stat_date     一行 = 一个客户当天的记录
 *
 * 为什么是「选列」而不是自由文本 / 主键：
 *   - 主键与关联关系描述的是**技术结构**（能不能连、怎么连），物理主键却不一定等于
 *     业务粒度（流水表主键是自增 id，业务粒度是「客户 + 天」），视图还可能根本没有主键；
 *   - 自由文本模型读得懂，但无法据此写出确定的 SELECT，而且不同人的描述会漂移。
 *   粒度键是**可执行**的声明：模型能直接拿它写 COUNT(DISTINCT a, b) 或"先聚合再计数"。
 *
 * 生效方式：它**不参与 SQL 改写**，只随 get_table_detail 下发给模型，作为口径声明。
 * 补充说明用来解释粒度键之外的口径（如「每天只保留首条」）。
 */
import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Gauge, Info, Loader2, Save, Trash2, Undo2 } from "lucide-react";
import { api, useToast } from "@/components/ui/toast";
import { MultiSelect } from "@/components/ui/select";

/** 与服务端的 GRAIN_NOTE_MAX_LEN 保持一致：超出部分会被截断 */
const GRAIN_NOTE_MAX_LEN = 200;

type ColumnBrief = {
  name: string;
  displayName: string;
  comment: string;
  dataType: string;
  enabled: boolean;
  isPk: boolean;
};

type GrainState = { keys: string[]; note: string };

/** 比较「是否有未保存改动」：粒度键按数组逐位比较，说明按 trim 后比较 */
function same(a: GrainState, b: GrainState): boolean {
  return a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i]) && a.note.trim() === b.note.trim();
}

export function GrainCard({
  tableId,
  tableName,
  columns,
  initialKeys,
  initialNote,
  canWrite,
  onSaved,
}: {
  tableId: string;
  tableName: string;
  /** 本表的全部字段（含停用的：停用但已被选作旧粒度键的仍要显示出来） */
  columns: ColumnBrief[];
  /** 服务端当前值（页面渲染时读自 objects.grain / grain_note） */
  initialKeys: string[];
  initialNote: string;
  canWrite: boolean;
  /** 保存成功后回调：只同步父组件里的本地副本，父组件不要再发一次请求 */
  onSaved: (next: GrainState) => void;
}) {
  const toast = useToast();
  const initial = useMemo<GrainState>(() => ({ keys: initialKeys, note: initialNote }), [initialKeys, initialNote]);
  const [draft, setDraft] = useState<GrainState>(initial);
  const [saving, setSaving] = useState(false);
  // 切换到另一张表时重置草稿（依赖只放 tableId：保存后父组件回传的新值不应覆盖草稿）
  useEffect(() => {
    setDraft(initial);
  }, [tableId]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 可选字段：只列启用的（停用列不进任何下游，选它当粒度键没有意义） */
  const options = useMemo(
    () =>
      columns
        .filter((c) => c.enabled)
        .map((c) => ({
          value: c.name,
          label: c.name,
          hint: [c.isPk ? "主键" : "", c.dataType, c.displayName || c.comment].filter(Boolean).join(" · "),
        })),
    [columns],
  );
  /** 已被选作粒度键、但现在不存在或已停用的列：提示用户重新选，而不是静默丢掉 */
  const staleKeys = draft.keys.filter((k) => !columns.some((c) => c.name === k && c.enabled));

  const dirty = !same(draft, initial);
  const pkColumns = columns.filter((c) => c.isPk).map((c) => c.name);
  const canSave = draft.keys.length > 0 && staleKeys.length === 0 && dirty;

  async function save(next: GrainState) {
    setSaving(true);
    try {
      const r = await api<{ grain?: string[]; grainNote?: string }>(`/api/catalog/${tableId}`, {
        method: "PATCH",
        body: JSON.stringify({ grain: next.keys, grainNote: next.note.trim() }),
      });
      // 以**服务端回传**为准（服务端会再做去重 / trim / 截断）
      const saved: GrainState = { keys: r.grain ?? next.keys, note: r.grainNote ?? next.note.trim() };
      onSaved(saved);
      setDraft(saved);
      toast.push({
        kind: "success",
        title: saved.keys.length ? "业务粒度已保存" : "已清除业务粒度",
        description: saved.keys.length
          ? "问数时会随表详情告知模型：用这些列的组合唯一定位一行"
          : "问数时不再声明这张表的一行代表什么",
      });
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const declared = initial.keys.length > 0;

  return (
    <section className="card p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-slate-800">
            <Gauge className="h-3.5 w-3.5 text-sky-600" />
            业务粒度
            {declared && (
              <span className="badge-green">
                已声明 {initial.keys.length} 列
              </span>
            )}
          </h3>
          <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">
            选<b className="text-slate-700">哪几列的组合唯一定位一行</b>，例如「一行 = 一个订单」选{" "}
            <span className="rounded bg-slate-100 px-1 font-mono text-[11px] text-slate-700">order_id</span>
            ，「一行 = 一个订单里的一个商品」选{" "}
            <span className="rounded bg-slate-100 px-1 font-mono text-[11px] text-slate-700">order_no + sku_id</span>
            。问数时会随表详情告知模型，避免把「一行」当成人/订单去计数，或选错关联方向导致重复求和。
          </p>
        </div>
        {canWrite && declared && (
          <button
            type="button"
            className="btn-ghost btn-sm shrink-0 px-1.5 text-red-600 hover:bg-red-50"
            onClick={() => void save({ keys: [], note: "" })}
            disabled={saving}
            title="清除业务粒度"
            aria-label="清除业务粒度"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="space-y-2.5">
        <div>
          <label className="mb-1 block text-[11.5px] font-medium text-slate-600">粒度键</label>
          <MultiSelect
            value={draft.keys}
            onChange={(keys) => setDraft((d) => ({ ...d, keys }))}
            options={options}
            searchable
            disabled={!canWrite}
            placeholder="选择能唯一定位一行的列（可多选）"
            ariaLabel="粒度键"
          />
        </div>

        <div>
          <label className="mb-1 block text-[11.5px] font-medium text-slate-600">
            补充说明 <span className="font-normal text-slate-400">可选</span>
          </label>
          <input
            className="input"
            maxLength={GRAIN_NOTE_MAX_LEN}
            value={draft.note}
            disabled={!canWrite}
            onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))}
            placeholder="例：只保留每个客户每天的首次访问"
            aria-label="粒度补充说明"
          />
        </div>
      </div>

      {staleKeys.length > 0 && (
        <p className="mt-2 flex items-start gap-1.5 text-[11.5px] text-amber-700">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            {staleKeys.map((k) => (
              <span key={k} className="mr-1 font-mono">
                {k}
              </span>
            ))}
            已停用或在源端不存在，不能再作为粒度键。请移除后重新保存。
          </span>
        </p>
      )}

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <span>
          物理主键：
          {pkColumns.length ? (
            <span className="font-mono text-slate-600">{pkColumns.join(" + ")}</span>
          ) : (
            <span>无</span>
          )}
          {pkColumns.length > 0 && !sameKeys(pkColumns, draft.keys) && draft.keys.length > 0 && (
            <span className="ml-1 text-slate-400">（与粒度键不同——这在流水表/明细表里很常见）</span>
          )}
        </span>
        {draft.keys.length > 0 && (
          <span className="ml-auto">
            生成去重计数：<span className="font-mono text-slate-600">{`COUNT(DISTINCT ${draft.keys.join(", ")})`}</span>
          </span>
        )}
      </div>

      <div className="mt-3 flex items-start gap-1.5 rounded-lg bg-sky-50/70 px-3 py-2 text-[11.5px] leading-relaxed text-sky-900 ring-1 ring-inset ring-sky-600/10">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          生效位置：<b>问数</b> 写进 get_table_detail 的表详情，作为口径声明。它
          <b>不改写 SQL</b>——要强制带上行范围用「默认筛选」，要限制某个账号可见的行用「数据范围」。
          物理主键不一定等于业务粒度（流水表主键是自增 id，业务粒度可能是「客户 + 天」），所以单独声明。
        </span>
      </div>

      {!canWrite && !declared && (
        <p className="mt-2 text-[11.5px] text-slate-400">未声明——问数时不会说明{tableName}的一行代表什么</p>
      )}

      {canWrite && dirty && (
        <div className="mt-3 flex items-center justify-end gap-2">
          {draft.keys.length === 0 ? (
            <span className="text-[11.5px] text-amber-700">至少要选一列；要清除声明请用右上角按钮</span>
          ) : (
            <span className="text-[11.5px] text-amber-700">有未保存的改动</span>
          )}
          <button type="button" className="btn-ghost btn-sm" onClick={() => setDraft(initial)} disabled={saving}>
            <Undo2 className="h-3.5 w-3.5" />
            撤销
          </button>
          <button type="button" className="btn-primary btn-sm" onClick={() => void save(draft)} disabled={!canSave || saving}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            保存业务粒度
          </button>
        </div>
      )}
    </section>
  );
}

function sameKeys(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
