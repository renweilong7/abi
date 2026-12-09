"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Database, Loader2, Search, Table2, Trash2, TriangleAlert } from "lucide-react";
import { Select } from "@/components/ui/select";
import { api } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import {
  columnOfPickerPath,
  isValidAlias,
  suggestAlias,
  type DefinitionInputView,
} from "./business-definition-ui";

/**
 * 业务口径的**输入绑定编辑器**：每一行是「变量名 → 数据源 / 表 / 字段」。
 *
 * 三件事是这个组件的全部职责，改动前先看清楚：
 *
 *   ① **跨数据源**。选项来自 `/api/business-definitions?mode=fieldPicker`
 *      （数据源 → 表 → 字段，后端已按原生字段聚合）。口径可以引用多个库的列，
 *      所以选择器不能像旧派生字段那样限定在「某张表」里。
 *   ② **全路径展示**。同名表、同名列跨库极常见，只显示列名会让人选错来源，
 *      所以每一行、每个选项都带「数据源 / 表.字段」。
 *   ③ **稳定绑定**。写回去的是 `fieldId`，不是表名 / 列名——字段改名后绑定不漂移
 *      （§2.3）。失效的旧绑定（字段已删）原样保留在行里并标红，等人重新选字段，
 *      绝不按同名列自动改绑。
 */

type PickerField = { fieldId: string; name: string; displayName: string; dataType: string };
type PickerTable = {
  objectId: string;
  tableName: string;
  tableDisplayName: string;
  schemaName: string;
  fields: PickerField[];
};
type PickerDatasource = { datasourceId: string; datasourceName: string; tables: PickerTable[] };
type PickerResponse = { items: PickerDatasource[] };

/** 编辑中的一行绑定；`fieldId` 可能指向一个已经不存在的字段（失效绑定） */
export type DraftInput = {
  /** 前端行 id（删除 / 重排用；不是业务 id） */
  rowId: string;
  alias: string;
  fieldId: string;
  /** 当前解析出来的全路径（从已有口径反填时来自服务端解析结果） */
  shownPath: string;
  shownFieldLabel: string;
  /**
   * 这一行当初就是失效的（服务端 resolved=false）。
   * 一旦用户重新选了字段就清空，错误提示随之消失。
   */
  broken?: string;
};

let rowSeq = 0;
export function newDraftRow(init?: Partial<Omit<DraftInput, "rowId">>): DraftInput {
  rowSeq += 1;
  return { rowId: `r${rowSeq}`, alias: "", fieldId: "", shownPath: "", shownFieldLabel: "", ...init };
}

/** 已有口径的输入 → 编辑器行（保持原始顺序：变量顺序就是读定义的顺序） */
export function rowsFromOriginal(inputs: DefinitionInputView[]): DraftInput[] {
  return inputs.map((i) =>
    newDraftRow({
      alias: i.alias,
      fieldId: i.fieldId,
      shownPath: i.path,
      shownFieldLabel: i.label,
      broken: i.resolved ? undefined : (i.brokenReason ?? "绑定的字段不可用"),
    }),
  );
}

/* ================================================================== 选择器数据 */

let pickerCache: Promise<PickerDatasource[]> | null = null;
let pickerLoaded: PickerDatasource[] | null = null;

/** 全库原生字段可能上万条，弹窗里每次开关都重拉一遍太浪费：模块级缓存一份 */
function loadPicker(): Promise<PickerDatasource[]> {
  if (pickerLoaded) return Promise.resolve(pickerLoaded);
  if (!pickerCache) {
    pickerCache = api<PickerResponse>("/api/business-definitions?mode=fieldPicker")
      .then((r) => {
        pickerLoaded = r.items ?? [];
        return pickerLoaded;
      })
      .catch((e) => {
        pickerCache = null;
        throw e;
      });
  }
  return pickerCache;
}

function findField(tree: PickerDatasource[], fieldId: string): { ds: PickerDatasource; table: PickerTable; field: PickerField } | null {
  for (const ds of tree) {
    for (const table of ds.tables) {
      const field = table.fields.find((f) => f.fieldId === fieldId);
      if (field) return { ds, table, field };
    }
  }
  return null;
}

function fieldPathOf(tree: PickerDatasource[], fieldId: string): { path: string; label: string } | null {
  const hit = findField(tree, fieldId);
  if (!hit) return null;
  return {
    path: `${hit.ds.datasourceName} / ${hit.table.tableName}.${hit.field.name}`,
    label: hit.field.displayName || hit.field.name,
  };
}

/* ================================================================== 编辑器 */

export function InputBindingsEditor({
  rows,
  onChange,
  onAdd,
  disabled,
  /** 选择失败（字段已被别的行占用）等轻提示，由调用方接到 toast */
  onNotice,
}: {
  rows: DraftInput[];
  onChange: (rows: DraftInput[]) => void;
  onAdd: () => void;
  disabled?: boolean;
  onNotice?: (msg: string) => void;
}) {
  /** 首帧就能拿到缓存（同一会话里第二次开弹窗是同步的），之后由 effect 回填 */
  const [tree, setTree] = useState<PickerDatasource[]>(() => pickerLoaded ?? []);
  const [loading, setLoading] = useState(() => !pickerLoaded);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** 当前正在为哪一行选字段（打开三级选择面板） */
  const [pickingFor, setPickingFor] = useState<string | null>(null);

  useEffect(() => {
    /** 缓存已经在 useState 的初始函数里用上了；这里只处理「需要拉取」的情况 */
    if (pickerLoaded) return;
    let cancelled = false;
    loadPicker()
      .then((items) => {
        if (!cancelled) setTree(items);
      })
      .catch((e: Error) => {
        if (!cancelled) setLoadError(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** 行内改字段来源。选中后立刻把全路径写进行里，避免保存前「看起来没有来源」 */
  function setRowField(rowId: string, fieldId: string) {
    const hit = fieldPathOf(tree, fieldId);
    onChange(
      rows.map((r) =>
        r.rowId === rowId
          ? {
              ...r,
              fieldId,
              shownPath: hit?.path ?? "",
              shownFieldLabel: hit?.label ?? "",
              broken: undefined,
              // 变量名还是空的时候顺手用列名填上（用户可改）
              alias: r.alias || suggestAlias(columnOfPickerPath(hit?.path ?? "")),
            }
          : r,
      ),
    );
    setPickingFor(null);
  }

  return (
    <section className="rounded-xl border border-slate-200">
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-3.5 py-2.5">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
            <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
            输入绑定
          </h3>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">
            变量 → 数据源 / 表 / 字段。可以跨数据源选列；绑定以字段 ID 为准，字段改名不会断。
          </p>
        </div>
        <button type="button" className="btn-secondary btn-sm shrink-0" onClick={onAdd} disabled={disabled}>
          添加输入
        </button>
      </div>

      {rows.length === 0 ? (
        <div className="px-3.5 py-4 text-[12px] text-slate-400">
          还没有绑定输入。没有输入字段的口径无法确定数据来源，不会被当作可执行依据。
        </div>
      ) : (
        <ul className="divide-y divide-slate-100">
          {rows.map((row, idx) => {
            const aliasBad = Boolean(row.alias) && !isValidAlias(row.alias);
            const dup = Boolean(row.alias) && rows.some((r, j) => j !== idx && r.alias.toLowerCase() === row.alias.toLowerCase());
            const picking = pickingFor === row.rowId;
            return (
              <li key={row.rowId} className={cn("px-3.5 py-2.5", (row.broken || aliasBad || dup) && "bg-red-50/40")}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="num w-4 shrink-0 text-[11px] text-slate-400">{idx + 1}</span>
                  <input
                    className={cn("input h-8 w-[170px] shrink-0 font-mono text-[12.5px]", (aliasBad || dup) && "border-red-300")}
                    value={row.alias}
                    disabled={disabled}
                    placeholder="变量名，如 gmv_amount"
                    aria-label={`第 ${idx + 1} 个输入的变量名`}
                    onChange={(e) => onChange(rows.map((r) => (r.rowId === row.rowId ? { ...r, alias: e.target.value } : r)))}
                  />
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-300" aria-hidden />

                  <div className="min-w-0 flex-1">
                    {row.fieldId && !row.broken ? (
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono text-[12px] text-slate-700" title={row.shownPath}>
                          {row.shownPath || row.fieldId}
                        </span>
                        {row.shownFieldLabel && row.shownFieldLabel !== row.shownPath.split(".").pop() && (
                          <span className="shrink-0 text-[11px] text-slate-400">{row.shownFieldLabel}</span>
                        )}
                      </div>
                    ) : row.broken ? (
                      <div className="flex min-w-0 items-start gap-1.5 text-[12px] text-red-700">
                        <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="min-w-0">
                          <span className="font-medium">已失效：{row.broken}</span>
                          <span className="ml-1 text-red-600/80">请重新选择字段</span>
                          {row.shownPath && <span className="ml-1 break-all font-mono text-[11px] text-red-500/80">（原绑定 {row.shownPath}）</span>}
                        </span>
                      </div>
                    ) : (
                      <span className="text-[12px] text-slate-400">还没有选择来源字段</span>
                    )}
                  </div>

                  <button
                    type="button"
                    className={cn("btn-secondary btn-sm shrink-0", row.broken && !disabled && "border-red-300 text-red-700 hover:bg-red-50")}
                    onClick={() => setPickingFor(picking ? null : row.rowId)}
                    disabled={disabled || loading}
                  >
                    {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                    {row.fieldId || row.broken ? "重新选择" : "选择字段"}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm shrink-0 px-1.5 text-red-600 hover:bg-red-50"
                    onClick={() => {
                      onChange(rows.filter((r) => r.rowId !== row.rowId));
                      if (picking) setPickingFor(null);
                    }}
                    disabled={disabled}
                    aria-label={`删除第 ${idx + 1} 个输入`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                {aliasBad && (
                  <p className="ml-6 mt-1 text-[11.5px] text-red-600">
                    变量名不合法：需以字母 / 中文 / 下划线开头，只含字母、数字、下划线，最长 32 位。
                  </p>
                )}
                {dup && <p className="ml-6 mt-1 text-[11.5px] text-red-600">变量名重复：同一口径内每个变量只能出现一次。</p>}

                {picking && !disabled && (
                  <FieldPicker
                    tree={tree}
                    loading={loading}
                    loadError={loadError}
                    rows={rows}
                    selfRowId={row.rowId}
                    initialFieldId={row.fieldId}
                    onPick={(fieldId) => setRowField(row.rowId, fieldId)}
                    onCancel={() => setPickingFor(null)}
                    onNotice={onNotice}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}

      {rows.length > 0 && (
        <p className="border-t border-slate-100 px-3.5 py-2 text-[11.5px] text-slate-400">
          变量名规则：字母 / 中文 / 下划线开头，最长 32 位。字段改名不受影响；字段被删除时这里会标红，需重新选择。
        </p>
      )}
    </section>
  );
}

/* ================================================================== 三级选择 */

/**
 * 数据源 → 表 → 字段。
 *
 * 面板内自带搜索框：本库上万字段，逐级点太慢，直接输「amount」「订单金额」更快。
 * 搜索是**跨层**的：结果里仍然显示全路径，所以不会出现「选了同名 amount 结果选错库」。
 */
function FieldPicker({
  tree,
  loading,
  loadError,
  rows,
  selfRowId,
  initialFieldId,
  onPick,
  onCancel,
  onNotice,
}: {
  tree: PickerDatasource[];
  loading: boolean;
  loadError: string | null;
  rows: DraftInput[];
  selfRowId: string;
  initialFieldId: string;
  onPick: (fieldId: string) => void;
  onCancel: () => void;
  onNotice?: (msg: string) => void;
}) {
  const initial = initialFieldId ? findField(tree, initialFieldId) : null;
  const [dsId, setDsId] = useState<string>(initial?.ds.datasourceId ?? "");
  const [tableId, setTableId] = useState<string>(initial?.table.objectId ?? "");
  const [q, setQ] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  /** 已被其它行占用的字段：同一个字段只能对应一个变量，选中前就先把它们标出来 */
  const takenBy = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of rows) {
      if (r.rowId !== selfRowId && r.fieldId) m.set(r.fieldId, r.alias || "另一行");
    }
    return m;
  }, [rows, selfRowId]);

  const ds = tree.find((d) => d.datasourceId === dsId);
  const table = ds?.tables.find((t) => t.objectId === tableId);

  const kw = q.trim().toLowerCase();
  const results = useMemo(() => {
    if (!kw) return [];
    const out: { ds: PickerDatasource; table: PickerTable; field: PickerField }[] = [];
    for (const d of tree) {
      for (const t of d.tables) {
        for (const f of t.fields) {
          const hay = `${f.name} ${f.displayName} ${t.tableName} ${t.tableDisplayName} ${d.datasourceName}`.toLowerCase();
          if (!hay.includes(kw)) continue;
          out.push({ ds: d, table: t, field: f });
          if (out.length >= 80) return out;
        }
      }
    }
    return out;
  }, [tree, kw]);

  function pick(fieldId: string) {
    const taken = takenBy.get(fieldId);
    if (taken) {
      onNotice?.(`该字段已被「${taken}」那一行占用：同一字段只能绑定一个变量`);
      return;
    }
    onPick(fieldId);
  }

  if (loadError) {
    return (
      <div className="mt-2.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
        字段列表加载失败：{loadError}。可以取消后重试，或稍后刷新页面。
      </div>
    );
  }

  return (
    <div className="mt-2.5 rounded-lg border border-brand-200 bg-brand-50/30 p-2.5">
      <div className="relative mb-2">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
        <input
          ref={searchRef}
          className="input input-icon h-8 text-[12.5px]"
          style={{ paddingLeft: "2.25rem" }}
          placeholder={loading ? "正在加载全库字段…" : "直接搜索字段名 / 中文名 / 表名（跨数据源）"}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          aria-label="搜索字段"
        />
      </div>

      {kw ? (
        <ul className="max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-white py-1">
          {results.length === 0 && <li className="px-3 py-2 text-[12px] text-slate-400">没有匹配的字段</li>}
          {results.map((r) => {
            const taken = takenBy.get(r.field.fieldId);
            return (
              <li key={`${r.table.objectId}:${r.field.fieldId}`}>
                <button
                  type="button"
                  onClick={() => pick(r.field.fieldId)}
                  className="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left hover:bg-slate-50"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[12.5px] text-slate-800">
                      {r.field.displayName || r.field.name}
                      <span className="ml-1.5 font-mono text-[11.5px] text-slate-400">{r.field.name}</span>
                    </span>
                    <span className="block truncate font-mono text-[11px] text-slate-400">
                      {r.ds.datasourceName} / {r.table.tableName}.{r.field.name}
                      {r.field.dataType ? ` · ${r.field.dataType}` : ""}
                    </span>
                  </span>
                  {taken && <span className="badge-slate shrink-0">已绑定为 {taken}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Select
            value={dsId}
            onChange={(v) => {
              setDsId(v);
              setTableId("");
            }}
            searchable
            ariaLabel="选择数据源"
            placeholder={loading ? "加载中…" : "① 数据源"}
            options={tree.map((d) => ({ value: d.datasourceId, label: d.datasourceName, hint: `${d.tables.length} 张表` }))}
          />
          <Select
            value={tableId}
            onChange={setTableId}
            searchable
            disabled={!ds}
            ariaLabel="选择表"
            placeholder={!ds ? "② 先选数据源" : "② 选择表"}
            options={(ds?.tables ?? []).map((t) => ({
              value: t.objectId,
              label: t.tableDisplayName || t.tableName,
              hint: [ds?.datasourceName, t.schemaName, t.tableName].filter(Boolean).join(" / "),
            }))}
          />
          <Select
            value=""
            onChange={(v) => pick(v)}
            searchable
            disabled={!table}
            ariaLabel="选择字段"
            placeholder={!table ? "③ 先选表" : "③ 选择字段"}
            options={(table?.fields ?? []).map((f) => {
              const taken = takenBy.get(f.fieldId);
              return {
                value: f.fieldId,
                label: `${f.displayName || f.name}${taken ? `（已绑定为 ${taken}）` : ""}`,
                hint: `${f.name} · ${f.dataType}`,
              };
            })}
          />
        </div>
      )}

      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="flex min-w-0 items-center gap-1 text-[11px] text-slate-500">
          {ds ? <Database className="h-3 w-3 shrink-0" /> : <Table2 className="h-3 w-3 shrink-0" />}
          <span className="truncate">
            {ds ? ds.datasourceName : "尚未选择数据源"}
            {table ? ` / ${table.tableName}` : ""}
            {table ? `（${table.fields.length} 个字段）` : ""}
          </span>
        </p>
        <button type="button" className="btn-ghost btn-sm shrink-0" onClick={onCancel}>
          收起
        </button>
      </div>
    </div>
  );
}

/* ================================================================== 只读摘要 */

/** 列表 / 表详情页用的只读摘要（每行「变量 → 全路径」，失效的标红） */
export function InputSummary({
  inputs,
  emptyText = "未绑定输入",
  max = 4,
}: {
  inputs: DefinitionInputView[];
  emptyText?: string;
  max?: number;
}) {
  if (inputs.length === 0) return <span className="text-[12px] text-slate-400">{emptyText}</span>;
  const shown = inputs.slice(0, max);
  return (
    <ul className="space-y-0.5">
      {shown.map((i) => (
        <li key={i.alias} className="flex min-w-0 items-baseline gap-1 text-[11.5px] leading-5">
          <code className="shrink-0 rounded bg-slate-100 px-1 font-mono text-[11px] text-brand-700">{i.alias}</code>
          <span className="shrink-0 text-slate-300">→</span>
          {i.resolved ? (
            <span className="truncate font-mono text-slate-700" title={i.path}>
              {i.path}
            </span>
          ) : (
            <span className="truncate text-red-600" title={i.brokenReason}>
              已失效：{i.brokenReason ?? "字段不可用"}
            </span>
          )}
        </li>
      ))}
      {inputs.length > shown.length && <li className="text-[11px] text-slate-400">还有 {inputs.length - shown.length} 个输入…</li>}
    </ul>
  );
}
