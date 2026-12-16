import {
  Clock, Ruler, ShieldAlert, Wand2,
} from "lucide-react";
import { useState, useEffect } from "react";
import Link from "next/link";
import { Field } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { RelationsCard } from "@/components/govern/relations-card";
import { LookupCard } from "@/components/govern/lookup-card";
import { DefaultFilterCard } from "@/components/govern/default-filter-card";
import { GrainCard } from "@/components/govern/grain-card";
import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/utils";
import { hasAssets, isTimeLike } from "../fields-config-logic";
import { SampleData } from "./sample-data";
import { CLASS_LABEL, ROLE_LABEL, SEMANTIC_LABEL } from "../labels";
import type { DefaultFilterTree, TableNode, TagOption } from "../types";

/* ------------------------------------------------------------------ 表配置面板组 */

/**
 * 把「逗号分隔的字符串」拆成词数组。
 * 中英文逗号、顿号都当分隔符——治理人员写「订单表、订单主表」和「订单表,订单主表」都该生效。
 */
function splitWords(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、;；\n]+/)) {
    const w = part.trim().slice(0, 32);
    if (!w) continue;
    const k = w.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(w);
  }
  return out;
}

export function TablePanels({
  datasource,
  table,
  tagByKey,
  tableScopes,
  scopeUnrestricted,
  canWrite,
  canSyncFk,
  domainOptions,
  datasourceDefaultDomain,
  saving,
  onPatchTable,
  onTableSaved,
  onToggleSemantic,
  onToggleAllColumns,
  onPatchColumn,
  onInferAll,
  onPickColumn,
}: {
  datasource: { id: string; name: string };
  table: TableNode;
  tagByKey: Map<string, TagOption>;
  tableScopes: string[];
  scopeUnrestricted: boolean;
  canWrite: boolean;
  /** 可选的业务域（表级归属下拉用） */
  domainOptions: { id: string; name: string }[];
  /** 该表所属数据源的默认域：表没单独指定时跟随它 */
  datasourceDefaultDomain: { id: string; name: string } | null;
  canSyncFk: boolean;
  saving: boolean;
  onPatchTable: (patch: {
    displayName?: string;
    aliases?: string[];
    keywords?: string[];
    description?: string;
    owner?: string;
    certified?: boolean;
    timeDimension?: string;
    domainId?: string;
    defaultFilter?: DefaultFilterTree;
  }) => void;
  /** 只把新值同步进本地副本（卡片自己发保存请求时用，不再重复 PATCH） */
  onTableSaved: (patch: Partial<TableNode>) => void;
  onToggleSemantic: (next: boolean) => void;
  onToggleAllColumns: (enabled: boolean) => void;
  onPatchColumn: (columnId: string, patch: Record<string, string | boolean>) => void;
  onInferAll: () => void;
  onPickColumn: (columnId: string) => void;
}) {
  const [displayName, setDisplayName] = useState(table.displayName);
  const [description, setDescription] = useState(table.description);
  useEffect(() => setDisplayName(table.displayName), [table.displayName]);
  useEffect(() => setDescription(table.description), [table.description]);
  const sensitiveCols = table.columns.filter((c) => c.classification !== "none");
  const timeCols = table.columns.filter(isTimeLike);

  return (
    <>
      <section className="card p-4">
        <h3 className="mb-2.5 text-[13px] font-semibold text-slate-800">表级配置</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="中文名">
            <input
              className="input"
              value={displayName}
              disabled={!canWrite}
              onChange={(e) => setDisplayName(e.target.value)}
              onBlur={() => displayName !== table.displayName && onPatchTable({ displayName })}
              placeholder="业务叫法"
            />
          </Field>
          <Field label="时间维度" hint="问数时「本月/近7天」的默认截断字段">
            <Select
              value={table.timeDimension}
              onChange={(v) => onPatchTable({ timeDimension: v })}
              searchable
              disabled={!canWrite}
              options={[
                { value: "", label: "不设置" },
                ...timeCols.map((c) => ({ value: c.name, label: c.name, hint: [c.displayName, c.comment].filter(Boolean).join(" · ") || c.dataType })),
                ...table.columns.filter((c) => !isTimeLike(c)).map((c) => ({ value: c.name, label: c.name, hint: `${c.dataType} · 非时间类型` })),
              ]}
            />
          </Field>
          <Field
            label="业务域"
            hint={
              datasourceDefaultDomain
                ? `这张表属于哪个业务领域。选「跟随库」它会随库的默认域（${datasourceDefaultDomain.name}）变化`
                : "这张表属于哪个业务领域。域是问数的检索导航单元，Agent 先看域再找表"
            }
          >
            <Select
              value={table.domainId}
              onChange={(v) => onPatchTable({ domainId: v })}
              searchable
              disabled={!canWrite}
              options={[
                // 空值语义是「跟随库」而不是「未归类」：库有默认域时自动继承
                {
                  value: "",
                  label: datasourceDefaultDomain ? `跟随库（${datasourceDefaultDomain.name}）` : "跟随库（库没有默认域 → 未归类）",
                },
                ...domainOptions.map((d) => ({ value: d.id, label: d.name })),
              ]}
            />
          </Field>
          <Field label="负责人">
            <input
              className="input"
              defaultValue={table.owner}
              disabled={!canWrite}
              onBlur={(e) => e.target.value !== table.owner && onPatchTable({ owner: e.target.value })}
              placeholder="负责人"
            />
          </Field>
          <Field label="描述" className="sm:col-span-2">
            <textarea
              className="textarea"
              rows={3}
              value={description}
              disabled={!canWrite}
              onChange={(e) => setDescription(e.target.value)}
              onBlur={() => description !== table.description && onPatchTable({ description })}
              placeholder="这张表记录什么？粒度是什么？有哪些注意事项？"
            />
          </Field>
          <div className="sm:col-span-2">
            <Switch
              checked={table.certified}
              onChange={(v) => onPatchTable({ certified: v })}
              disabled={!canWrite}
              label="标记为已认证资产"
              description="认证表在问数召回时优先级更高，并会展示认证徽标"
            />
          </div>
        </div>
      </section>

      <section className="card p-4">
        <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
          生效业务域
          <span className="font-normal text-[11px] text-slate-400">只读（表级归属，或继承数据源默认域）</span>
        </h3>
        <div className="flex flex-wrap items-center gap-1">
          {table.domains.length ? (
            table.domains.map((d) => (
              <span key={d} className="badge-green">
                {d}
              </span>
            ))
          ) : (
            <span className="text-[12px] text-slate-400">未归类</span>
          )}
        </div>
        <p className="mt-2 text-[11.5px] text-slate-400">
          {table.domainId
            ? "来源：表级直接指定（在上方「表级配置 → 业务域」修改）"
            : datasourceDefaultDomain
              ? `来源：跟随数据源默认域（${datasourceDefaultDomain.name}）`
              : "来源：未设置；可在上方表级配置中选择业务域，或给数据源设置默认域"}
        </p>
      </section>

      <GrainCard
        tableId={table.id}
        tableName={table.name}
        columns={table.columns.map((c) => ({
          name: c.name,
          displayName: c.displayName,
          comment: c.comment,
          dataType: c.dataType,
          enabled: c.enabled,
          isPk: c.isPk,
        }))}
        initialKeys={table.grain}
        initialNote={table.grainNote}
        canWrite={canWrite}
        onSaved={(next) => onTableSaved({ grain: next.keys, grainNote: next.note })}
      />

      <DefaultFilterCard
        tableId={table.id}
        tableName={table.name}
        columns={table.columns.map((c) => ({
          name: c.name,
          displayName: c.displayName,
          comment: c.comment,
          dataType: c.dataType,
          enabled: c.enabled,
        }))}
        initial={table.defaultFilter}
        canWrite={canWrite}
        // 保存请求由卡片自己发；这里只同步左侧/本地的表数据，避免再发一次 PATCH
        onSaved={(next) => onTableSaved({ defaultFilter: next })}
      />

      <section className="card p-4">
        <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
          <Clock className="h-3.5 w-3.5 text-slate-400" />
          分析口径
        </h3>
        <Switch
          checked={table.inSemanticLayer}
          onChange={onToggleSemantic}
          disabled={!canWrite}
          label="纳入问数召回"
          description="纳入后该表可被问数检索到，也可作为表关联关系的端点；移出则只保留元数据，不参与任何问数。"
        />
        <p className="mt-2 text-[11.5px] text-slate-500">
          生效数据范围：{scopeUnrestricted ? "不限（管理员）" : tableScopes.length ? tableScopes.join("、") : "无"}
        </p>
      </section>

      <RelationsCard
        objectId={table.id}
        objectName={table.name}
        datasourceId={datasource.id}
        columns={table.columns.map((c) => ({ name: c.name, dataType: c.dataType, isPk: c.isPk, comment: c.comment, displayName: c.displayName }))}
        canWrite={canWrite}
        canSyncFk={canSyncFk}
        inRecall={table.inSemanticLayer}
      />

      {/*
        维度退化是与「关联关系」并列的**独立声明**，不是关联上的一个开关：
        它会让引擎自动改变执行的 SQL，必须是治理人员有意识的配置。
      */}
      <LookupCard objectId={table.id} datasourceId={datasource.id} canWrite={canWrite} />

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">字段与治理信息</h2>
            <p className="mt-0.5 text-[11.5px] text-slate-500">
              取消勾选的字段不会出现在问数、业务口径、质量规则、授权等任何后续流程；点击字段名进入详细配置
            </p>
          </div>
          <span className="text-[12px] text-slate-500">
            已启用 {table.columns.filter((c) => c.enabled).length} / {table.columns.length} · {sensitiveCols.length} 个敏感字段
          </span>
        </div>
        <div className="flex items-center gap-2 border-b border-slate-100 bg-slate-50/60 px-4 py-1.5 text-[11.5px] text-slate-500">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-brand-800"
              checked={table.columns.length > 0 && table.columns.every((c) => c.enabled)}
              onChange={(e) => onToggleAllColumns(e.target.checked)}
              disabled={!canWrite}
            />
            全选 / 全不选
          </label>
          <span className="ml-auto text-[11px] text-slate-400">语义类型、业务角色、敏感分类可在字段详情里修改</span>
        </div>
        <div className="table-wrap rounded-none border-0">
          <table className="data-table">
            <thead>
              <tr>
                <th className="w-9">启用</th>
                <th>字段</th>
                <th>类型</th>
                <th>语义</th>
                <th>业务角色</th>
                <th>敏感</th>
                <th>召回资产</th>
                <th className="text-right">空值率</th>
                <th className="text-right">基数</th>
                {canWrite && <th />}
              </tr>
            </thead>
            <tbody>
              {table.columns.map((c) => {
                const stats = c.stats as { nullRatio?: number; distinct?: number };
                return (
                  <tr key={c.id} className={cn(!c.enabled && "bg-slate-50/60 opacity-60")}>
                    <td>
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5 accent-brand-800"
                        checked={c.enabled}
                        onChange={(e) => onPatchColumn(c.id, { enabled: e.target.checked })}
                        disabled={!canWrite}
                        aria-label={`${c.enabled ? "停用" : "启用"} ${c.name}`}
                      />
                    </td>
                    <td>
                      <button type="button" onClick={() => onPickColumn(c.id)} className="text-left">
                        <span className="font-mono text-[12.5px] text-slate-900 hover:text-brand-700">{c.name}</span>
                        {c.isPk && <span className="badge-blue ml-1.5">PK</span>}
                        <span className="block max-w-[180px] truncate text-[11px] text-slate-500">{c.displayName || c.comment || "—"}</span>
                      </button>
                    </td>
                    <td className="font-mono text-[11.5px] text-slate-500">{c.dataType}</td>
                    <td className="text-[12px] text-slate-600">{SEMANTIC_LABEL[c.semanticType] ?? c.semanticType}</td>
                    <td className="text-[12px] text-slate-600">{ROLE_LABEL[c.role] ?? c.role}</td>
                    <td>{c.classification !== "none" ? <span className="badge-amber">{CLASS_LABEL[c.classification]}</span> : <span className="text-slate-300">—</span>}</td>
                    <td>
                      <div className="flex flex-wrap items-center gap-1">
                        {c.tags.map((k) => (
                          <span key={k} className="badge-green">
                            {tagByKey.get(k)?.name ?? k}
                          </span>
                        ))}
                        {c.aliases.length > 0 && <span className="badge-blue">别名 {c.aliases.length}</span>}
                        {c.keywords.length > 0 && <span className="badge-violet">关键词 {c.keywords.length}</span>}
                        {!hasAssets(c) && <span className="text-slate-300">—</span>}
                      </div>
                    </td>
                    <td className="num text-right text-slate-600">{typeof stats.nullRatio === "number" ? `${(stats.nullRatio * 100).toFixed(1)}%` : "—"}</td>
                    <td className="num text-right text-slate-600">{typeof stats.distinct === "number" ? formatNumber(stats.distinct) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/*
        表级别名 / 关键词：与字段的 aliases / keywords 完全同构，只是作用在表上。
        这里取代了原来的「同义词」卡片——同一件事（表有多个叫法）不该有两套存储。
        多个值用逗号分隔，失焦时保存。
      */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">别名与关键词</h2>
            <p className="mt-0.5 text-[11.5px] text-slate-500">
              别名是这张表的其他叫法（保义，多个用逗号分隔）；关键词只提升检索命中，不保义
            </p>
          </div>
        </div>
        <div className="grid gap-3 px-4 py-3 sm:grid-cols-2">
          <Field label="别名" hint="用户对这张表的另一种说法，如「订单表、订单主表」">
            <input
              className="input"
              defaultValue={table.aliases.join("，")}
              disabled={!canWrite}
              placeholder="订单表，订单主表"
              onBlur={(e) => {
                const next = splitWords(e.target.value);
                if (next.join("|") !== table.aliases.join("|")) onPatchTable({ aliases: next });
              }}
            />
          </Field>
          <Field label="关键词" hint="检索线索，不参与口径说明，如「流水、交易」">
            <input
              className="input"
              defaultValue={table.keywords.join("，")}
              disabled={!canWrite}
              placeholder="流水，交易"
              onBlur={(e) => {
                const next = splitWords(e.target.value);
                if (next.join("|") !== table.keywords.join("|")) onPatchTable({ keywords: next });
              }}
            />
          </Field>
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
            <Ruler className="h-4 w-4 text-slate-400" />
            关联业务口径
          </h2>
          <div className="flex items-center gap-2">
            <span className="text-[11.5px] text-slate-500">{table.businessDefinitions.length}</span>
            <Link href="/metrics" className="text-[11.5px] font-medium text-brand-800 hover:underline">
              去业务口径 →
            </Link>
          </div>
        </div>
        {table.businessDefinitions.length === 0 ? (
          <p className="px-4 py-4 text-[12px] text-slate-400">
            暂无口径引用这张表的字段。口径是独立的业务说明，需要先到「业务口径」新建并绑定本表字段。
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {table.businessDefinitions.map((b) => (
              <li key={b.id} className="px-4 py-2">
                <div className="flex items-center justify-between gap-2">
                  <Link href="/metrics" className="min-w-0 truncate text-[12.5px] font-medium text-slate-800 hover:text-brand-800 hover:underline">
                    {b.name}
                  </Link>
                  {b.status === "certified" ? (
                    <span className="badge-amber shrink-0">已认证</span>
                  ) : b.status === "deprecated" ? (
                    <span className="badge-red shrink-0">已废弃</span>
                  ) : (
                    <span className="badge-slate shrink-0">草稿</span>
                  )}
                </div>
                {b.variableAliases.length > 0 && (
                  <p className="mt-0.5 flex flex-wrap items-center gap-1 text-[11px] text-slate-400">
                    本表变量
                    {b.variableAliases.map((a) => (
                      <code key={a} className="rounded bg-slate-100 px-1 font-mono text-[10.5px] text-brand-700" title="口径定义里引用这个列时用的变量名">
                        {a}
                      </code>
                    ))}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {sensitiveCols.length > 0 && (
        <section className="card border-amber-200 bg-amber-50/40">
          <div className="flex items-start gap-2 px-4 py-3">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <div className="text-[12px] leading-relaxed text-amber-900">
              <p className="font-medium">检测到 {sensitiveCols.length} 个敏感字段</p>
              <p className="mt-0.5 text-amber-800">
                {sensitiveCols.map((c) => `${c.name}(${CLASS_LABEL[c.classification]})`).join("、")}。建议在「用户与角色 → 数据范围」中配置遮蔽或禁止访问。
              </p>
              <Link href="/admin/users" className="mt-1 inline-block font-medium text-amber-900 underline">
                去配置数据范围 →
              </Link>
            </div>
          </div>
        </section>
      )}

      {canWrite && (
        <button type="button" className="btn-secondary w-full" onClick={onInferAll} disabled={saving}>
          <Wand2 className="h-4 w-4" />
          自动推断语义类型 / 敏感级别
        </button>
      )}

      <SampleData tableId={table.id} />
    </>
  );
}

