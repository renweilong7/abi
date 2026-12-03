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
  ShieldAlert,
  Info,
  Tag as TagIcon,
  Layers,
  Pencil,
  Clock,
  Ruler,
  Eye,
  Plus,
  Play,
  Wand2,
  Sparkles,
} from "lucide-react";
import { PageHeader, ProgressBar } from "@/components/ui/primitives";
import { Field } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { ChipInput, TagPicker } from "@/components/ui/chip-input";
import { Modal } from "@/components/ui/modal";
import { QualityRuleModal, type QualityRule, RULE_TYPES } from "@/components/govern/quality-rule-modal";
import { SynonymModal } from "@/components/govern/synonym-modal";
import { RelationsCard } from "@/components/govern/relations-card";
import { LookupCard } from "@/components/govern/lookup-card";
import { DefaultFilterCard } from "@/components/govern/default-filter-card";
import { GrainCard } from "@/components/govern/grain-card";
import type { PredicateGroup } from "@/server/govern/predicate";
import { searchMetadataTree, type MetadataMatchReason } from "@/server/search/lexicon";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatBytes, formatNumber } from "@/lib/utils";

/* ------------------------------------------------------------------ 类型 */

type TagOption = { id: string; key: string; name: string; domain: string; enabled: boolean };

/** 表级默认筛选：直接复用服务端的条件树类型，避免两处结构漂移 */
type DefaultFilterTree = PredicateGroup;

type Column = {
  id: string;
  name: string;
  dataType: string;
  semanticType: string;
  role: string;
  enabled: boolean;
  comment: string;
  displayName: string;
  classification: string;
  isPk: boolean;
  isNullable: boolean;
  stats: Record<string, unknown>;
  aliases: string[];
  keywords: string[];
  tags: string[];
};

type TableNode = {
  id: string;
  schema: string;
  name: string;
  kind: string;
  displayName: string;
  comment: string;
  description: string;
  owner: string;
  sensitivity: string;
  certified: boolean;
  rowCount: number | null;
  sizeBytes: number | null;
  lastSyncedAt: number;
  timeDimension: string;
  /** 业务粒度键：用哪几列的组合唯一定位一行，例如 ["order_no","sku_id"] */
  grain: string[];
  /** 业务粒度的补充说明（如「只保留每个客户每天的首次访问」） */
  grainNote: string;
  domains: string[];
  historicalDomain: string;
  inSemanticLayer: boolean;
  showColumnsCount: number;
  /** 表级默认筛选：下游使用该表时强制带上的条件（AND / OR / NOT + 括号） */
  defaultFilter: PredicateGroup;
  columns: Column[];
  /** 搜索命中理由（仅搜索时有值，供左树高亮） */
  matchTableReasons?: MetadataMatchReason[];
  matchColumnReasons?: Map<string, MetadataMatchReason[]>;
  metrics: { id: string; code: string; name: string; agg: string; metricColumn: string; status: string; unit: string }[];
  synonyms: { id: string; term: string; targetType: string; targetRef: string }[];
  quality: QualityRule[];
};

/** 召回命中维度 → 展示名（与 src/server/search/lexicon.ts 的 LexiconKind 对应） */
const KIND_LABEL: Record<string, string> = {
  name: "字段名",
  tableName: "表名",
  displayName: "中文名",
  alias: "别名",
  keyword: "关键词",
  tag: "标签",
  comment: "注释",
};

const SEMANTIC_LABEL: Record<string, string> = {
  measure: "度量",
  time: "时间",
  id: "标识",
  text: "文本",
  boolean: "布尔",
  unknown: "未识别",
};
const ROLE_LABEL: Record<string, string> = { metric: "指标", dimension: "维度", none: "未归类" };
const CLASS_LABEL: Record<string, string> = { none: "无", pii: "个人信息", sensitive: "敏感", financial: "财务" };
const SENS: Record<string, { label: string; tone: string }> = {
  public: { label: "公开", tone: "badge-blue" },
  internal: { label: "内部", tone: "badge-slate" },
  confidential: { label: "机密", tone: "badge-amber" },
  restricted: { label: "受限", tone: "badge-red" },
};

/** 某字段是否已配置召回资产（用于左树的 ●/○ 标记与进度统计） */
function hasAssets(c: Column) {
  return c.aliases.length > 0 || c.keywords.length > 0 || c.tags.length > 0;
}

/** 时间类字段（用于时间维度下拉的推荐排序） */
function isTimeLike(c: Column) {
  return /date|time|year|timestamp/i.test(c.dataType) || /(_date|_time|_at|_ts|^dt$|^date$|^day$)/i.test(c.name);
}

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
  const progress = useMemo(() => {
    let total = 0;
    let aliasDone = 0;
    let kwDone = 0;
    let tagDone = 0;
    for (const t of local) {
      for (const c of t.columns) {
        total++;
        if (c.aliases.length) aliasDone++;
        if (c.keywords.length) kwDone++;
        if (c.tags.length) tagDone++;
      }
    }
    return { total, aliasDone, kwDone, tagDone };
  }, [local]);

  /** 库折叠三态：全部折叠 / 全部展开 / 部分展开 */
  const libKeys = useMemo(() => tables.map((t) => t.schema), [tables]);
  const collapsedCount = libKeys.filter((k) => collapsedLibs.has(k)).length;
  const allCollapsed = libKeys.length > 0 && collapsedCount === libKeys.length;
  const allExpanded = collapsedCount === 0;

  /* ---- 过滤后的树
   *
   * 命中语义（表名命中 ≠ 只显示表名）：
   *   · 表名/表描述命中 → 表及其**全部字段**都展示（用于"定位到这张表、接着配字段"）
   *   · 仅字段命中       → 只展示命中的字段
   *   · 「已配置/未配置」筛选对两种命中都生效（不展示的字段已不存在，不用再列）
   */
  const filtered = useMemo(() => {
    const kw = q.trim();
    return local
      .map((t): TableNode | null => {
        /**
         * 用**与问数召回同一套词表匹配**（lexicon），而不是字面 `includes`：
         * 治理人员填的别名 / 关键词 / 标签正是召回真正生效的依据，
         * 用 `includes` 搜不到它们，就没法验证「我配的别名到底有没有用」。
         */
        const result = kw
          ? searchMetadataTree(kw, {
              table: { name: t.name, displayName: t.displayName, comment: t.comment, description: t.description },
              columns: t.columns.map((c) => ({
                id: c.id,
                name: c.name,
                displayName: c.displayName,
                comment: c.comment,
                aliases: c.aliases,
                keywords: c.keywords,
                tags: c.tags,
              })),
            }, { tagDomains: new Map(tagOptions.map((x) => [x.key, x.domain ?? ""])) })
          : null;

        // 空关键词 = 不过滤；表级命中 = 展示该表全部字段（便于接着配字段）
        const hitTable = !result || result.tableReasons.length > 0;
        const cols = t.columns.filter((c) => {
          const hitCol = hitTable || (result?.columnReasons.get(c.id)?.length ?? 0) > 0;
          if (onlyConfigured === "configured" && !hasAssets(c)) return false;
          if (onlyConfigured === "empty" && hasAssets(c)) return false;
          return hitCol;
        });
        if (result && !hitTable && cols.length === 0) return null;
        return {
          ...t,
          columns: cols,
          /** 命中理由：供左树高亮「为什么这张表/字段被搜到」（空关键词时不展示） */
          matchTableReasons: result?.tableReasons ?? [],
          matchColumnReasons: result?.columnReasons ?? new Map(),
        };
      })
      .filter((x): x is TableNode => x !== null);
  }, [local, q, onlyConfigured, tagOptions]);

  /** 过滤后的树按库分组：库 → 表[] ，保持库名与表名的排序稳定 */
  const grouped = useMemo(() => {
    const m = new Map<string, TableNode[]>();
    for (const t of filtered) {
      const arr = m.get(t.schema) ?? [];
      arr.push(t);
      m.set(t.schema, arr);
    }
    return Array.from(m.entries())
      .map(([schema, list]) => ({ schema, tables: list.sort((a, b) => a.name.localeCompare(b.name)) }))
      .sort((a, b) => a.schema.localeCompare(b.schema));
  }, [filtered]);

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
      const { timeDimension, grain, grainNote, defaultFilter, ...rest } = patch;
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

/* ------------------------------------------------------------------ 面包屑 */

function Crumb({ datasource, table, column }: { datasource: { id: string; name: string }; table: TableNode; column?: Column }) {
  return (
    <p className="mb-1 flex items-center gap-1 text-[12px] text-slate-400">
      <Link href={`/sources/${datasource.id}`} className="hover:text-brand-700">
        {datasource.name}
      </Link>
      <span>/</span>
      <span>
        {table.schema}.{table.name}
      </span>
      <span>/</span>
      <span>{column ? "字段" : "表"}</span>
    </p>
  );
}

/* ------------------------------------------------------------------ 字段配置表单 */

function ColumnForm({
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

/* ------------------------------------------------------------------ 表配置面板组 */

function TablePanels({
  datasource,
  table,
  tagByKey,
  tableScopes,
  scopeUnrestricted,
  canWrite,
  canSyncFk,
  saving,
  runningRule,
  onPatchTable,
  onTableSaved,
  onToggleSemantic,
  onToggleAllColumns,
  onPatchColumn,
  onInferAll,
  onOpenSynonym,
  onOpenRule,
  onRunRule,
  onPickColumn,
}: {
  datasource: { id: string; name: string };
  table: TableNode;
  tagByKey: Map<string, TagOption>;
  tableScopes: string[];
  scopeUnrestricted: boolean;
  canWrite: boolean;
  canSyncFk: boolean;
  saving: boolean;
  runningRule: string | null;
  onPatchTable: (patch: {
    displayName?: string;
    description?: string;
    owner?: string;
    sensitivity?: string;
    certified?: boolean;
    timeDimension?: string;
    defaultFilter?: DefaultFilterTree;
  }) => void;
  /** 只把新值同步进本地副本（卡片自己发保存请求时用，不再重复 PATCH） */
  onTableSaved: (patch: Partial<TableNode>) => void;
  onToggleSemantic: (next: boolean) => void;
  onToggleAllColumns: (enabled: boolean) => void;
  onPatchColumn: (columnId: string, patch: Record<string, string | boolean>) => void;
  onInferAll: () => void;
  onOpenSynonym: () => void;
  onOpenRule: (rule: QualityRule | null, columnName?: string) => void;
  onRunRule: (id: string) => void;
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
          <Field label="负责人">
            <input
              className="input"
              defaultValue={table.owner}
              disabled={!canWrite}
              onBlur={(e) => e.target.value !== table.owner && onPatchTable({ owner: e.target.value })}
              placeholder="负责人"
            />
          </Field>
          <Field label="敏感级别">
            <Select
              value={table.sensitivity}
              onChange={(v) => onPatchTable({ sensitivity: v })}
              disabled={!canWrite}
              options={Object.entries(SENS).map(([v, l]) => ({ value: v, label: l.label }))}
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
          业务域
          <span className="font-normal text-[11px] text-slate-400">由字段标签单向推导，只读</span>
        </h3>
        <div className="flex flex-wrap items-center gap-1">
          {table.domains.length ? (
            table.domains.map((d) => (
              <span key={d} className="badge-green">
                {d}
              </span>
            ))
          ) : (
            <span className="text-[12px] text-slate-400">未标注——给字段打标签后自动推导</span>
          )}
        </div>
        {table.historicalDomain && (
          <p className="mt-2 flex items-center gap-1.5 text-[11.5px] text-slate-400">
            历史值：{table.historicalDomain}
            <span className="badge-slate">只读·不参与召回</span>
          </p>
        )}
        <p className="mt-2 text-[11.5px] text-slate-400">
          已打标签的字段：{table.columns.filter((c) => c.tags.length).length} / {table.columns.length}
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
              取消勾选的字段不会出现在问数、指标、质量规则、授权等任何后续流程；点击字段名进入详细配置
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
                    {canWrite && (
                      <td className="text-right">
                        <button
                          type="button"
                          className="btn-ghost btn-sm px-1.5"
                          onClick={() => onOpenRule(null, c.name)}
                          title="为该字段新增质量规则"
                          aria-label={`为 ${c.name} 新增质量规则`}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">质量规则</h2>
            <p className="mt-0.5 text-[11.5px] text-slate-500">字段级规则（非空 / 唯一 / 枚举 / 正则 / 范围）与表级规则（行数 / 新鲜度）</p>
          </div>
          {canWrite && (
            <button type="button" className="btn-secondary btn-sm" onClick={() => onOpenRule(null)}>
              <Plus className="h-3.5 w-3.5" />
              新增规则
            </button>
          )}
        </div>
        {table.quality.length === 0 ? (
          <p className="px-4 py-6 text-center text-[12.5px] text-slate-400">尚未为该表建立质量规则</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {table.quality.map((r) => (
              <li key={r.id} className="flex items-start gap-2.5 px-4 py-2.5">
                <span
                  className={cn(
                    "mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full",
                    !r.lastResult ? "bg-slate-300" : r.lastResult.status === "pass" ? "bg-emerald-500" : "bg-red-500",
                  )}
                />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium text-slate-800">
                    {r.name}
                    {r.columnName ? <span className="badge-slate font-mono">{r.columnName}</span> : <span className="badge-blue">表级</span>}
                    {!r.enabled && <span className="badge-slate">已停用</span>}
                    <span className="badge-slate">{RULE_TYPES.find((t) => t.value === r.type)?.label ?? r.type}</span>
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-slate-500">{r.lastResult ? r.lastResult.message : "尚未执行"}</p>
                </div>
                {canWrite && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="btn-ghost btn-sm px-1.5"
                      onClick={() => onRunRule(r.id)}
                      disabled={runningRule === r.id}
                      aria-label="执行规则"
                      title="执行规则"
                    >
                      {runningRule === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    </button>
                    <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => onOpenRule(r)} aria-label="编辑规则">
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>


      <section className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">同义词</h2>
            <p className="mt-0.5 text-[11.5px] text-slate-500">业务叫法映射到本表或本表字段，问数时用于召回</p>
          </div>
          {canWrite && (
            <button type="button" className="btn-secondary btn-sm" onClick={onOpenSynonym}>
              <Plus className="h-3.5 w-3.5" />
              新增同义词
            </button>
          )}
        </div>
        {table.synonyms.length === 0 ? (
          <p className="px-4 py-6 text-center text-[12.5px] text-slate-400">尚未为本表或本表字段添加同义词</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {table.synonyms.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-2 px-4 py-2">
                <span className="text-[12.5px] text-slate-800">{s.term}</span>
                <span className="badge-slate font-mono">
                  {s.targetType === "table" ? table.name : `${table.name}.${s.targetRef.split(".")[1] ?? ""}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <div className="card-header">
          <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
            <Ruler className="h-4 w-4 text-slate-400" />
            关联指标
          </h2>
          <span className="text-[11.5px] text-slate-500">{table.metrics.length}</span>
        </div>
        {table.metrics.length === 0 ? (
          <p className="px-4 py-4 text-[12px] text-slate-400">该表尚未定义指标，可在「指标中心」新增</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {table.metrics.map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-2 px-4 py-2">
                <div className="min-w-0">
                  <p className="truncate text-[12.5px] font-medium text-slate-800">{m.name}</p>
                  <p className="font-mono text-[11px] text-slate-400">
                    {m.agg}
                    {m.metricColumn ? `(${m.metricColumn})` : ""} {m.unit ? `· ${m.unit}` : ""}
                  </p>
                </div>
                {m.status === "certified" ? <span className="badge-amber shrink-0">已认证</span> : <span className="badge-slate shrink-0">草稿</span>}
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

/* ------------------------------------------------------------------ 样例数据 */

function SampleData({ tableId }: { tableId: string }) {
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

/* ------------------------------------------------------------------ 表治理信息弹窗 */

function EditTableModal({
  open,
  table,
  onClose,
  onSaved,
}: {
  open: boolean;
  table: TableNode;
  onClose: () => void;
  onSaved: (patch?: { displayName?: string; description?: string; owner?: string; sensitivity?: string }) => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState({
    displayName: table.displayName,
    description: table.description,
    owner: table.owner,
    sensitivity: table.sensitivity,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setForm({ displayName: table.displayName, description: table.description, owner: table.owner, sensitivity: table.sensitivity });
  }, [open, table.id, table.displayName, table.description, table.owner, table.sensitivity]);

  async function save() {
    setSaving(true);
    try {
      // 业务域已关闭表级写入，不提交 domain
      await api("/api/catalog", { method: "PATCH", body: JSON.stringify({ id: table.id, ...form }) });
      toast.push({ kind: "success", title: "治理信息已更新" });
      onSaved(form);
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="编辑表治理信息"
      description="这些信息会作为上下文提供给智能问数，帮助模型准确理解业务含义。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="中文名">
          <input className="input" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
        </Field>
        <Field label="业务域" hint="由字段标签自动推导，不可在此修改">
          <input className="input bg-slate-50 text-slate-500" value={table.domains.join("、") || "未标注"} disabled readOnly />
        </Field>
        <Field label="描述" className="sm:col-span-2">
          <textarea
            className="textarea"
            rows={3}
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
            placeholder="这张表记录什么？粒度是什么？有哪些注意事项？"
          />
        </Field>
        <Field label="敏感级别">
          <Select value={form.sensitivity} onChange={(v) => setForm({ ...form, sensitivity: v })} options={Object.entries(SENS).map(([k, v]) => ({ value: k, label: v.label }))} />
        </Field>
        <Field label="负责人">
          <input className="input" value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} />
        </Field>
      </div>
    </Modal>
  );
}
