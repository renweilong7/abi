"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  BadgeCheck,
  ShieldAlert,
  Sparkles,
  Ruler,
  BookMarked,
  Save,
  Loader2,
  Pencil,
  Eye,
  EyeOff,
  Ban,
  Wand2,
  Plus,
  Play,
  Clock,
  Trash2,
  ChevronDown,
  ArrowRight,
} from "lucide-react";
import { PageHeader, Badge } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatBytes, formatNumber, formatRelative } from "@/lib/utils";
import { RelationsCard } from "./relations-card";

type QualityRule = {
  id: string;
  name: string;
  columnName: string;
  dimension: string;
  type: string;
  threshold: number;
  expression: string;
  severity: string;
  enabled: boolean;
  schedule: string;
  lastResult: { status: string; metricValue: number | null; message: string; runAt: number } | null;
};

type TermBinding = { id: string; term: string; definition: string; status: string; synonyms: string[]; columns: string[] };

type SemanticConfig = { id: string; enabled: boolean; timeDimension: string } | null;

type Obj = {
  id: string;
  datasourceId: string;
  datasourceName: string;
  sourceType: string;
  schema: string;
  name: string;
  kind: string;
  displayName: string;
  comment: string;
  description: string;
  domain: string;
  owner: string;
  sensitivity: string;
  certified: boolean;
  rowCount: number | null;
  sizeBytes: number | null;
  lastSyncedAt: number;
};

type Col = {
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
  policy: string | null;
};

/** 字段的数据类型语义（描述字段结构上是什么） */
const SEMANTIC_LABEL: Record<string, string> = {
  measure: "度量",
  time: "时间",
  id: "标识",
  text: "文本",
  boolean: "布尔",
  unknown: "未识别",
};

/** 业务角色：指标（参与聚合） / 维度（用于分组筛选） / 未归类 */
const ROLE_LABEL: Record<string, string> = {
  metric: "指标",
  dimension: "维度",
  none: "未归类",
};

const CLASS_LABEL: Record<string, string> = { none: "无", pii: "个人信息", sensitive: "敏感", financial: "财务" };

/** 是否时间类字段（依据物理数据类型与命名） */
function isTimeLike(c: Col): boolean {
  return /date|time|year|timestamp/i.test(c.dataType) || /(_date|_time|_at|_ts|^dt$|^date$|^day$)/i.test(c.name);
}

/** 业务角色的视觉标识：指标=蓝、维度=紫、未归类=灰 */
const ROLE_STYLE: Record<string, string> = {
  metric: "bg-blue-50 text-blue-700 ring-blue-600/15",
  dimension: "bg-violet-50 text-violet-700 ring-violet-600/15",
  none: "bg-slate-100 text-slate-600 ring-slate-500/10",
};
const SENS: Record<string, { label: string; tone: "slate" | "blue" | "amber" | "red" }> = {
  public: { label: "公开", tone: "blue" },
  internal: { label: "内部", tone: "slate" },
  confidential: { label: "机密", tone: "amber" },
  restricted: { label: "受限", tone: "red" },
};

export function TableDetail({
  object,
  columns,
  metrics,
  glossary,
  inSemanticLayer,
  scopes,
  semanticConfig,
  tableConfig,
  glossaryAll,
  quality,
  synonyms,
  canWrite,
  canAsk,
  canSyncFk,
}: {
  object: Obj;
  columns: Col[];
  metrics: { id: string; code: string; name: string; agg: string; metricColumn: string; status: string; unit: string }[];
  glossary: { id: string; term: string; definition: string; status: string }[];
  inSemanticLayer: boolean;
  scopes: { name: string }[];
  semanticConfig: SemanticConfig;
  tableConfig: { timeDimension: string; inSemanticLayer: boolean };
  glossaryAll: TermBinding[];
  quality: QualityRule[];
  synonyms: { id: string; term: string; targetLabel: string; detail: string }[];
  canWrite: boolean;
  canAsk: boolean;
  canSyncFk: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [timeDim, setTimeDim] = useState(tableConfig.timeDimension);
  const [inSemantic, setInSemantic] = useState(tableConfig.inSemanticLayer);
  const [savingSemantic, setSavingSemantic] = useState(false);
  const [synonymList, setSynonymList] = useState(synonyms);
  const [synonymModal, setSynonymModal] = useState(false);
  const [savingDim, setSavingDim] = useState(false);
  const [ruleModal, setRuleModal] = useState<{ rule: QualityRule | null; columnName?: string } | null>(null);
  // 行内编辑：正在编辑的「单元格」标识
  const [editingCell, setEditingCell] = useState<{
    columnId: string;
    field: "displayName" | "comment" | "semanticType" | "role" | "classification";
  } | null>(null);
  const [draft, setDraft] = useState("");
  const [savingCell, setSavingCell] = useState<string | null>(null);
  // 本地副本：行内修改后立即回显，无需整页刷新
  const [rows, setRows] = useState<Col[]>(columns);
  const [runningRule, setRunningRule] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [sample, setSample] = useState<{ columns: { name: string; type: string }[]; rows: Record<string, unknown>[]; error?: string } | null>(null);
  const [loadingSample, setLoadingSample] = useState(false);
  const sen = SENS[object.sensitivity] ?? SENS.internal;
  const sensitiveCols = columns.filter((c) => c.classification !== "none");

  /** 就地保存单个字段属性 */
  async function patchColumn(columnId: string, patch: Record<string, string>) {
    setSavingCell(columnId);
    try {
      await api(`/api/catalog/${object.id}`, { method: "PATCH", body: JSON.stringify({ columnId, ...patch }) });
      setRows((prev) => prev.map((c) => (c.id === columnId ? { ...c, ...patch } : c)));
      setEditingCell(null);
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSavingCell(null);
    }
  }

  /** 勾选/取消单个字段 */
  async function toggleColumn(columnId: string, enabled: boolean) {
    const prev = rows;
    setRows((r) => r.map((c) => (c.id === columnId ? { ...c, enabled } : c)));
    try {
      await api(`/api/catalog/${object.id}`, { method: "PATCH", body: JSON.stringify({ columnId, enabled }) });
    } catch (e) {
      setRows(prev);
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    }
  }

  /** 全选 / 全不选 */
  async function toggleAll(enabled: boolean) {
    const prev = rows;
    setRows((r) => r.map((c) => ({ ...c, enabled })));
    try {
      await Promise.all(
        prev.map((c) =>
          api(`/api/catalog/${object.id}`, { method: "PATCH", body: JSON.stringify({ columnId: c.id, enabled }) }).catch(() => null),
        ),
      );
      toast.push({ kind: "success", title: enabled ? "已全部启用" : "已全部停用" });
    } catch (e) {
      setRows(prev);
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    }
  }

  async function removeSynonym(id: string) {
    try {
      await api("/api/semantic", { method: "POST", body: JSON.stringify({ action: "delete_term", id }) });
      setSynonymList((prev) => prev.filter((x) => x.id !== id));
      toast.push({ kind: "success", title: "已删除同义词" });
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  /** 纳入 / 移出问数召回（无此前置条件：纳入即可被问数检索、可作为关联关系端点） */
  async function toggleSemantic(next: boolean) {
    setSavingSemantic(true);
    try {
      await api("/api/semantic", {
        method: "POST",
        body: JSON.stringify({ action: "toggle", objectId: object.id, enabled: next }),
      });
      setInSemantic(next);
      toast.push({
        kind: "success",
        title: next ? "已纳入问数召回" : "已移出问数召回",
        description: next ? "" : "该表及其指标不再进入问数检索，仅作为元数据保留",
      });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    } finally {
      setSavingSemantic(false);
    }
  }

  async function saveTimeDimension(value: string) {
    setSavingDim(true);
    try {
      await api(`/api/catalog/${object.id}`, { method: "PATCH", body: JSON.stringify({ timeDimension: value }) });
      setTimeDim(value);
      toast.push({ kind: "success", title: value ? `时间维度已设为 ${value}` : "已清除时间维度" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSavingDim(false);
    }
  }

  async function runRule(id: string) {
    setRunningRule(id);
    try {
      const r = await api<{ results: { status: string; message: string }[] }>("/api/quality", {
        method: "POST",
        body: JSON.stringify({ action: "run", id }),
      });
      const res = r.results[0];
      toast.push({ kind: res?.status === "pass" ? "success" : "warning", title: res?.status === "pass" ? "校验通过" : "校验未通过", description: res?.message });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "执行失败", description: (e as Error).message });
    } finally {
      setRunningRule(null);
    }
  }

  async function loadSample() {
    setLoadingSample(true);
    try {
      const r = await api<{ sample: { columns: { name: string; type: string }[]; rows: Record<string, unknown>[]; error?: string } }>(
        `/api/catalog/${object.id}?sample=1`,
      );
      setSample(r.sample);
    } catch (e) {
      toast.push({ kind: "error", title: "预览失败", description: (e as Error).message });
    } finally {
      setLoadingSample(false);
    }
  }

  return (
    <div>
      <div className="mb-3">
        <Link
          href="/sources"
          className="inline-flex items-center gap-1 text-[12.5px] text-slate-500 hover:text-slate-800"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          数据源与元数据
        </Link>
        <span className="mx-1 text-slate-300">/</span>
        <Link href={`/sources/${object.datasourceId}`} className="text-[12.5px] text-slate-500 hover:text-slate-800">
          {object.datasourceName}
        </Link>
      </div>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {object.displayName || object.name}
            {object.certified && (
              <span className="badge-amber">
                <BadgeCheck className="h-3 w-3" />
                已认证
              </span>
            )}
            <Badge tone={sen.tone}>{sen.label}</Badge>
          </span>
        }
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-mono text-[12px] text-slate-400">
              {object.datasourceName} / {object.schema}.{object.name}
            </span>
            <span className="num">{formatNumber(object.rowCount)} 行</span>
            <span>{formatBytes(object.sizeBytes)}</span>
            <span>{columns.length} 字段</span>
            <span>同步于 {formatRelative(object.lastSyncedAt)}</span>
          </span>
        }
        actions={
          <>
            {canWrite && (
              <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>
                <Pencil className="h-4 w-4" />
                编辑治理信息
              </button>
            )}
            {canAsk && (
              <Link href={`/ask?ds=${object.datasourceId}`} className="btn-primary">
                <Sparkles className="h-4 w-4" />
                用它问数
              </Link>
            )}
          </>
        }
      />

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[1fr_340px]">
        <div className="space-y-3">
          {/* 字段表 */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">字段与治理信息</h2>
                <p className="mt-0.5 text-[11.5px] text-slate-500">
                  取消勾选的字段不会出现在问数、指标、质量规则、授权等任何后续流程
                </p>
              </div>
              <span className="text-[12px] text-slate-500">
                已启用 {rows.filter((c) => c.enabled).length} / {rows.length} · {sensitiveCols.length} 个敏感字段
              </span>
            </div>
            <div className="table-wrap rounded-none border-0">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="w-9">
                      <input
                        type="checkbox"
                        aria-label="全选字段"
                        className="h-3.5 w-3.5 accent-brand-800"
                        checked={rows.length > 0 && rows.every((c) => c.enabled)}
                        onChange={(e) => void toggleAll(e.target.checked)}
                        disabled={!canWrite}
                      />
                    </th>
                    <th>字段</th>
                    <th>类型</th>
                    <th>语义</th>
                    <th>业务角色</th>
                    <th>敏感</th>
                    <th>空值率</th>
                    <th>基数</th>
                    <th>样例</th>
                    {canWrite && <th />}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => {
                    const stats = c.stats as { nullRatio?: number; distinct?: number; samples?: string[] };
                    const isEditing = (f: string) => editingCell?.columnId === c.id && editingCell.field === f;
                    return (
                      <tr key={c.id} className={cn(!c.enabled && "bg-slate-50/60 opacity-60")}>
                        <td>
                          <input
                            type="checkbox"
                            className="h-3.5 w-3.5 accent-brand-800"
                            checked={c.enabled}
                            onChange={(e) => void toggleColumn(c.id, e.target.checked)}
                            disabled={!canWrite}
                            aria-label={`${c.enabled ? "取消" : "启用"} ${c.name}`}
                            title={c.enabled ? "已启用：参与问数、指标、质量、授权等所有流程" : "已停用：不会出现在任何后续流程"}
                          />
                        </td>
                        <td>
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[12.5px] text-slate-900">{c.name}</span>
                            {c.isPk && <span className="badge-blue">PK</span>}
                            {c.policy === "mask" && (
                              <span className="badge-amber" title="查询时自动遮蔽">
                                <EyeOff className="h-3 w-3" />
                                遮蔽
                              </span>
                            )}
                            {c.policy === "deny" && (
                              <span className="badge-red" title="禁止查询">
                                <Ban className="h-3 w-3" />
                                禁止
                              </span>
                            )}
                          </div>
                          {isEditing("displayName") ? (
                            <input
                              autoFocus
                              className="mt-0.5 h-6 w-full rounded border border-brand-400 px-1 text-[11.5px] outline-none"
                              value={draft}
                              onChange={(e) => setDraft(e.target.value)}
                              onBlur={() => void patchColumn(c.id, { displayName: draft })}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void patchColumn(c.id, { displayName: draft });
                                if (e.key === "Escape") setEditingCell(null);
                              }}
                              placeholder="中文名"
                            />
                          ) : (
                            <button
                              type="button"
                              disabled={!canWrite}
                              onClick={() => {
                                setDraft(c.displayName);
                                setEditingCell({ columnId: c.id, field: "displayName" });
                              }}
                              className={cn(
                                "mt-0.5 block max-w-full truncate text-left text-[11px]",
                                canWrite && "rounded px-0.5 -mx-0.5 hover:bg-slate-100",
                                c.displayName ? "text-slate-600" : "text-slate-400",
                              )}
                              title={c.comment || "点击填写中文名"}
                            >
                              {c.displayName || (canWrite ? "点击填写中文名" : "—")}
                            </button>
                          )}
                          {isEditing("comment") ? (
                            <input
                              autoFocus
                              className="mt-0.5 h-6 w-full rounded border border-brand-400 px-1 text-[11px] text-slate-500 outline-none"
                              value={draft}
                              onChange={(e) => setDraft(e.target.value)}
                              onBlur={() => void patchColumn(c.id, { comment: draft })}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void patchColumn(c.id, { comment: draft });
                                if (e.key === "Escape") setEditingCell(null);
                              }}
                              placeholder="注释"
                            />
                          ) : (
                            <button
                              type="button"
                              disabled={!canWrite}
                              onClick={() => {
                                setDraft(c.comment);
                                setEditingCell({ columnId: c.id, field: "comment" });
                              }}
                              className={cn("block max-w-full truncate text-left text-[11px]", canWrite && "hover:underline", c.comment ? "text-slate-400" : "text-slate-300")}
                              title={c.comment || "点击填写注释"}
                            >
                              {c.comment || (canWrite ? "添加注释" : "—")}
                            </button>
                          )}
                        </td>
                        <td className="font-mono text-[11.5px] text-slate-500">{c.dataType}</td>
                        {/* 语义类型：度量 / 时间 / 标识 / 文本 / 布尔 */}
                        <td>
                          {isEditing("semanticType") ? (
                            <select
                              autoFocus
                              className="h-6 rounded border border-brand-400 bg-white px-1 text-[11.5px] outline-none"
                              value={draft || c.semanticType}
                              onChange={(e) => {
                                setDraft(e.target.value);
                                void patchColumn(c.id, { semanticType: e.target.value });
                              }}
                              onBlur={() => setEditingCell(null)}
                            >
                              {Object.entries(SEMANTIC_LABEL).map(([v, l]) => (
                                <option key={v} value={v}>
                                  {l}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <button
                              type="button"
                              disabled={!canWrite}
                              onClick={() => {
                                setDraft(c.semanticType);
                                setEditingCell({ columnId: c.id, field: "semanticType" });
                              }}
                              className={cn(
                                "rounded px-1 text-[12px] text-slate-600",
                                canWrite && "hover:bg-slate-100",
                                savingCell === c.id && "opacity-50",
                              )}
                              title={canWrite ? "点击修改语义类型" : undefined}
                            >
                              {SEMANTIC_LABEL[c.semanticType] ?? c.semanticType}
                            </button>
                          )}
                        </td>
                        {/* 业务角色：指标 / 维度 / 未归类 —— 行内下拉直接切换 */}
                        <td>
                          {isEditing("role") ? (
                            <select
                              autoFocus
                              className="h-6 rounded border border-brand-400 bg-white px-1 text-[11.5px] outline-none"
                              value={draft || c.role}
                              onChange={(e) => {
                                setDraft(e.target.value);
                                void patchColumn(c.id, { role: e.target.value });
                              }}
                              onBlur={() => setEditingCell(null)}
                            >
                              {Object.entries(ROLE_LABEL).map(([v, l]) => (
                                <option key={v} value={v}>
                                  {l}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <button
                              type="button"
                              disabled={!canWrite}
                              onClick={() => {
                                setDraft(c.role);
                                setEditingCell({ columnId: c.id, field: "role" });
                              }}
                              className={cn(
                                "inline-flex h-5 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-medium ring-1 ring-inset",
                                ROLE_STYLE[c.role] ?? ROLE_STYLE.none,
                                canWrite && "cursor-pointer hover:ring-2",
                                savingCell === c.id && "opacity-50",
                              )}
                              title={canWrite ? "点击切换：指标 / 维度 / 未归类" : undefined}
                            >
                              {ROLE_LABEL[c.role] ?? c.role}
                              {canWrite && <ChevronDown className="h-2.5 w-2.5 opacity-60" />}
                            </button>
                          )}
                        </td>
                        <td>
                          {isEditing("classification") ? (
                            <select
                              autoFocus
                              className="h-6 rounded border border-brand-400 bg-white px-1 text-[11.5px] outline-none"
                              value={draft || "none"}
                              onChange={(e) => {
                                setDraft(e.target.value);
                                void patchColumn(c.id, { classification: e.target.value });
                              }}
                              onBlur={() => setEditingCell(null)}
                            >
                              {Object.entries(CLASS_LABEL).map(([v, l]) => (
                                <option key={v} value={v}>
                                  {l}
                                </option>
                              ))}
                            </select>
                          ) : c.classification !== "none" ? (
                            <button
                              type="button"
                              disabled={!canWrite}
                              onClick={() => {
                                setDraft(c.classification);
                                setEditingCell({ columnId: c.id, field: "classification" });
                              }}
                              className="badge-amber cursor-pointer hover:ring-2"
                              title="点击修改敏感分类"
                            >
                              {CLASS_LABEL[c.classification]}
                            </button>
                          ) : canWrite ? (
                            <button
                              type="button"
                              onClick={() => {
                                setDraft("none");
                                setEditingCell({ columnId: c.id, field: "classification" });
                              }}
                              className="rounded px-1 text-[11px] text-slate-400 hover:bg-slate-100"
                            >
                              + 标注
                            </button>
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                        <td className="num text-right">{typeof stats.nullRatio === "number" ? `${(stats.nullRatio * 100).toFixed(1)}%` : "—"}</td>
                        <td className="num text-right">{typeof stats.distinct === "number" ? formatNumber(stats.distinct) : "—"}</td>
                        <td className="max-w-[160px] truncate text-[11.5px] text-slate-500">
                          {Array.isArray(stats.samples) && stats.samples.length ? stats.samples.join("、") : "—"}
                        </td>
                        {canWrite && (
                          <td className="text-right">
                            <div className="flex items-center justify-end gap-0.5">
                              <button
                                type="button"
                                className="btn-ghost btn-sm px-1.5"
                                onClick={() => setRuleModal({ rule: null, columnName: c.name })}
                                title="为该字段新增质量规则"
                                aria-label={`为 ${c.name} 新增质量规则`}
                              >
                                <Plus className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* 质量规则：表级与字段级都收敛到这里 */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">质量规则</h2>
                <p className="mt-0.5 text-[11.5px] text-slate-500">字段级规则（非空 / 唯一 / 枚举 / 正则 / 范围）与表级规则（行数 / 新鲜度）</p>
              </div>
              {canWrite && (
                <button type="button" className="btn-secondary btn-sm" onClick={() => setRuleModal({ rule: null })}>
                  <Plus className="h-3.5 w-3.5" />
                  新增规则
                </button>
              )}
            </div>
            {quality.length === 0 ? (
              <p className="px-4 py-6 text-center text-[12.5px] text-slate-400">尚未为该表建立质量规则</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {quality.map((r) => (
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
                        {r.columnName ? (
                          <span className="badge-slate font-mono">{r.columnName}</span>
                        ) : (
                          <span className="badge-blue">表级</span>
                        )}
                        {!r.enabled && <span className="badge-slate">已停用</span>}
                      </p>
                      <p className="mt-0.5 text-[11.5px] text-slate-500">
                        {r.lastResult ? r.lastResult.message : "尚未执行"}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {canWrite && (
                        <>
                          <button
                            type="button"
                            className="btn-ghost btn-sm px-1.5"
                            onClick={() => runRule(r.id)}
                            disabled={runningRule === r.id}
                            aria-label="执行规则"
                            title="执行规则"
                          >
                            {runningRule === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                          </button>
                          <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setRuleModal({ rule: r })} aria-label="编辑规则">
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 业务术语：绑定到本表（可精确到字段） */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">业务术语</h2>
                <p className="mt-0.5 text-[11.5px] text-slate-500">绑定到本表的术语会参与问数召回，定义会作为口径依据注入模型</p>
              </div>
              <Link href="/glossary" className="text-[12px] font-medium text-brand-700 hover:underline">
                术语管理
              </Link>
            </div>
            {glossaryAll.length === 0 ? (
              <p className="px-4 py-6 text-center text-[12.5px] text-slate-400">没有绑定到本表的业务术语</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {glossaryAll.map((g) => (
                  <li key={g.id} className="px-4 py-2.5">
                    <p className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium text-slate-800">
                      {g.term}
                      {g.synonyms.map((x) => (
                        <span key={x} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-normal text-slate-600">
                          {x}
                        </span>
                      ))}
                      {g.status === "approved" ? <span className="badge-green">已发布</span> : <span className="badge-slate">草稿</span>}
                    </p>
                    <p className="mt-0.5 text-[11.5px] leading-relaxed text-slate-500">{g.definition || "（未填写定义）"}</p>
                    {g.columns.length > 0 && (
                      <p className="mt-1 flex flex-wrap gap-1">
                        {g.columns.map((c) => (
                          <span key={c} className="badge-slate font-mono">
                            {c}
                          </span>
                        ))}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 同义词：业务叫法 → 本表 / 本表字段（原语义层功能） */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">同义词</h2>
                <p className="mt-0.5 text-[11.5px] text-slate-500">业务叫法映射到本表或本表字段，问数时用于召回</p>
              </div>
              {canWrite && (
                <button type="button" className="btn-secondary btn-sm" onClick={() => setSynonymModal(true)}>
                  <Plus className="h-3.5 w-3.5" />
                  新增
                </button>
              )}
            </div>
            {synonyms.length === 0 ? (
              <p className="px-4 py-6 text-center text-[12.5px] text-slate-400">还没有为本表配置同义词</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {synonyms.map((t) => (
                  <li key={t.id} className="flex items-center gap-2 px-4 py-2">
                    <span className="text-[12.5px] font-medium text-slate-800">{t.term}</span>
                    <ArrowRight className="h-3 w-3 shrink-0 text-slate-300" />
                    <span className="badge-slate">{t.targetLabel}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-slate-500">{t.detail}</span>
                    {canWrite && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50"
                        onClick={() => void removeSynonym(t.id)}
                        aria-label={`删除同义词 ${t.term}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 样例数据 */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">样例数据</h2>
                <p className="mt-0.5 text-[11.5px] text-slate-500">预览会应用你的行级过滤与列级遮蔽</p>
              </div>
              <button type="button" className="btn-secondary btn-sm" onClick={loadSample} disabled={loadingSample}>
                {loadingSample ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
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
        </div>

        {/* 右侧治理 */}
        <aside className="space-y-3">
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">治理概览</h2>
              <span className="text-[11px] text-slate-400">问数召回开关见下方「分析口径」</span>
            </div>
            <dl className="divide-y divide-slate-100 text-[12.5px]">
              {[
                ["业务域", object.domain || "未归类"],
                ["负责人", object.owner || "未指定"],
                ["描述", object.description || object.comment || "—"],
                ["问数召回", tableConfig.inSemanticLayer ? "已纳入" : "未纳入（不参与问数）"],
                ["时间维度", semanticConfig?.timeDimension || "未设置"],
                ["生效数据范围", scopes.length ? scopes.map((s) => s.name).join("、") : "无"],
              ].map(([k, v]) => (
                <div key={k} className="flex gap-3 px-4 py-2">
                  <dt className="w-24 shrink-0 text-slate-500">{k}</dt>
                  <dd className="min-w-0 flex-1 text-slate-800">{v}</dd>
                </div>
              ))}
            </dl>
          </section>

          {/* 分析口径：时间维度（存于语义层表配置，入口收敛到本页） */}
          <section className="card">
            <div className="card-header">
              <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
                <Clock className="h-4 w-4 text-slate-400" />
                分析口径
              </h2>
            </div>
            <div className="px-4 py-3">
              <label className="label" htmlFor="time-dim">
                时间维度字段
              </label>
              <Select
                value={timeDim}
                onChange={(v) => void saveTimeDimension(v)}
                disabled={!canWrite || savingDim}
                searchable
                placeholder="选择默认用于时间分析的字段"
                options={[
                  { value: "", label: "不设置" },
                  // 推荐：时间类字段（按数据类型判断）
                  ...columns
                    .filter((c) => isTimeLike(c))
                    .map((c) => ({ value: c.name, label: c.name, hint: [c.displayName, c.comment].filter(Boolean).join(" · ") || c.dataType })),
                  // 其余字段也可选（时间字段命名不规范时）
                  ...columns
                    .filter((c) => !isTimeLike(c))
                    .map((c) => ({ value: c.name, label: c.name, hint: `${c.dataType} · 非时间类型` })),
                ]}
              />
              <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
                “近 7 天”“本月”这类时间问题会默认基于该字段截断。
              </p>
              <div className="mt-3 border-t border-slate-100 pt-3">
                <Switch
                  checked={inSemantic}
                  onChange={(v) => void toggleSemantic(v)}
                  disabled={!canWrite || savingSemantic}
                  label="纳入问数召回"
                  description="纳入后该表可被问数检索到，也可作为表关联关系的端点；移出则只保留元数据，不参与任何问数"
                />
              </div>
            </div>
          </section>

          <RelationsCard
            objectId={object.id}
            objectName={object.name}
            datasourceId={object.datasourceId}
            columns={columns.map((c) => ({ name: c.name, dataType: c.dataType, isPk: c.isPk, comment: c.comment, displayName: c.displayName }))}
            canWrite={canWrite}
            canSyncFk={canSyncFk}
            inRecall={inSemantic}
          />

          <section className="card">
            <div className="card-header">
              <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
                <Ruler className="h-4 w-4 text-slate-400" />
                关联指标
              </h2>
              <span className="text-[11.5px] text-slate-500">{metrics.length}</span>
            </div>
            {metrics.length === 0 ? (
              <p className="px-4 py-4 text-[12px] text-slate-400">该表尚未定义指标，可在「指标中心」新增</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {metrics.map((m) => (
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

          <section className="card">
            <div className="card-header">
              <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
                <BookMarked className="h-4 w-4 text-slate-400" />
                关联术语
              </h2>
            </div>
            {glossary.length === 0 ? (
              <p className="px-4 py-4 text-[12px] text-slate-400">没有绑定到本表的业务术语</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {glossary.map((g) => (
                  <li key={g.id} className="px-4 py-2">
                    <p className="text-[12.5px] font-medium text-slate-800">{g.term}</p>
                    <p className="line-clamp-2 text-[11.5px] leading-relaxed text-slate-500">{g.definition}</p>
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
                    {sensitiveCols.map((c) => `${c.name}(${CLASS_LABEL[c.classification]})`).join("、")}
                    。建议在「用户与角色 → 数据范围」中配置遮蔽或禁止访问。
                  </p>
                  <Link href="/admin/users" className="mt-1 inline-block font-medium text-amber-900 underline">
                    去配置数据范围 →
                  </Link>
                </div>
              </div>
            </section>
          )}

          {canWrite && (
            <button
              type="button"
              className="btn-secondary w-full"
              onClick={async () => {
                try {
                  const r = await api<{ updated: number }>(`/api/catalog/${object.id}`, { method: "PUT", body: "{}" });
                  toast.push({ kind: "success", title: "已重新推断字段语义与敏感级别", description: `更新 ${r.updated} 个字段` });
                  router.refresh();
                } catch (e) {
                  toast.push({ kind: "error", title: "失败", description: (e as Error).message });
                }
              }}
            >
              <Wand2 className="h-4 w-4" />
              自动推断语义类型 / 敏感级别
            </button>
          )}
        </aside>
      </div>

      <EditTableModal
        open={editing}
        object={object}
        onClose={() => setEditing(false)}
        onSaved={() => {
          setEditing(false);
          router.refresh();
        }}
      />
      <SynonymModal
        open={synonymModal}
        object={object}
        columns={rows.filter((c) => c.enabled)}
        onClose={() => setSynonymModal(false)}
        onSaved={(created) => {
          setSynonymList((prev) => [...prev, created]);
          setSynonymModal(false);
        }}
      />
      <QualityRuleModal
        open={Boolean(ruleModal)}
        object={object}
        columns={columns}
        rule={ruleModal?.rule ?? null}
        presetColumn={ruleModal?.columnName}
        onClose={() => setRuleModal(null)}
        onSaved={() => {
          setRuleModal(null);
          router.refresh();
        }}
      />
    </div>
  );
}

function EditTableModal({ open, object, onClose, onSaved }: { open: boolean; object: Obj; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState({
    displayName: object.displayName,
    description: object.description,
    domain: object.domain,
    sensitivity: object.sensitivity,
    certified: object.certified,
    owner: object.owner,
  });
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      await api("/api/catalog", { method: "PATCH", body: JSON.stringify({ id: object.id, ...form }) });
      toast.push({ kind: "success", title: "治理信息已更新" });
      onSaved();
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
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="中文名">
          <input className="input" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
        </Field>
        <Field label="业务域">
          <input className="input" value={form.domain} onChange={(e) => setForm({ ...form, domain: e.target.value })} placeholder="例如：销售交易" />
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
          <Select
            value={form.sensitivity}
            onChange={(v) => setForm({ ...form, sensitivity: v })}
            options={Object.entries(SENS).map(([k, v]) => ({ value: k, label: v.label }))}
          />
        </Field>
        <Field label="负责人">
          <input className="input" value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} />
        </Field>
        <div className="sm:col-span-2">
          <Switch
            checked={form.certified}
            onChange={(v) => setForm({ ...form, certified: v })}
            label="标记为已认证资产"
            description="认证表在问数召回时优先级更高，并会展示认证徽标"
          />
        </div>
      </div>
    </Modal>
  );
}


const RULE_TYPES: { value: string; label: string; dimension: string; needsColumn: boolean; hint: string }[] = [
  { value: "not_null", label: "非空率", dimension: "completeness", needsColumn: true, hint: "阈值 = 允许的最大空值率（%）" },
  { value: "unique", label: "唯一性", dimension: "uniqueness", needsColumn: true, hint: "阈值 = 允许的最大重复率（%）" },
  { value: "range", label: "取值范围", dimension: "validity", needsColumn: true, hint: "表达式填 min,max；阈值 = 允许的越界占比（%）" },
  { value: "enum", label: "枚举值", dimension: "validity", needsColumn: true, hint: "表达式填合法值（逗号分隔）；阈值 = 允许的非法占比（%）" },
  { value: "regex", label: "正则格式", dimension: "validity", needsColumn: true, hint: "表达式填正则；阈值 = 允许的不匹配占比（%）" },
  { value: "custom", label: "自定义条件", dimension: "accuracy", needsColumn: false, hint: "表达式填 WHERE 条件，统计异常行数；阈值 = 允许的最大行数" },
  { value: "freshness", label: "数据新鲜度", dimension: "timeliness", needsColumn: false, hint: "阈值 = 允许的最大延迟（小时）" },
  { value: "row_count", label: "行数下限", dimension: "completeness", needsColumn: false, hint: "阈值 = 期望的最小行数" },
];

/** 表详情内的质量规则编辑器：字段级与表级规则都在这里维护 */
function QualityRuleModal({
  open,
  object,
  columns,
  rule,
  presetColumn,
  onClose,
  onSaved,
}: {
  open: boolean;
  object: Obj;
  columns: Col[];
  rule: QualityRule | null;
  presetColumn?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState({
    name: "",
    type: "not_null",
    columnName: "",
    threshold: 0,
    expression: "",
    severity: "medium",
    schedule: "daily",
    enabled: true,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      rule
        ? {
            name: rule.name,
            type: rule.type,
            columnName: rule.columnName,
            threshold: rule.threshold,
            expression: rule.expression,
            severity: rule.severity,
            schedule: rule.schedule,
            enabled: rule.enabled,
          }
        : {
            name: "",
            type: "not_null",
            columnName: presetColumn ?? "",
            threshold: 0,
            expression: "",
            severity: "medium",
            schedule: "daily",
            enabled: true,
          },
    );
  }, [open, rule, presetColumn]);

  const typeMeta = RULE_TYPES.find((t) => t.value === form.type) ?? RULE_TYPES[0];

  async function save() {
    setSaving(true);
    const payload = {
      name: form.name || `${object.name}${form.columnName ? "." + form.columnName : ""}${typeMeta.label}`,
      datasourceId: object.datasourceId,
      schemaName: object.schema,
      tableName: object.name,
      columnName: typeMeta.needsColumn ? form.columnName : "",
      dimension: typeMeta.dimension,
      type: form.type,
      threshold: form.threshold,
      expression: form.expression,
      severity: form.severity,
      schedule: form.schedule,
      enabled: form.enabled,
    };
    try {
      if (rule) await api("/api/quality", { method: "PATCH", body: JSON.stringify({ id: rule.id, ...payload }) });
      else await api("/api/quality", { method: "POST", body: JSON.stringify(payload) });
      toast.push({ kind: "success", title: rule ? "规则已更新" : "规则已创建", description: "可点击行内「执行」立即校验" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!rule || !confirm(`删除规则「${rule.name}」？`)) return;
    setSaving(true);
    try {
      await api(`/api/quality?id=${rule.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={rule ? `编辑质量规则 · ${rule.name}` : "新增质量规则"}
      description="规则会编译成只读 SQL 在源库执行，不会修改数据。"
      footer={
        <div className="flex w-full items-center justify-between">
          {rule ? (
            <button type="button" className="btn-danger" onClick={remove} disabled={saving}>
              <Trash2 className="h-4 w-4" />
              删除
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={save}
              disabled={saving || (typeMeta.needsColumn && !form.columnName)}
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              保存
            </button>
          </div>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="规则名称" hint="留空将自动命名">
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="规则类型">
          <Select
            value={form.type}
            onChange={(v) => setForm({ ...form, type: v })}
            options={RULE_TYPES.map((t) => ({ value: t.value, label: t.label }))}
          />
        </Field>
        {typeMeta.needsColumn ? (
          <Field label="字段" required>
            <Select
              value={form.columnName}
              onChange={(v) => setForm({ ...form, columnName: v })}
              searchable
              placeholder="选择字段"
              options={columns.map((c) => ({ value: c.name, label: c.name, hint: [c.comment, c.dataType].filter(Boolean).join(" · ") }))}
            />
          </Field>
        ) : (
          <Field label="作用范围">
            <div className="flex h-9 items-center rounded-lg bg-slate-100 px-3 text-[12.5px] text-slate-600">整表（表级规则）</div>
          </Field>
        )}
        <Field label="阈值" hint={typeMeta.hint}>
          <input
            className="input num"
            type="number"
            step="0.01"
            value={form.threshold}
            onChange={(e) => setForm({ ...form, threshold: Number(e.target.value) })}
          />
        </Field>
        {["range", "enum", "regex", "custom"].includes(form.type) && (
          <Field label="表达式" className="sm:col-span-2">
            <input className="input font-mono" value={form.expression} onChange={(e) => setForm({ ...form, expression: e.target.value })} />
          </Field>
        )}
        <Field label="严重度">
          <Select
            value={form.severity}
            onChange={(v) => setForm({ ...form, severity: v })}
            options={[
              { value: "high", label: "高" },
              { value: "medium", label: "中" },
              { value: "low", label: "低" },
            ]}
          />
        </Field>
        <Field label="调度">
          <Select
            value={form.schedule}
            onChange={(v) => setForm({ ...form, schedule: v })}
            options={[
              { value: "hourly", label: "每小时" },
              { value: "daily", label: "每日" },
              { value: "weekly", label: "每周" },
              { value: "manual", label: "仅手动" },
            ]}
          />
        </Field>
        <div className="sm:col-span-2">
          <Switch checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label="启用规则" description="停用后批量执行会跳过该规则" />
        </div>
      </div>
    </Modal>
  );
}

/** 新增同义词：映射到本表或本表某个字段 */
function SynonymModal({
  open,
  object,
  columns,
  onClose,
  onSaved,
}: {
  open: boolean;
  object: Obj;
  columns: Col[];
  onClose: () => void;
  onSaved: (created: { id: string; term: string; targetLabel: string; detail: string }) => void;
}) {
  const toast = useToast();
  const [term, setTerm] = useState("");
  const [kind, setKind] = useState<"table" | "column">("table");
  const [column, setColumn] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTerm("");
    setKind("table");
    setColumn(columns[0]?.name ?? "");
  }, [open, columns]);

  async function save() {
    if (!term.trim()) return;
    setSaving(true);
    const targetRef = kind === "table" ? object.id : `${object.id}.${column}`;
    try {
      const r = await api<{ id: string }>("/api/semantic", {
        method: "POST",
        body: JSON.stringify({ action: "add_term", term: term.trim(), targetType: kind, targetRef, datasourceId: object.datasourceId }),
      });
      toast.push({ kind: "success", title: "同义词已添加" });
      onSaved({
        id: r.id,
        term: term.trim(),
        targetLabel: kind === "table" ? "表" : "字段",
        detail: kind === "table" ? object.name : `${object.name}.${column}`,
      });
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
      size="sm"
      title="新增同义词"
      description="用户问数时常用业务叫法，映射后可提高召回准确率。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={save}
            disabled={saving || !term.trim() || (kind === "column" && !column)}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="space-y-3.5">
        <Field label="同义词" required>
          <input className="input" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="例如：订单表、成交单、出清电价" />
        </Field>
        <Field label="映射到">
          <Select
            value={kind}
            onChange={(v) => setKind(v as "table" | "column")}
            options={[
              { value: "table", label: `整张表（${object.name}）` },
              { value: "column", label: "某个字段" },
            ]}
          />
        </Field>
        {kind === "column" && (
          <Field label="字段" required>
            <Select
              value={column}
              onChange={setColumn}
              searchable
              options={columns.map((c) => ({ value: c.name, label: c.name, hint: [c.displayName, c.comment].filter(Boolean).join(" · ") }))}
            />
          </Field>
        )}
      </div>
    </Modal>
  );
}
