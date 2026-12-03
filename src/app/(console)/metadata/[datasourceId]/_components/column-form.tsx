import {
  Info, TagIcon,
} from "lucide-react";
import { useState, useEffect } from "react";
import { Field } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { ChipInput, TagPicker } from "@/components/ui/chip-input";
import { formatNumber } from "@/lib/utils";
import { CLASS_LABEL, ROLE_LABEL, SEMANTIC_LABEL } from "../labels";
import type { Column, TagOption, TableNode } from "../types";

/* ------------------------------------------------------------------ 字段配置表单 */

export function ColumnForm({
  table,
  column,
  tagOptions,
  tagByKey,
  canWrite,
  onSaveAssets,
  onPatchColumn,
}: {
  table: TableNode;
  column: Column;
  tagOptions: TagOption[];
  tagByKey: Map<string, TagOption>;
  canWrite: boolean;
  onSaveAssets: (patch: { aliases?: string[]; keywords?: string[]; tags?: string[] }) => void;
  onPatchColumn: (patch: Record<string, string | boolean>) => void;
}) {
  const stats = column.stats as { nullRatio?: number; distinct?: number; samples?: string[] };
  const [desc, setDesc] = useState(column.comment);
  useEffect(() => setDesc(column.comment), [column.comment]);

  return (
    <>
      <section className="card p-4">
        <div className="mb-1.5 flex items-center justify-between">
          <h3 className="text-[13px] font-semibold text-slate-800">自定义描述</h3>
          <span className="text-[11px] text-slate-400">留空则使用源注释（{column.comment || "无"}）</span>
        </div>
        <textarea
          className="textarea"
          rows={3}
          value={desc}
          disabled={!canWrite}
          onChange={(e) => setDesc(e.target.value)}
          onBlur={() => desc !== column.comment && onPatchColumn({ comment: desc })}
          placeholder="例如：日前出清电价，单位为元/MWh，空值表示该时点未出清"
        />
      </section>

      <section className="card p-4">
        <div className="mb-3 flex items-center gap-1.5">
          <TagIcon className="h-3.5 w-3.5 text-slate-400" />
          <h3 className="text-[13px] font-semibold text-slate-800">召回资产</h3>
          <span className="text-[11px] text-slate-400">三者用途不同，请勿混填</span>
        </div>
        <div className="space-y-3.5">
          <Field
            label="别名"
            hint={
              <>
                字段的另一个名字，与字段名<b className="text-slate-700">等价</b>（用户用它称呼同一个字段）。同表内必须唯一，与其它字段重名会被拒绝。
              </>
            }
          >
            <ChipInput
              value={column.aliases}
              onChange={(v) => onSaveAssets({ aliases: v })}
              max={5}
              disabled={!canWrite}
              placeholder="如：售价、价格（回车或逗号添加）"
              tone="brand"
            />
          </Field>
          <Field
            label="关键词"
            hint={
              <>
                用户问什么话题时可能用到这个字段。<b className="text-slate-700">不保证等价</b>——只参与召回匹配，不会写进提示词，避免污染口径。
              </>
            }
          >
            <ChipInput
              value={column.keywords}
              onChange={(v) => onSaveAssets({ keywords: v })}
              max={10}
              disabled={!canWrite}
              placeholder="如：金额、成本、单价"
              tone="violet"
            />
          </Field>
          <Field label="标签（业务域）" hint={<>只能从「标签管理」的词表中选择。表级业务域由本表字段标签的 domain 单向推导，不会反向回写。</>}>
            <TagPicker value={column.tags} options={tagOptions} onChange={(v) => onSaveAssets({ tags: v })} disabled={!canWrite} />
            {column.tags.length > 0 && (
              <p className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-slate-500">
                业务域：
                {Array.from(new Set(column.tags.map((k) => tagByKey.get(k)?.domain).filter(Boolean))).map((d) => (
                  <span key={d} className="badge-green">
                    {d}
                  </span>
                ))}
                <span className="text-slate-400">→ 会并入本表业务域：{table.domains.join("、") || "（空）"}</span>
              </p>
            )}
          </Field>
        </div>
      </section>

      <section className="card p-4">
        <h3 className="mb-2.5 text-[13px] font-semibold text-slate-800">字段属性</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="中文名">
            <input
              className="input"
              defaultValue={column.displayName}
              disabled={!canWrite}
              onBlur={(e) => e.target.value !== column.displayName && onPatchColumn({ displayName: e.target.value })}
              placeholder="业务叫法"
            />
          </Field>
          <Field label="语义类型">
            <Select
              value={column.semanticType}
              onChange={(v) => onPatchColumn({ semanticType: v })}
              disabled={!canWrite}
              options={Object.entries(SEMANTIC_LABEL).map(([v, l]) => ({ value: v, label: l }))}
            />
          </Field>
          <Field label="业务角色">
            <Select
              value={column.role}
              onChange={(v) => onPatchColumn({ role: v })}
              disabled={!canWrite}
              options={Object.entries(ROLE_LABEL).map(([v, l]) => ({ value: v, label: l }))}
            />
          </Field>
          <Field label="敏感分类">
            <Select
              value={column.classification}
              onChange={(v) => onPatchColumn({ classification: v })}
              disabled={!canWrite}
              options={Object.entries(CLASS_LABEL).map(([v, l]) => ({ value: v, label: l }))}
            />
          </Field>
        </div>
      </section>

      <section className="card p-4">
        <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
          <Info className="h-3.5 w-3.5 text-slate-400" />
          基础元数据
          <span className="font-normal text-[11px] text-slate-400">同步得到，只读</span>
        </h3>
        <dl className="divide-y divide-slate-100 text-[12.5px]">
          {[
            ["源注释", column.comment || "—"],
            ["空值率", typeof stats.nullRatio === "number" ? `${(stats.nullRatio * 100).toFixed(1)}%` : "—"],
            ["基数", typeof stats.distinct === "number" ? formatNumber(stats.distinct) : "—"],
            ["样例", Array.isArray(stats.samples) && stats.samples.length ? stats.samples.slice(0, 8).join("、") : "—"],
          ].map(([k, v]) => (
            <div key={k} className="flex gap-3 py-1.5">
              <dt className="w-20 shrink-0 text-slate-500">{k}</dt>
              <dd className="min-w-0 flex-1 break-all text-slate-800">{v}</dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  );
}

