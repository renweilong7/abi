"use client";

/**
 * 表级默认筛选（Default Filter）配置卡片
 *
 * 语义：**这张表被下游使用时必须带上的行列范围**，例如「订单只算已支付」「软删除标记为 0 的行不参与」。
 *
 * 为什么是结构化条件而不是自由 SQL：
 *   条件会在最终执行前被系统强制注入（policy/scope.ts），自由 SQL 等于把任意片段塞进执行链路，
 *   可以夹带子查询或 `1=1 OR EXISTS(...)`，绕过数据授权。这里只允许「列 op 字面量」。
 *
 * 多条条件之间的连接方式（AND / OR / NOT）与括号由用户决定：
 *   例如「（华东 或 华南）且 已支付」需要括号与 OR，默认全是 AND 表达不了。
 *
 * 卡片还会显示「生效方式」：它改变的是下游看到的数据，而不是一句提示。
 */
import { useEffect, useMemo, useState } from "react";
import { Filter, Info, Loader2, Save, Trash2, Undo2 } from "lucide-react";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { conditionTreeSql, groupSize, parseConditionTree, type PredicateGroup } from "@/server/govern/predicate";
import { ConditionsEditor, draftsToGroup, rowInvalid, toDrafts } from "./conditions-editor";

type ColumnBrief = { name: string; displayName: string; comment: string; dataType: string; enabled: boolean };

/** 比较「是否有未保存改动」：比较序列化后的结构即可 */
function same(a: PredicateGroup, b: PredicateGroup): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 给条件树补齐 numeric 标记（服务端保存时也会做，这里保证旧数据打开即可正确预览：
 * 年份/编码类字段若被当成数字渲染，'2024' 会变 2024、'0123' 会丢前导零）。
 */
function withNumeric(group: PredicateGroup, typeOf: Map<string, boolean>): PredicateGroup {
  return {
    ...group,
    items: group.items.map((item) =>
      "items" in item
        ? withNumeric(item, typeOf)
        : { ...item, numeric: item.numeric ?? typeOf.get(item.column) ?? false },
    ),
  };
}

export function DefaultFilterCard({
  tableId,
  tableName,
  columns,
  initial,
  canWrite,
  onSaved,
}: {
  tableId: string;
  tableName: string;
  columns: ColumnBrief[];
  /** 服务端当前值（页面渲染时读自 objects.default_filter） */
  initial: PredicateGroup;
  canWrite: boolean;
  /** 保存成功后回调：只同步父组件里的本地副本，父组件不要再用 patchTable（那会再发一次请求） */
  onSaved: (next: PredicateGroup) => void;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState<PredicateGroup>(initial);
  const [saving, setSaving] = useState(false);
  // 切换到另一张表时重置草稿（依赖只放 tableId：保存后父组件回传的新值不应覆盖草稿）
  useEffect(() => {
    setDraft(initial);
  }, [tableId]); // eslint-disable-line react-hooks/exhaustive-deps

  const enabledCols = useMemo(() => columns.filter((c) => c.enabled), [columns]);
  /** 字段 → 是否数值/日期型（决定字面量是否加引号） */
  const numericMap = useMemo(
    () =>
      new Map(
        columns.map((c) => [
          c.name,
          /^(u?int|int|bigint|smallint|tinyint|mediumint|float|double|decimal|numeric|number|real|money)/i.test(
            (c.dataType ?? "").toLowerCase(),
          ),
        ]),
      ),
    [columns],
  );
  const rows = useMemo(() => toDrafts(withNumeric(draft, numericMap)), [draft, numericMap]);
  const dirty = !same(draft, initial);
  const preview = rows.length ? conditionTreeSql(withNumeric(draft, numericMap)) : "";
  const invalid = rows.some((r) => rowInvalid(r, new Set(enabledCols.map((c) => c.name))));
  const count = groupSize(draft);

  async function save(next: PredicateGroup) {
    setSaving(true);
    try {
      const payload = withNumeric(next, numericMap);
      const r = await api<{ defaultFilter?: unknown }>(`/api/catalog/${tableId}`, {
        method: "PATCH",
        body: JSON.stringify({ defaultFilter: payload }),
      });
      // 以**服务端回传**的结构为准：避免本地结构与存储结构不一致，出现「保存后看起来被清空」
      const saved = parseConditionTree(r.defaultFilter ?? payload);
      onSaved(saved);
      setDraft(saved);
      toast.push({
        kind: "success",
        title: groupSize(saved) ? "默认筛选已保存" : "已清除默认筛选",
        description: groupSize(saved) ? "下游使用该表时会强制带上这些条件" : "该表恢复为全量参与下游",
      });
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-slate-800">
            <Filter className="h-3.5 w-3.5 text-sky-600" />
            默认筛选
            {count > 0 && <span className="badge-blue">已生效 {count} 条</span>}
          </h3>
          <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">
            这张表<b className="text-slate-700">在业务上代表哪些行</b>。下游（问数、宽表、预览）使用该表时，
            系统会<b className="text-slate-700">强制带上</b>这些条件；连接方式与括号可自行配置。
          </p>
        </div>
        {canWrite && count > 0 && (
          <button
            type="button"
            className="btn-ghost btn-sm shrink-0 px-1.5 text-red-600 hover:bg-red-50"
            onClick={() => void save({ items: [] })}
            disabled={saving}
            title="清除全部默认筛选"
            aria-label="清除全部默认筛选"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <ConditionsEditor
        rows={rows}
        columns={enabledCols.map((c) => ({ name: c.name, displayName: c.displayName, comment: c.comment, dataType: c.dataType }))}
        canWrite={canWrite}
        onChange={(next) => setDraft(draftsToGroup(next))}
        emptyText="未设置：下游使用该表时读取全部行"
        addLabel="添加条件"
      />

      {rows.length > 0 && (
        <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2">
          <p className="text-[11px] font-medium text-slate-500">生成的条件（AND / OR / NOT 按你配置的连接方式，括号保留原意）</p>
          <code className={cn("mt-0.5 block break-all font-mono text-[12px]", invalid ? "text-amber-700" : "text-slate-800")}>
            {preview || "（条件不完整）"}
          </code>
        </div>
      )}

      <div className="mt-3 flex items-start gap-1.5 rounded-lg bg-sky-50/70 px-3 py-2 text-[11.5px] leading-relaxed text-sky-900 ring-1 ring-inset ring-sky-600/10">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          生效位置：
          <b>问数</b> 写进提示词并在执行前强制注入（含子查询）；
          <b>宽表</b> 下推到 <code className="font-mono">{tableName}</code> 的源表；
          <b>样例数据</b> 同样先过滤再展示。
          与「用户与角色 → 数据范围」不同：默认筛选对<b>所有访问者</b>一致生效，用于统一业务口径；数据范围用于限制某个账号能看哪些行。
        </span>
      </div>

      {canWrite && (dirty || count > 0) && (
        <div className="mt-3 flex items-center justify-end gap-2">
          {dirty && <span className="text-[11.5px] text-amber-700">有未保存的改动</span>}
          {dirty && (
            <button type="button" className="btn-ghost btn-sm" onClick={() => setDraft(initial)} disabled={saving}>
              <Undo2 className="h-3.5 w-3.5" />
              撤销
            </button>
          )}
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={() => void save(draft)}
            disabled={!dirty || saving || invalid}
            title={invalid ? "存在未填写完整或不存在的字段" : undefined}
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            保存默认筛选
          </button>
        </div>
      )}
    </section>
  );
}
