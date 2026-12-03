"use client";

import { useMemo, useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Search,
  Table2,
  ChevronDown,
  ChevronRight,
  Folder,
  Loader2,
  BadgeCheck,
  Layers,
  Pencil,
  Sparkles,
} from "lucide-react";
import { PageHeader, ProgressBar } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { QualityRuleModal, type QualityRule } from "@/components/govern/quality-rule-modal";
import { SynonymModal } from "@/components/govern/synonym-modal";
import { CLASS_LABEL, KIND_LABEL, ROLE_LABEL, SENS, SEMANTIC_LABEL } from "./labels";
import type { Column, DefaultFilterTree, TagOption, TableNode } from "./types";
import { Crumb } from "./_components/crumb";
import { ColumnForm } from "./_components/column-form";
import { TablePanels } from "./_components/table-panels";
import { EditTableModal } from "./_components/edit-table-modal";
import {
  collapseState,
  computeProgress,
  filterTables,
  groupBySchema,
  hasAssets,
} from "./fields-config-logic";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatBytes, formatNumber } from "@/lib/utils";

/* ------------------------------------------------------------------ 主组件 */

export function FieldsConfig({
  datasource,
  tables,
  tagOptions,
  focus,
  tableScopes,
  scopeUnrestricted,
  canWrite,
  canAsk,
  canSyncFk,
}: {
  datasource: { id: string; name: string; type: string; schema: string };
  tables: TableNode[];
  tagOptions: TagOption[];
  /** 从 URL 带入的定位：?table=xxx&column=yyy（其它页面跳转过来时用） */
  focus?: { tableId?: string; columnId?: string };
  tableScopes: string[];
  scopeUnrestricted: boolean;
  canWrite: boolean;
  canAsk: boolean;
  canSyncFk: boolean;
}) {
  const router = useRouter();
  const toast = useToast();

  const [q, setQ] = useState("");
  /**
   * 默认选中：优先"最值得配置"的表 —— 已纳入问数、已认证、有业务域、字段多的排前面。
   * 直接取 tables[0] 会落在按字母序第一张表（往往是 holidays 这类辅助表），体验很差。
   */
  const [sel, setSel] = useState<{ tableId: string; columnId?: string } | null>(() => {
    // 从 URL 定位（其它页面跳转过来）
    const ft = focus?.tableId ? tables.find((t) => t.id === focus.tableId) : undefined;
    if (ft) {
      const fc = focus?.columnId ? ft.columns.find((c) => c.id === focus.columnId) : undefined;
      return { tableId: ft.id, columnId: fc?.id };
    }
    const score = (t: TableNode) =>
      (t.inSemanticLayer ? 8 : 0) +
      (t.certified ? 4 : 0) +
      (t.domains.length ? 4 : 0) +
      (t.displayName || t.description ? 2 : 0) +
      Math.min(t.columns.length / 20, 1);
    const first = [...tables].sort((a, b) => score(b) - score(a))[0];
    if (!first) return null;
    const col = first.columns.find((c) => c.enabled) ?? first.columns[0];
    return { tableId: first.id, columnId: col?.id };
  });
  /**
   * 左树层级：库(Schema) → 表 → 字段。
   *   collapsedLibs：默认**全部折叠**（库级）；一键展开后清空
   *   collapsedTables：表级默认展开（表少且要看字段）
   */
  const [collapsedLibs, setCollapsedLibs] = useState<Set<string>>(
    () => new Set(tables.map((t) => t.schema)),
  );
  const [collapsedTables, setCollapsedTables] = useState<Set<string>>(new Set());
  const [onlyConfigured, setOnlyConfigured] = useState<"all" | "configured" | "empty">("all");
  const [saving, setSaving] = useState(false);
  const [tableModal, setTableModal] = useState(false);
  const [synonymModal, setSynonymModal] = useState(false);
  const [ruleModal, setRuleModal] = useState<{ rule: QualityRule | null; columnName?: string } | null>(null);
  const [runningRule, setRunningRule] = useState<string | null>(null);

  // 左侧本地的表/字段副本（保存后即时回显，无需整页刷新）
  const [local, setLocal] = useState<TableNode[]>(tables);
  useEffect(() => setLocal(tables), [tables]);

  const tagByKey = useMemo(() => new Map(tagOptions.map((t) => [t.key, t])), [tagOptions]);

  /* ---- 进度统计：三个属性各自的完成度（对应「不回填、靠人工标」的推进情况） */
  const progress = useMemo(() => computeProgress(local), [local]);

  /** 库折叠三态：全部折叠 / 全部展开 / 部分展开 */
  const libKeys = useMemo(() => tables.map((t) => t.schema), [tables]);
  const { allCollapsed, allExpanded } = collapseState(libKeys, collapsedLibs);

  /* ---- 过滤后的树
   *
   * 命中语义（表名命中 ≠ 只显示表名）：
   *   · 表名/表描述命中 → 表及其**全部字段**都展示（用于"定位到这张表、接着配字段"）
   *   · 仅字段命中       → 只展示命中的字段
   *   · 「已配置/未配置」筛选对两种命中都生效（不展示的字段已不存在，不用再列）
   */
  const filtered = useMemo(
    () => filterTables(local, q, onlyConfigured, tagOptions),
    [local, q, onlyConfigured, tagOptions],
  );

  /** 过滤后的树按库分组：库 → 表[] ，库名与表名排序稳定 */
  const grouped = useMemo(() => groupBySchema(filtered), [filtered]);

  const selTable = local.find((t) => t.id === sel?.tableId) ?? null;
  const selColumn = selTable?.columns.find((c) => c.id === sel?.columnId) ?? null;

  /* ---- 左右联动：右侧选中哪张表，左侧就展开并滚动定位到它（含字段行） */
  const treeRef = useRef<HTMLDivElement>(null);
  const activeRowRef = useRef<HTMLElement | null>(null);
  // 用 ref 读取最新表结构：local 每次保存都会变，若作为依赖会导致重复滚动
  const localRef = useRef(local);
  useEffect(() => {
    localRef.current = local;
  }, [local]);
  useEffect(() => {
    if (!sel?.tableId) return;
    const t = localRef.current.find((x) => x.id === sel.tableId);
    if (!t) return;
    // ① 展开：所在库必须展开；选中字段时其表也要展开
    setCollapsedLibs((s) => {
      if (!s.has(t.schema)) return s;
      const n = new Set(s);
      n.delete(t.schema);
      return n;
    });
    if (sel.columnId) {
      setCollapsedTables((s) => {
        if (!s.has(t.id)) return s;
        const n = new Set(s);
        n.delete(t.id);
        return n;
      });
    }
    // ② 滚动：等 DOM 渲染完成后定位到选中行
    const timer = setTimeout(() => {
      const box = treeRef.current;
      const row = activeRowRef.current;
      if (!box || !row) return;
      const rowTop = row.offsetTop - box.offsetTop;
      const viewTop = box.scrollTop;
      const viewBottom = viewTop + box.clientHeight;
      // 只在元素不在可视区域时滚动，避免打断用户浏览
      if (rowTop < viewTop + 24 || rowTop + row.offsetHeight > viewBottom - 24) {
        box.scrollTo({ top: Math.max(0, rowTop - box.clientHeight / 2), behavior: "smooth" });
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [sel?.tableId, sel?.columnId]);

  /* ================================================================ 保存动作 */

  const patchLocalTable = useCallback((tableId: string, patch: Partial<TableNode>) => {
    setLocal((ls) => ls.map((t) => (t.id === tableId ? { ...t, ...patch } : t)));
  }, []);

  const patchLocalColumn = useCallback((tableId: string, columnId: string, patch: Partial<Column>) => {
    setLocal((ls) =>
      ls.map((t) => (t.id !== tableId ? t : { ...t, columns: t.columns.map((c) => (c.id === columnId ? { ...c, ...patch } : c)) })),
    );
  }, []);

  /** 字段召回资产（别名 / 关键词 / 标签） */
  async function saveColumnAssets(columnId: string, patch: { aliases?: string[]; keywords?: string[]; tags?: string[] }) {
    if (!selTable) return;
    const prev = local;
    setSaving(true);
    patchLocalColumn(selTable.id, columnId, patch);
    try {
      const r = await api<{ warnings?: string[] }>("/api/field-assets", {
        method: "POST",
        body: JSON.stringify({ action: "update_column", objectId: selTable.id, columnId, ...patch }),
      });
      for (const w of r.warnings ?? []) toast.push({ kind: "info", title: "提示", description: w });
    } catch (e) {
      setLocal(prev);
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  /** 字段其它属性（中文名/注释/语义/角色/敏感/启用） */
  async function patchColumn(columnId: string, patch: Record<string, string | boolean>) {
    if (!selTable) return;
    const prev = local;
    setSaving(true);
    patchLocalColumn(selTable.id, columnId, patch as Partial<Column>);
    try {
      await api(`/api/catalog/${selTable.id}`, { method: "PATCH", body: JSON.stringify({ columnId, ...patch }) });
    } catch (e) {
      setLocal(prev);
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  /** 表级治理信息（时间维度 / 业务粒度走 catalog/[id]，其余走 catalog） */
  async function patchTable(patch: {
    displayName?: string;
    description?: string;
    owner?: string;
    sensitivity?: string;
    certified?: boolean;
    timeDimension?: string;
    /** 业务粒度键：选哪些列唯一定位一行 */
    grain?: string[];
    /** 业务粒度的补充说明 */
    grainNote?: string;
    defaultFilter?: DefaultFilterTree;
  }) {
    if (!selTable) return;
    const prev = local;
    setSaving(true);
    patchLocalTable(selTable.id, patch as Partial<TableNode>);
    try {
      // defaultFilter 由 DefaultFilterCard 单独保存，这里把它从 rest 里排除掉（避免整表覆盖）
      const { timeDimension, grain, grainNote, defaultFilter: _defaultFilter, ...rest } = patch;
      if (timeDimension !== undefined) {
        await api(`/api/catalog/${selTable.id}`, { method: "PATCH", body: JSON.stringify({ timeDimension }) });
      }
      if (grain !== undefined || grainNote !== undefined) {
        await api(`/api/catalog/${selTable.id}`, { method: "PATCH", body: JSON.stringify({ grain, grainNote }) });
      }
      if (Object.keys(rest).length) await api("/api/catalog", { method: "PATCH", body: JSON.stringify({ id: selTable.id, ...rest }) });
    } catch (e) {
      setLocal(prev);
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  /** 纳入 / 移出问数召回 */
  async function toggleSemantic(next: boolean) {
    if (!selTable) return;
    setSaving(true);
    try {
      await api("/api/semantic", { method: "POST", body: JSON.stringify({ action: "toggle", objectId: selTable.id, enabled: next }) });
      patchLocalTable(selTable.id, { inSemanticLayer: next });
      toast.push({ kind: "success", title: next ? "已纳入问数召回" : "已移出问数召回" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  /** 全选 / 全不选字段启用 */
  async function toggleAllColumns(enabled: boolean) {
    if (!selTable) return;
    const prev = local;
    setLocal((ls) => ls.map((t) => (t.id === selTable.id ? { ...t, columns: t.columns.map((c) => ({ ...c, enabled })) } : t)));
    try {
      await Promise.all(
        selTable.columns.map((c) =>
          api(`/api/catalog/${selTable.id}`, { method: "PATCH", body: JSON.stringify({ columnId: c.id, enabled }) }).catch(() => null),
        ),
      );
      toast.push({ kind: "success", title: enabled ? "已全部启用" : "已全部停用" });
    } catch (e) {
      setLocal(prev);
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    }
  }

  /** 执行单条质量规则（接口约定：POST { action: "run", id }） */
  async function runRule(ruleId: string) {
    setRunningRule(ruleId);
    try {
      await api(`/api/quality`, { method: "POST", body: JSON.stringify({ action: "run", id: ruleId }) });
      toast.push({ kind: "success", title: "规则已执行" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "执行失败", description: (e as Error).message });
    } finally {
      setRunningRule(null);
    }
  }

  /** 一键重新推断语义类型 / 敏感级别 */
  async function inferAll() {
    if (!selTable) return;
    setSaving(true);
    try {
      const r = await api<{ updated: number }>(`/api/catalog/${selTable.id}`, { method: "PUT", body: "{}" });
      toast.push({ kind: "success", title: "已重新推断字段语义与敏感级别", description: `更新 ${r.updated} 个字段` });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  /* ================================================================ 渲染 */

  return (
    <div className="flex h-[calc(100vh-4rem)] flex-col">
      <PageHeader
        title="元数据配置"
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>
              {datasource.name} · {datasource.schema || datasource.type} · {tables.length} 张表
            </span>
            <span className="text-slate-300">|</span>
            <span>表与字段的全部治理配置都在这里；别名与关键词用于检索，标签标注业务域（表级由字段标签单向推导）</span>
          </span>
        }
        actions={
          <>
            {canWrite && selTable && (
              <button type="button" className="btn-secondary" onClick={() => setTableModal(true)}>
                <Pencil className="h-4 w-4" />
                编辑表治理信息
              </button>
            )}
            {canAsk && selTable && (
              <Link href={`/ask?ds=${datasource.id}`} className="btn-primary">
                <Sparkles className="h-4 w-4" />
                用它问数
              </Link>
            )}
            <Link href={`/sources/${datasource.id}`} className="btn-secondary">
              <ArrowLeft className="h-4 w-4" />
              返回数据源
            </Link>
          </>
        }
      />

      <div className="flex min-h-0 flex-1 gap-4">
        {/* ============================ 左：库 → 表 → 字段 三层树 */}
        <aside className="flex w-[320px] shrink-0 flex-col rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-100 p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                className="input input-icon h-8 text-[12.5px]"
                placeholder="搜索库、表、字段、描述、别名或关键词"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                aria-label="搜索库、表或字段"
              />
            </div>
          </div>

          <div className="space-y-2 border-b border-slate-100 px-3 py-2.5">
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-700">
              <Layers className="h-3.5 w-3.5 text-slate-400" />
              配置进度
            </div>
            {[
              { label: "别名", done: progress.aliasDone },
              { label: "关键词", done: progress.kwDone },
              { label: "标签", done: progress.tagDone },
            ].map((x) => (
              <div key={x.label}>
                <div className="flex items-center justify-between text-[11px] text-slate-500">
                  <span>{x.label}</span>
                  <span className="num">
                    {x.done}/{progress.total}
                  </span>
                </div>
                <div className="mt-0.5">
                  <ProgressBar value={progress.total ? (x.done / progress.total) * 100 : 0} tone="brand" />
                </div>
              </div>
            ))}
            <div className="flex items-center gap-1 pt-0.5">
              {(
                [
                  ["all", "全部"],
                  ["configured", "已配置"],
                  ["empty", "未配置"],
                ] as const
              ).map(([v, l]) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setOnlyConfigured(v)}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[11px]",
                    onlyConfigured === v ? "bg-brand-50 font-medium text-brand-700" : "text-slate-500 hover:bg-slate-100",
                  )}
                >
                  {l}
                </button>
              ))}
              {/* 三态：全部折叠 → 展开全部；全部展开 → 折叠全部；部分展开 → 两者都给 */}
              {allCollapsed ? (
                <button
                  type="button"
                  onClick={() => setCollapsedLibs(new Set())}
                  className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100"
                >
                  展开全部
                </button>
              ) : allExpanded ? (
                <button
                  type="button"
                  onClick={() => setCollapsedLibs(new Set(grouped.map((g) => g.schema)))}
                  className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100"
                >
                  折叠全部
                </button>
              ) : (
                <span className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setCollapsedLibs(new Set())}
                    className="rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100"
                  >
                    展开全部
                  </button>
                  <button
                    type="button"
                    onClick={() => setCollapsedLibs(new Set(grouped.map((g) => g.schema)))}
                    className="rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100"
                  >
                    折叠全部
                  </button>
                </span>
              )}
            </div>
          </div>

          <div ref={treeRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {grouped.length === 0 ? (
              <p className="px-2 py-6 text-center text-[12px] text-slate-400">没有匹配的库、表或字段</p>
            ) : (
              grouped.map(({ schema, tables: libTables }) => {
                // 搜索时强制展开，便于直接看到命中项
                const libCollapsed = q.trim() ? false : collapsedLibs.has(schema);
                const configured = libTables.reduce((n, t) => n + t.columns.filter(hasAssets).length, 0);
                const total = libTables.reduce((n, t) => n + t.columns.length, 0);
                return (
                  <div key={schema} className="mb-1">
                    {/* 库节点 */}
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedLibs((s) => {
                          const n = new Set(s);
                          if (n.has(schema)) n.delete(schema);
                          else n.add(schema);
                          return n;
                        })
                      }
                      aria-expanded={!libCollapsed}
                      className="flex w-full items-center gap-1.5 rounded-md bg-slate-50/80 px-1.5 py-1 text-left hover:bg-slate-100"
                    >
                      <ChevronRight
                        className={cn("h-3 w-3 shrink-0 text-slate-400 transition-transform", !libCollapsed && "rotate-90")}
                      />
                      <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-medium text-slate-800">{schema}</span>
                      <span className="num shrink-0 text-[10px] text-slate-400">
                        {libTables.length} 表 · {configured}/{total}
                      </span>
                    </button>

                    {!libCollapsed &&
                      libTables.map((t) => {
                        // 搜索时强制展开（与库节点同一策略），命中的表下直接列出字段
                        const tableCollapsed = !q.trim() && collapsedTables.has(t.id);
                        const tableSel = sel?.tableId === t.id && !sel?.columnId;
                        return (
                          <div key={t.id} className="mb-0.5">
                            <div
                              ref={tableSel ? (activeRowRef as React.Ref<HTMLDivElement>) : undefined}
                              className={cn(
                                "group flex items-center gap-0.5 rounded-md py-1 pl-4 pr-1.5 hover:bg-slate-50",
                                sel?.tableId === t.id && "bg-brand-50/70",
                                tableSel && "ring-1 ring-inset ring-brand-300",
                              )}
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedTables((s) => {
                                    const n = new Set(s);
                                    if (n.has(t.id)) n.delete(t.id);
                                    else n.add(t.id);
                                    return n;
                                  })
                                }
                                className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-200"
                                aria-label={tableCollapsed ? "展开字段" : "收起字段"}
                              >
                                <ChevronDown className={cn("h-3 w-3 transition-transform", tableCollapsed && "-rotate-90")} />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setSel({ tableId: t.id });
                                  // 选中表时顺带展开其字段，避免"右边在看表、左边看不到字段"
                                  setCollapsedTables((s) => {
                                    if (!s.has(t.id)) return s;
                                    const n = new Set(s);
                                    n.delete(t.id);
                                    return n;
                                  });
                                }}
                                className="flex min-w-0 flex-1 items-center gap-1 text-left"
                              >
                                <Table2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                                <span className={cn("truncate font-mono text-[12px]", tableSel ? "font-semibold text-brand-800" : "text-slate-800")}>
                                  {t.name}
                                </span>
                                {t.certified && <BadgeCheck className="h-3 w-3 shrink-0 text-amber-600" />}
                                {t.inSemanticLayer && <span className="shrink-0 rounded bg-slate-100 px-1 text-[9.5px] text-slate-500">问数</span>}
                                {/* 搜索命中理由：告诉用户「为什么这张表被搜到」——别名/关键词命中也算 */}
                                {q.trim() && (t.matchTableReasons?.length ?? 0) > 0 && (
                                  <span
                                    className="shrink-0 rounded bg-amber-100 px-1 text-[9.5px] text-amber-800"
                                    title={t.matchTableReasons!.map((r) => `${KIND_LABEL[r.kind] ?? r.kind}：${r.term}`).join("\n")}
                                  >
                                    {KIND_LABEL[t.matchTableReasons![0].kind] ?? t.matchTableReasons![0].kind}
                                  </span>
                                )}
                              </button>
                            </div>
                            {!tableCollapsed && (
                              <>
                                <p className="ml-[38px] truncate pl-1 text-[10.5px] text-slate-400">
                                  {t.displayName || (t.domains.length ? t.domains.join("、") : "未配置业务描述")}
                                </p>
                                {t.columns.map((c) => {
                                  const on = sel?.tableId === t.id && sel?.columnId === c.id;
                                  return (
                                    <button
                                      key={c.id}
                                      type="button"
                                      onClick={() => setSel({ tableId: t.id, columnId: c.id })}
                                      ref={on ? (activeRowRef as React.Ref<HTMLButtonElement>) : undefined}
                                      className={cn(
                                        "ml-8 flex w-[calc(100%-2rem)] items-center gap-1.5 rounded px-1.5 py-0.5 text-left",
                                        on ? "bg-brand-50 font-medium text-brand-800 ring-1 ring-inset ring-brand-300" : "hover:bg-slate-50",
                                      )}
                                    >
                                      <span
                                        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", hasAssets(c) ? "bg-emerald-500" : "bg-slate-200")}
                                        title={hasAssets(c) ? "已配置召回资产" : "未配置"}
                                      />
                                      <span className={cn("truncate font-mono text-[11.5px]", !c.enabled && "text-slate-400 line-through")}>
                                        {c.name}
                                      </span>
                                      {(() => {
                                        const rs = t.matchColumnReasons?.get(c.id) ?? [];
                                        if (!q.trim() || rs.length === 0) return null;
                                        return (
                                          <span
                                            className="shrink-0 rounded bg-amber-100 px-1 text-[9px] text-amber-800"
                                            title={rs.map((r) => `${KIND_LABEL[r.kind] ?? r.kind}：${r.term}`).join("\n")}
                                          >
                                            {KIND_LABEL[rs[0].kind] ?? rs[0].kind}
                                          </span>
                                        );
                                      })()}
                                      <span className="ml-auto shrink-0 text-[10px] text-slate-400">{c.dataType.split("(")[0]}</span>
                                    </button>
                                  );
                                })}
                              </>
                            )}
                          </div>
                        );
                      })}
                  </div>
                );
              })
            )}
          </div>
        </aside>


        {/* ============================ 右：配置表单 */}
        <section className="min-w-0 flex-1 overflow-y-auto pr-1">
          {!selTable ? (
            <div className="card flex h-full items-center justify-center">
              <p className="text-[13px] text-slate-400">从左侧选择一张表或一个字段开始配置</p>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="card p-4">
                <Crumb datasource={datasource} table={selTable} column={selColumn ?? undefined} />
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    {selColumn ? (
                      <h2 className="truncate font-mono text-[18px] font-semibold text-slate-900">
                        {selTable.name}.{selColumn.name}
                      </h2>
                    ) : (
                      <h2 className="truncate font-mono text-[18px] font-semibold text-slate-900">{selTable.name}</h2>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {selColumn ? (
                        <>
                          <span className="badge-slate font-mono">{selColumn.dataType}</span>
                          <span className="badge-blue">{SEMANTIC_LABEL[selColumn.semanticType] ?? selColumn.semanticType}</span>
                          <span className="badge-violet">{ROLE_LABEL[selColumn.role] ?? selColumn.role}</span>
                          {selColumn.classification !== "none" && <span className="badge-amber">{CLASS_LABEL[selColumn.classification]}</span>}
                          {selColumn.isPk && <span className="badge-blue">PK</span>}
                          {!selColumn.enabled && <span className="badge-slate">已停用</span>}
                        </>
                      ) : (
                        <>
                          <span className="badge-slate">{selTable.kind === "view" ? "视图" : "表"}</span>
                          <span className="badge-slate font-mono">{selTable.schema}</span>
                          <span className={SENS[selTable.sensitivity]?.tone ?? "badge-slate"}>{SENS[selTable.sensitivity]?.label ?? selTable.sensitivity}</span>
                          {selTable.certified && <span className="badge-amber">已认证</span>}
                          <span className="badge-slate">{selTable.columns.length} 字段</span>
                          <span className="num text-[11.5px] text-slate-400">
                            {formatNumber(selTable.rowCount)} 行 · {formatBytes(selTable.sizeBytes)}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {saving && <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" />}
                    {selColumn && (
                      <Switch
                        checked={selColumn.enabled}
                        onChange={(v) => void patchColumn(selColumn.id, { enabled: v })}
                        disabled={!canWrite}
                        label={selColumn.enabled ? "已启用" : "已停用"}
                        size="sm"
                      />
                    )}
                  </div>
                </div>
              </div>

              {selColumn ? (
                <ColumnForm
                  key={selColumn.id}
                  table={selTable}
                  column={selColumn}
                  tagOptions={tagOptions}
                  tagByKey={tagByKey}
                  canWrite={canWrite}
                  onSaveAssets={(patch) => void saveColumnAssets(selColumn.id, patch)}
                  onPatchColumn={(patch) => void patchColumn(selColumn.id, patch)}
                />
              ) : (
                <TablePanels
                  key={selTable.id}
                  datasource={datasource}
                  table={selTable}
                  tagByKey={tagByKey}
                  tableScopes={tableScopes}
                  scopeUnrestricted={scopeUnrestricted}
                  canWrite={canWrite}
                  canSyncFk={canSyncFk}
                  saving={saving}
                  runningRule={runningRule}
                  onPatchTable={(patch) => void patchTable(patch)}
                  onTableSaved={(patch) => patchLocalTable(selTable.id, patch)}
                  onToggleSemantic={(next) => void toggleSemantic(next)}
                  onToggleAllColumns={(v) => void toggleAllColumns(v)}
                  onPatchColumn={(columnId, patch) => void patchColumn(columnId, patch)}
                  onInferAll={() => void inferAll()}
                  onOpenSynonym={() => setSynonymModal(true)}
                  onOpenRule={(rule, columnName) => setRuleModal({ rule, columnName })}
                  onRunRule={(id) => void runRule(id)}
                  onPickColumn={(columnId) => setSel({ tableId: selTable.id, columnId })}
                />
              )}
            </div>
          )}
        </section>
      </div>

      {selTable && (
        <>
          <EditTableModal
            open={tableModal}
            table={selTable}
            onClose={() => setTableModal(false)}
            onSaved={(patch) => {
              setTableModal(false);
              if (patch) patchLocalTable(selTable.id, patch);
              router.refresh();
            }}
          />
          <SynonymModal
            open={synonymModal}
            onClose={() => setSynonymModal(false)}
            onSaved={() => {
              setSynonymModal(false);
              router.refresh();
            }}
            datasourceId={datasource.id}
            tableId={selTable.id}
            tableName={selTable.name}
            columns={selTable.columns.map((c) => ({ name: c.name, displayName: c.displayName, comment: c.comment }))}
          />
          <QualityRuleModal
            open={Boolean(ruleModal)}
            table={{ id: selTable.id, datasourceId: datasource.id, schema: selTable.schema, name: selTable.name }}
            columns={selTable.columns.map((c) => ({ name: c.name, comment: c.comment, dataType: c.dataType }))}
            rule={ruleModal?.rule ?? null}
            presetColumn={ruleModal?.columnName}
            onClose={() => setRuleModal(null)}
            onSaved={() => {
              setRuleModal(null);
              router.refresh();
            }}
          />
        </>
      )}
    </div>
  );
}
