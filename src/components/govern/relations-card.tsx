"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  ArrowLeft,
  Loader2,
  Plus,
  Trash2,
  Wand2,
  KeyRound,
  Link2,
  Link2Off,
  Info,
  Pencil,
  RefreshCw,
} from "lucide-react";
import { Switch, Select, MultiSelect } from "@/components/ui/select";
import { Modal } from "@/components/ui/modal";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { Field } from "@/components/ui/primitives";
import { formatCols } from "@/server/govern/relation-cols";
import {
  onCondition,
  CONDITION_OPS,
  isNoValueOp,
  isMultiValueOp,
  type ConditionOp,
  type RelationCondition,
  isPairingComplete,
} from "@/server/govern/relation-conditions";

/** 关联关系：左表=「多」端，右表=「一」端 */
export type Relation = {
  id: string;
  /**
   * 两端**各自**所属的数据源。
   *
   * 关联关系可以跨库（见 `semantic_relations` 的注释），所以「这条边属于哪个库」不再有单一答案：
   * 跳转对端表时要用对端那一侧的 datasourceId，不能用当前页面的库。
   */
  leftDatasourceId: string;
  rightDatasourceId: string;
  leftTableId: string;
  leftColumns: string[];
  rightTableId: string;
  rightColumns: string[];
  joinType: string;
  cardinality: string;
  enabled: boolean;
  source: string;
  constraintName: string;
  conditions: RelationCondition[];
  /**
   * 维度退化声明：`lookup` 表示已被显式声明，引擎会自动展开并带出 displayColumns。
   * 普通的 JOIN 关联恒为 `join`。
   */
  role?: "join" | "lookup";
  /** role=lookup 时自动带出的展示列 */
  displayColumns?: string[];
  description: string;
  createdBy: string;
};

type TableBrief = {
  id: string;
  name: string;
  displayName: string;
  schema: string;
  comment: string;
  missing: boolean;
  /** 所属数据源：跨库关联时用来区分同名表，并标注「跨库」 */
  datasourceId: string;
  datasourceName: string;
};

export type ColumnBrief = { name: string; dataType: string; isPk: boolean; comment: string; displayName: string };

/**
 * 把当前**已配好的列对**渲染成 `a = b AND c = d`（不含未配对的部分）。
 *
 * 用于「边选边看」的中间态：两端各取较短的长度，永远不会出现半个等号。
 * 与 `onCondition` 的分工：后者生成给人看的完整 SQL（含表名与附加条件），
 * 前者只服务于「我刚选的这列配的是谁」。
 */
function currentlyPaired(left: string[], right: string[]): string {
  const n = Math.min(left.length, right.length);
  const pairs: string[] = [];
  for (let i = 0; i < n; i++) pairs.push(`${left[i]} = ${right[i]}`);
  return pairs.join(" AND ");
}

/** 卡片里展示的 ON 条件（不加表名前缀，避免太长） */
function displayOn(r: Relation): string {
  return onCondition("", r.leftColumns, "", r.rightColumns, r.conditions, false);
}

const CONDITION_SIDE_LABEL: Record<string, string> = { LEFT: "本表", RIGHT: "对端表" };

/** 单条条件的展示文本（与最终写进 ON 的形态一致，但不加引号） */
function conditionPreview(c: RelationCondition): string {
  const prefix = CONDITION_SIDE_LABEL[c.side] ?? "";
  if (isNoValueOp(c.op)) return `${prefix}.${c.column} ${c.op}`;
  const vals = c.values.filter((v) => v !== "").join(", ") || "?";
  return isMultiValueOp(c.op) ? `${prefix}.${c.column} ${c.op} (${vals})` : `${prefix}.${c.column} ${c.op} ${vals}`;
}

const CARDINALITY_LABEL: Record<string, { label: string; reversed: string; hint: string }> = {
  many_to_one: { label: "多对一", reversed: "一对多", hint: "左表多条记录对应右表一条（最常见，如订单 → 客户）" },
  one_to_one: { label: "一对一", reversed: "一对一", hint: "两边都是唯一，如客户 ↔ 用户档案" },
  one_to_many: { label: "一对多", reversed: "多对一", hint: "左表一条对应右表多条" },
  many_to_many: { label: "多对多", reversed: "多对多", hint: "两边都可能多条，问数时容易重复计数，慎用" },
};

/**
 * 表详情右侧的「关联关系」卡片。
 *
 * 读取：按 tableId 拉取，一条边在两端的表详情里都会出现；
 * 写入：只有「多」端（左表就是当前表）可以编辑/删除，避免同一条关系被配两次。
 */
export function RelationsCard({
  objectId,
  objectName,
  datasourceId,
  columns,
  canWrite,
  canSyncFk,
  inRecall,
}: {
  objectId: string;
  objectName: string;
  datasourceId: string;
  columns: ColumnBrief[];
  canWrite: boolean;
  canSyncFk: boolean;
  inRecall: boolean;
}) {
  const toast = useToast();
  const [relations, setRelations] = useState<Relation[]>([]);
  const [tables, setTables] = useState<TableBrief[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [modal, setModal] = useState<null | { mode: "new" } | { mode: "edit"; rel: Relation }>(null);
  const [syncing, setSyncing] = useState(false);

  const tableById = useMemo(() => new Map(tables.map((t) => [t.id, t])), [tables]);

  const load = useCallback(async () => {
    try {
      const r = await api<{ relations: Relation[]; tables: TableBrief[] }>(`/api/semantic/relations?tableId=${objectId}`);
      setRelations(r.relations);
      setTables(r.tables);
    } catch (e) {
      toast.push({ kind: "error", title: "加载关联关系失败", description: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, [objectId, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    try {
      await fn();
      await load();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  // 只有左表（多端）才可维护；右端只读展示
  const editable = (r: Relation) => r.leftTableId === objectId;

  const enabledCount = relations.filter((r) => r.enabled).length;

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
            <Link2 className="h-4 w-4 text-slate-400" />
            关联关系
          </h2>
          <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
            问数跨表时，模型只按这里配置的路径 JOIN
          </p>
        </div>
        <span className="num shrink-0 text-[11.5px] text-slate-500">
          {enabledCount}/{relations.length}
        </span>
      </div>

      {!inRecall && (
        <div className="mx-3 mb-2 flex items-start gap-1.5 rounded-lg bg-amber-50 px-2.5 py-2 text-[11px] leading-relaxed text-amber-900 ring-1 ring-inset ring-amber-600/15">
          <Info className="mt-0.5 h-3 w-3 shrink-0" />
          <span>本表尚未纳入问数召回，关联关系暂不会影响问数结果。</span>
        </div>
      )}

      {loading ? (
        <p className="flex items-center gap-1.5 px-4 py-4 text-[12px] text-slate-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          加载中
        </p>
      ) : relations.length === 0 ? (
        <p className="px-4 py-4 text-[12px] leading-relaxed text-slate-400">
          还没有关联关系。源库里的物理外键会在扫描时自动同步过来，也可以手动新建。
        </p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {relations.map((r) => {
            const isLeft = r.leftTableId === objectId;
            const otherId = isLeft ? r.rightTableId : r.leftTableId;
            const other = tableById.get(otherId);
            const fromCol = formatCols(isLeft ? r.leftColumns : r.rightColumns);
            const toCol = formatCols(isLeft ? r.rightColumns : r.leftColumns);
            const card = CARDINALITY_LABEL[r.cardinality] ?? CARDINALITY_LABEL.many_to_one;
            /** 对端在别的库里：链接会跳到另一个数据源的元数据页，标出来免得点过去莫名其妙 */
            const crossDs = !!other && !!other.datasourceId && other.datasourceId !== datasourceId;
            return (
              <li key={r.id} className={cn("px-4 py-2.5", !r.enabled && "opacity-60")}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px]">
                      <span className="font-mono text-slate-500">{fromCol}</span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-slate-300" aria-hidden />
                      {other ? (
                        <Link
                          href={`/metadata/${other.datasourceId || (isLeft ? r.rightDatasourceId : r.leftDatasourceId)}?table=${other.id}`}
                          className="inline-flex items-center gap-1 font-medium text-slate-800 hover:text-brand-700"
                        >
                          {other.displayName && other.displayName !== other.name ? (
                            <>
                              {other.displayName}
                              <span className="font-mono text-[11px] text-slate-400">{other.name}</span>
                            </>
                          ) : (
                            <span className="font-mono">{other.name}</span>
                          )}
                        </Link>
                      ) : (
                        <span className="text-slate-400">表已删除</span>
                      )}
                      <span className="font-mono text-slate-400">.{toCol}</span>
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span className="badge-slate" title={card.hint}>
                        {isLeft ? card.label : card.reversed}
                      </span>
                      {r.joinType === "inner" && <span className="badge-slate">内连接</span>}
                      {crossDs && (
                        <span className="badge-slate" title={`对端表在数据源「${other.datasourceName}」`}>
                          跨库 · {other.datasourceName || "其他数据源"}
                        </span>
                      )}
                      {r.source === "foreign_key" ? (
                        <span className="badge-blue" title={r.constraintName ? `源库外键 ${r.constraintName}` : "源库外键"}>
                          <KeyRound className="h-3 w-3" />
                          外键同步
                        </span>
                      ) : (
                        <span className="badge-amber" title={r.createdBy ? `由 ${r.createdBy} 创建` : undefined}>
                          人工配置
                        </span>
                      )}
                      {!isLeft && <span className="text-[10.5px] text-slate-400">由对端维护</span>}
                      {!r.enabled && <span className="text-[10.5px] text-slate-400">已停用</span>}
                    </div>
                    <p
                      className="mt-1 truncate font-mono text-[10.5px] text-slate-400"
                      title={`ON 条件：${displayOn(r)}`}
                    >
                      ON：{displayOn(r)}
                    </p>
                  </div>
                  {canWrite && editable(r) && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Switch
                        checked={r.enabled}
                        onChange={(v) =>
                          void act(`toggle-${r.id}`, () =>
                            api("/api/semantic/relations", {
                              method: "POST",
                              body: JSON.stringify({ action: "toggle", id: r.id, enabled: v }),
                            }),
                          )
                        }
                        disabled={busy !== null}
                        ariaLabel={r.enabled ? "停用这条关联" : "启用这条关联"}
                      />
                      {r.source !== "foreign_key" && (
                        <button
                          type="button"
                          className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                          onClick={() => setModal({ mode: "edit", rel: r })}
                          title="编辑"
                          aria-label="编辑关联关系"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                        disabled={busy !== null}
                        onClick={() =>
                          void act(`del-${r.id}`, () =>
                            api("/api/semantic/relations", {
                              method: "POST",
                              body: JSON.stringify({ action: "delete", id: r.id }),
                            }),
                          )
                        }
                        title={r.source === "foreign_key" ? "删除后不会再被扫描自动加回" : "删除"}
                        aria-label="删除关联关系"
                      >
                        {r.source === "foreign_key" ? <Link2Off className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {canWrite && (
        <div className="flex flex-wrap gap-1.5 border-t border-slate-100 px-3 py-2.5">
          <button type="button" className="btn-secondary btn-sm" onClick={() => setModal({ mode: "new" })}>
            <Plus className="h-3.5 w-3.5" />
            新建关联
          </button>
          {canSyncFk && (
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={syncing}
              onClick={async () => {
                setSyncing(true);
                try {
                  const r = await api<{ created: number; disabled: number }>("/api/semantic/relations", {
                    method: "POST",
                    body: JSON.stringify({ action: "sync_fk", datasourceId }),
                  });
                  toast.push({ kind: "success", title: "已同步源库外键", description: `新增 ${r.created} 条，停用 ${r.disabled} 条` });
                  await load();
                } catch (e) {
                  toast.push({ kind: "error", title: "同步失败", description: (e as Error).message });
                } finally {
                  setSyncing(false);
                }
              }}
              title="重新读取源库的物理外键并同步"
            >
              {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              同步外键
            </button>
          )}
          <RelationModal
            open={modal !== null}
            mode={modal?.mode ?? "new"}
            rel={modal?.mode === "edit" ? modal.rel : undefined}
            objectId={objectId}
            objectName={objectName}
            datasourceId={datasourceId}
            columns={columns}
            onClose={() => setModal(null)}
            onSaved={() => {
              setModal(null);
              void load();
            }}
          />
        </div>
      )}
    </section>
  );
}

/** 新建 / 编辑关联关系 */
function RelationModal({
  open,
  mode,
  rel,
  objectId,
  objectName,
  datasourceId,
  columns,
  onClose,
  onSaved,
}: {
  open: boolean;
  mode: "new" | "edit";
  rel?: Relation;
  objectId: string;
  objectName: string;
  datasourceId: string;
  columns: ColumnBrief[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [rightTableId, setRightTableId] = useState("");
  const [leftColumns, setLeftColumns] = useState<string[]>([]);
  const [rightColumns, setRightColumns] = useState<string[]>([]);
  const [cardinality, setCardinality] = useState("many_to_one");
  const [conditions, setConditions] = useState<RelationCondition[]>([]);
  const [joinType, setJoinType] = useState("left");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  // 可选的「一」端表：同数据源、非当前表
  const [peerTables, setPeerTables] = useState<TableBrief[]>([]);
  const [peerColumns, setPeerColumns] = useState<{ name: string; dataType: string }[]>([]);
  const [loadingPeers, setLoadingPeers] = useState(false);
  const [suggestions, setSuggestions] = useState<
    { leftColumns: string[]; rightTableId: string; rightColumns: string[]; rightTableName: string; rightDisplayName: string; reason: string }[]
  >([]);
  const [discovering, setDiscovering] = useState(false);

  useEffect(() => {
    if (!open) return;
    setRightTableId(rel?.rightTableId ?? "");
    setLeftColumns(rel?.leftColumns ?? []);
    setRightColumns(rel?.rightColumns ?? []);
    setCardinality(rel?.cardinality ?? "many_to_one");
    setConditions(rel?.conditions ?? []);
    setJoinType(rel?.joinType ?? "left");
    setDescription(rel?.description ?? "");
    setSuggestions([]);
  }, [open, rel]);

  /**
   * 拉取候选对端表：**全部数据源**，不再限定同库。
   *
   * 跨库关联是合法的（物理 JOIN 不成立，靠「分别查询 + 工作区合并」实现，
   * 关联键由这条关系声明）。限定同库会让跨库关系根本配不出来。
   * 同名表要靠库名区分，所以选项里带上 datasourceName。
   */
  useEffect(() => {
    if (!open || mode === "edit") return;
    let alive = true;
    setLoadingPeers(true);
    api<{ id: string; datasourceId: string; datasourceName: string; schema: string; name: string; displayName: string; comment: string }[]>(
      `/api/lookup`,
    )
      .then((rows) => {
        if (!alive) return;
        setPeerTables(
          (rows ?? [])
            .filter((t) => t.id !== objectId)
            .map((t) => ({
              id: t.id,
              name: t.name,
              displayName: t.displayName,
              schema: t.schema,
              comment: t.comment,
              missing: false,
              datasourceId: t.datasourceId,
              datasourceName: t.datasourceName,
            })),
        );
      })
      .catch(() => alive && setPeerTables([]))
      .finally(() => alive && setLoadingPeers(false));
    return () => {
      alive = false;
    };
  }, [open, mode, objectId, datasourceId]);

  // 对端字段（新建选了对端表 / 编辑模式已有对端表时都要加载，条件里要选对端列）
  useEffect(() => {
    if (!rightTableId) {
      setPeerColumns([]);
      return;
    }
    let alive = true;
    api<{ name: string; dataType: string }[]>(`/api/lookup?objectId=${rightTableId}`)
      .then((rows) => alive && setPeerColumns(rows ?? []))
      .catch(() => alive && setPeerColumns([]));
    return () => {
      alive = false;
    };
  }, [rightTableId]);

  async function discover() {
    setDiscovering(true);
    try {
      const r = await api<{ suggestions: typeof suggestions }>("/api/semantic/relations", {
        method: "POST",
        body: JSON.stringify({ action: "discover", tableId: objectId }),
      });
      setSuggestions(r.suggestions ?? []);
      if ((r.suggestions ?? []).length === 0) {
        toast.push({ kind: "info", title: "没有可推荐的关联", description: "本表的字段名里没有能对应到其他表的 xxx_id" });
      }
    } catch (e) {
      toast.push({ kind: "error", title: "推荐失败", description: (e as Error).message });
    } finally {
      setDiscovering(false);
    }
  }

  async function save() {
    if (!rightTableId || leftColumns.length === 0 || rightColumns.length === 0) {
      toast.push({ kind: "warning", title: "请选择完整的两端字段" });
      return;
    }
    if (leftColumns.length !== rightColumns.length) {
      toast.push({
        kind: "warning",
        title: "两端列数必须相等",
        description: `本表选了 ${leftColumns.length} 列，对端选了 ${rightColumns.length} 列；按下标配对，数量必须一致`,
      });
      return;
    }
    setSaving(true);
    try {
      if (mode === "edit" && rel) {
        await api("/api/semantic/relations", {
          method: "POST",
          body: JSON.stringify({ action: "update", id: rel.id, cardinality, joinType, description, conditions }),
        });
        toast.push({ kind: "success", title: "已保存关联关系" });
      } else {
        await api("/api/semantic/relations", {
          method: "POST",
          body: JSON.stringify({
            action: "create",
            leftTableId: objectId,
            leftColumns,
            rightTableId,
            rightColumns,
            cardinality,
            joinType,
            description,
            conditions,
          }),
        });
        toast.push({ kind: "success", title: "已新建关联关系" });
      }
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  /**
   * 当前选中的对端表是否与本表**不在同一个库**。
   *
   * 跨库不是错误，但语义不同，必须在 UI 上说清楚，否则用户会以为
   * 自己配的是一条普通 JOIN：
   *   - 物理 JOIN 不成立（PG 连不到 MySQL）
   *   - 问数时靠「分别查询 + 工作区合并」实现
   *   - 关联键是治理事实，模型按它校验；基数错了结果会静默翻倍
   */
  const crossSelected = (() => {
    if (!rightTableId) return null;
    const t = peerTables.find((x) => x.id === rightTableId);
    if (!t || t.datasourceId === datasourceId) return null;
    return t;
  })();

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={mode === "edit" ? "编辑关联关系" : "新建关联关系"}
      description={
        mode === "edit"
          ? "字段与方向不可改，如需调整请删除后重建"
          : "左表是「多」端，右表是「一」端；问数时会按这个方向 JOIN"
      }
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            保存
          </button>
        </>
      }
    >
      {mode === "edit" && rel ? (
        <div className="space-y-3">
          <div className="rounded-lg bg-slate-50 px-3 py-2 font-mono text-[12px] text-slate-700">
            {objectName}.{formatCols(rel.leftColumns)} <ArrowRight className="inline h-3 w-3" aria-hidden /> {formatCols(rel.rightColumns)}
          </div>
          <Field label="基数" hint={CARDINALITY_LABEL[cardinality]?.hint}>
            <Select
              value={cardinality}
              onChange={setCardinality}
              options={Object.entries(CARDINALITY_LABEL).map(([v, x]) => ({ value: v, label: x.label, hint: x.hint }))}
            />
          </Field>
          <Field label="连接方式">
            <Select
              value={joinType}
              onChange={setJoinType}
              options={[
                { value: "left", label: "左连接（LEFT JOIN）", hint: "保留左表全部记录，推荐" },
                { value: "inner", label: "内连接（INNER JOIN）", hint: "只保留两边都能匹配的记录" },
              ]}
            />
          </Field>
          <ConditionsEditor
            conditions={conditions}
            setConditions={setConditions}
            leftColumns={columns}
            rightColumns={peerColumns}
          />
          <Field label="说明">
            <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="这条关联的业务含义（可选）" />
          </Field>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2">
            <div className="flex items-center gap-1.5 text-[12px] text-slate-600">
              <ArrowLeft className="h-3 w-3" aria-hidden />
              左表（多端）
              <span className="font-mono font-medium text-slate-800">{objectName}</span>
            </div>
            <button type="button" className="btn-secondary btn-sm" onClick={discover} disabled={discovering}>
              {discovering ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
              按命名推荐
            </button>
          </div>

          {suggestions.length > 0 && (
            <div className="rounded-lg border border-brand-100 bg-brand-50/40 p-2">
              <p className="mb-1 text-[11.5px] font-medium text-brand-800">推荐 {suggestions.length} 条，点击填入</p>
              <ul className="space-y-1">
                {suggestions.map((s, i) => (
                  <li key={i}>
                    <button
                      type="button"
                      className="w-full rounded-md bg-white px-2 py-1.5 text-left text-[11.5px] text-slate-700 ring-1 ring-inset ring-slate-200 hover:ring-brand-400"
                      onClick={() => {
                        setLeftColumns(s.leftColumns);
                        setRightTableId(s.rightTableId);
                        setRightColumns(s.rightColumns);
                      }}
                    >
                      <span className="font-mono">{formatCols(s.leftColumns)}</span>
                      <span className="text-slate-300"> → </span>
                      <span className="font-mono">
                        {s.rightTableName}.{formatCols(s.rightColumns)}
                      </span>
                      <span className="ml-1 text-slate-400">{s.reason.replace(/（按命名推断）$/, "")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <Field label="本表字段（多端）" required hint="按下标配对，勾选顺序即配对顺序；复合键请让两端顺序保持一致">
            <MultiSelect
              value={leftColumns}
              onChange={setLeftColumns}
              searchable
              placeholder="选择本表用于关联的字段（可多选）"
              options={columns.map((c) => ({
                value: c.name,
                label: c.name,
                hint: [c.isPk ? "主键" : "", c.dataType, c.displayName || c.comment].filter(Boolean).join(" · "),
              }))}
            />
          </Field>

          <Field label="对端表（一端）" required hint={loadingPeers ? "加载中…" : undefined}>
            <Select
              value={rightTableId}
              onChange={(v) => {
                setRightTableId(v);
                setRightColumns([]);
              }}
              searchable
              placeholder="选择要关联的表"
              options={peerTables.map((t) => {
                const cross = t.datasourceId !== datasourceId;
                const base = t.displayName && t.displayName !== t.name ? `${t.displayName}（${t.name}）` : t.name;
                return {
                  value: t.id,
                  // 跨库时把库名带进 label：两个库都可能有 orders，光看表名分不出来
                  label: cross ? `${base} · ${t.datasourceName}` : base,
                  hint: cross ? `跨库 · ${t.schema}` : t.schema,
                };
              })}
            />
          </Field>

          {crossSelected && (
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] leading-relaxed text-amber-900">
              <p className="font-medium">这是一条**跨库**关联（{crossSelected.datasourceName}）</p>
              <p className="mt-1 text-amber-800">
                跨库无法在一条 SQL 里直接 JOIN。问数时会在各自库里先聚合、再把结果放到工作区合并；
                这条关系的作用是**声明关联键是治理事实**，模型合并时按它校验。
              </p>
              <p className="mt-1 text-amber-800">
                基数务必选对：跨库合并没有物理约束兜底，把一对多当成一对一，结果会静默翻倍。
              </p>
            </div>
          )}

          <Field
            label="对端字段（一端）"
            required
            hint={
              leftColumns.length > 0
                ? `需要选 ${leftColumns.length} 列，与本表逐位配对`
                : "先选本表字段，这里会提示需要配几列"
            }
          >
            <MultiSelect
              value={rightColumns}
              onChange={setRightColumns}
              searchable
              disabled={!rightTableId}
              placeholder="选择被关联的字段（可多选）"
              options={peerColumns.map((c) => ({
                value: c.name,
                label: c.name,
                hint: c.dataType,
              }))}
            />
          </Field>

          {/*
            配对预览。
            操作者必然是**一列一列**选出来的：先选本表 2 列，再去点对端的第 1 列、第 2 列，
            中间一定会出现「2 对 1」——那是正常过程，不是错误。

            所以这里不用告警样式，只把**当前已配好的列对**照实列出来，
            让人看到「我刚选的对端列，配的是本表哪一列」。
            配对不完整是保存时才需要拦截的事（两端列数最终必须相等）。
          */}
          {(leftColumns.length > 0 || rightColumns.length > 0) && (
            <div
              className={cn(
                "rounded-lg px-3 py-2 text-[11.5px] leading-relaxed ring-1 ring-inset",
                isPairingComplete(leftColumns, rightColumns)
                  ? "bg-slate-50 text-slate-700 ring-slate-200"
                  : "bg-slate-50/60 text-slate-500 ring-slate-200",
              )}
            >
              <p className="mb-1 font-medium">
                {isPairingComplete(leftColumns, rightColumns)
                  ? "JOIN 条件"
                  : `配对中：本表 ${leftColumns.length} 列 ↔ 对端 ${rightColumns.length} 列`}
              </p>
              <p className="break-all font-mono">
                {currentlyPaired(leftColumns, rightColumns) || (
                  <span className="text-slate-400">先选的配先选的，继续在对端选对应的列</span>
                )}
              </p>
            </div>
          )}

          <ConditionsEditor
            conditions={conditions}
            setConditions={setConditions}
            leftColumns={columns}
            rightColumns={peerColumns}
          />


          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="基数" hint={CARDINALITY_LABEL[cardinality]?.hint}>
              <Select
                value={cardinality}
                onChange={setCardinality}
                options={Object.entries(CARDINALITY_LABEL).map(([v, x]) => ({ value: v, label: x.label, hint: x.hint }))}
              />
            </Field>
            <Field label="连接方式">
              <Select
                value={joinType}
                onChange={setJoinType}
                options={[
                  { value: "left", label: "左连接", hint: "保留左表全部记录" },
                  { value: "inner", label: "内连接", hint: "只保留能匹配的记录" },
                ]}
              />
            </Field>
          </div>

          <Field label="说明">
            <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="这条关联的业务含义（可选）" />
          </Field>
        </div>
      )}
    </Modal>
  );
}

/** 关联附加条件编辑器（新建与编辑共用） */
function ConditionsEditor({
  conditions,
  setConditions,
  leftColumns,
  rightColumns,
}: {
  conditions: RelationCondition[];
  setConditions: React.Dispatch<React.SetStateAction<RelationCondition[]>>;
  leftColumns: ColumnBrief[];
  rightColumns: { name: string; dataType: string }[];
}) {
  return (
    <div className="rounded-lg border border-slate-200 p-2.5">
      {/* 附加条件会写进 JOIN 的 ON，如 AND customers.status = 1 */}
            <div className="mb-1.5 flex items-start justify-between gap-2">
              <div>
                <p className="text-[12.5px] font-medium text-slate-700">关联附加条件（可选）</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                  会写进 JOIN 的 ON，例如关联只保留 status = 1 的记录。不能写自由 SQL。
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary btn-sm shrink-0"
                onClick={() =>
                  setConditions((prev) => [
                    ...prev,
                    { side: "RIGHT", column: "", op: "=", values: [""] },
                  ])
                }
              >
                <Plus className="h-3.5 w-3.5" />
                添加条件
              </button>
            </div>

      {conditions.length === 0 ? (
              <p className="py-1 text-[11.5px] text-slate-400">没有附加条件，JOIN 只按上面的列配对。</p>
      ) : (
        <ul className="space-y-2">
                {conditions.map((c, i) => {
                  const sideCols = c.side === "LEFT" ? leftColumns : rightColumns;
                  const patch = (p: Partial<RelationCondition>) =>
                    setConditions((prev) => prev.map((x, j) => (j === i ? { ...x, ...p } : x)));
                  return (
                    <li key={i} className="rounded-md bg-slate-50 p-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="w-[92px]">
                          <Select
                            value={c.side}
                            onChange={(v) =>
                              // 换端要清空列和值，避免残留不属于该端的字段
                              patch({ side: v as "LEFT" | "RIGHT", column: "", values: [] })
                            }
                            options={[
                              { value: "RIGHT", label: "对端表" },
                              { value: "LEFT", label: "本表" },
                            ]}
                          />
                        </div>
                        <div className="min-w-[110px] flex-1">
                          <Select
                            value={c.column || null}
                            onChange={(v) => patch({ column: v })}
                            searchable
                            placeholder="选字段"
                            options={sideCols.map((x) => ({ value: x.name, label: x.name, hint: x.dataType }))}
                          />
                        </div>
                        <div className="w-[110px]">
                          <Select
                            value={c.op}
                            onChange={(v) => {
                              const op = v as ConditionOp;
                              // 换成不需要值的操作符时清空值
                              patch({ op, values: isNoValueOp(op) ? [] : c.values.length ? c.values : [""] });
                            }}
                            options={CONDITION_OPS.map((op) => ({ value: op, label: op }))}
                          />
                        </div>
                        {!isNoValueOp(c.op) && (
                          <input
                            className="input h-9 min-w-[100px] flex-1 font-mono text-[12.5px]"
                            value={c.values.join(",")}
                            onChange={(e) =>
                              patch({
                                values: isMultiValueOp(c.op)
                                  ? e.target.value.split(",").map((v) => v.trim())
                                  : [e.target.value],
                              })
                            }
                            placeholder={isMultiValueOp(c.op) ? "值1,值2" : "值"}
                            aria-label={`条件 ${i + 1} 的值`}
                          />
                        )}
                        <button
                          type="button"
                          className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                          onClick={() => setConditions((prev) => prev.filter((_, j) => j !== i))}
                          aria-label="删除条件"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <p className="mt-1 pl-0.5 font-mono text-[10.5px] text-slate-400">
                        {c.column ? conditionPreview(c) : "选择字段后生成条件"}
                      </p>
                    </li>
                  );
        })}
      </ul>
      )}
    </div>
  );
}
