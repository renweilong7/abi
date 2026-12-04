"use client";

/**
 * 维度退化（lookup）声明卡片
 *
 * ## 为什么是独立卡片，而不是关联关系里的一个开关
 *
 * 退化会让引擎在**用户没声明的情况下自动改变 SQL**：多 JOIN 一张表、多带出列。
 * 这是很强的承诺，必须由治理人员**有意识地**做出。
 * 如果把它做成「新建关联」时顺手可勾的选项，很容易被误配。
 *
 * 所以这里遵循两条规则：
 *   1. 列出的选项都是**已存在的关联关系**（先把 JOIN 配好，再来声明退化）
 *   2. 声明需要单独一次「声明为维度退化」操作，并显式选择展示列
 *
 * 背景：lookup（维度退化）的设计意图已失效，原设计稿不在仓库内；以 `src/server/graph/lookup.ts` 的三条约束为准。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, Loader2, Sparkles, Undo2, Info } from "lucide-react";
import { MultiSelect } from "@/components/ui/select";
import { Modal } from "@/components/ui/modal";
import { api, useToast } from "@/components/ui/toast";
import { Field } from "@/components/ui/primitives";
import { formatCols } from "@/server/govern/relation-cols";
import type { Relation } from "./relations-card";

type TableBrief = { id: string; name: string; displayName: string; schema: string; comment: string; missing: boolean };

/** 右表的列（供选择展示列） */
type ColBrief = { name: string; displayName: string; dataType: string; enabled: boolean };

const CARDINALITY_LABEL: Record<string, string> = {
  many_to_one: "多 → 一",
  one_to_one: "一对一",
  one_to_many: "一 → 多",
  many_to_many: "多对多",
};

/** 只有「多→一 / 一对一」方向才能做退化，否则 JOIN 会放大行数 */
const lookbackable = (r: Relation) => r.cardinality === "many_to_one" || r.cardinality === "one_to_one";

export function LookupCard({
  objectId,
  datasourceId,
  canWrite,
}: {
  objectId: string;
  datasourceId: string;
  canWrite: boolean;
}) {
  const toast = useToast();
  const [relations, setRelations] = useState<Relation[]>([]);
  const [tables, setTables] = useState<TableBrief[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [modal, setModal] = useState<{ rel: Relation; columns: ColBrief[] } | null>(null);
  const [picked, setPicked] = useState<string[]>([]);

  const tableById = useMemo(() => new Map(tables.map((t) => [t.id, t])), [tables]);
  const nameOf = (id: string) => {
    const t = tableById.get(id);
    return t ? `${t.schema ? `${t.schema}.` : ""}${t.name}` : id;
  };

  const load = useCallback(async () => {
    try {
      const r = await api<{ relations: Relation[]; tables: TableBrief[] }>(`/api/semantic/relations?tableId=${objectId}`);
      setRelations(r.relations);
      setTables(r.tables);
    } catch (e) {
      toast.push({ kind: "error", title: "加载维度退化失败", description: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, [objectId, toast]);

  useEffect(() => { void load(); }, [load]);

  /**
   * 已声明的退化（引擎会自动展开的那些），按当前表在边上的位置拆开：
   *
   *   - leftTableId === 当前表：当前表是「多」端 —— 引擎读的是 `leftTableId.leftColumns`，
   *                             只有这条才真正由本页的配置驱动，可撤销
   *   - leftTableId !== 当前表：当前表是「一」端 —— 声明是**对端**做的，本页只做只读展示
   *
   * 不拆开的后果（实测）：B 端会把「A.x → B」当作 B 自己的退化来渲染，
   * 文案变成「B 带出 A 的列」，看起来像本页配错了方向。
   */
  const declared = relations.filter((r) => r.role === "lookup" && r.leftTableId === objectId);
  const declaredIncoming = relations.filter((r) => r.role === "lookup" && r.leftTableId !== objectId);
  /**
   * 还可以声明为退化的：未声明、方向正确、已启用，且**当前表是「多」端**。
   *
   * 最后一条是硬条件：退化的方向由关联本身的 left/right 决定，不看当前页是哪张表。
   * 少了它，站在 B 页也能对「A.x → B」这条边走声明流程（取列取的是 A 的列），
   * 写回的却是「A.x → B 带出 A 的列」，必然被引擎判为列不存在。
   */
  const candidates = relations.filter(
    (r) => r.role !== "lookup" && r.enabled && lookbackable(r) && r.leftTableId === objectId,
  );

  async function openDeclare(rel: Relation) {
    setBusy(rel.id);
    setPicked([]);
    try {
      // 展示列永远来自退化的「一」端，也就是 edge 的右表 —— 不管当前打开的是哪张表的页面。
      // 只列「已启用」的列：禁用列不会被引擎采用，列出来只会误导。
      const r = await api<{ columns: { name: string; displayName: string; dataType: string; enabled: boolean }[] }>(
        `/api/catalog/${rel.rightTableId}`,
      );
      setModal({
        rel,
        columns: (r.columns ?? [])
          .filter((c) => c.enabled)
          .map((c) => ({ name: c.name, displayName: c.displayName, dataType: c.dataType, enabled: true })),
      });
    } catch (e) {
      toast.push({ kind: "error", title: "读取目标表列失败", description: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function submitDeclare() {
    if (!modal) return;
    if (picked.length === 0) {
      toast.push({ kind: "error", title: "请选择至少一个展示列" });
      return;
    }
    setBusy(modal.rel.id);
    try {
      await api("/api/semantic/relations", {
        method: "POST",
        // tableId 让后端校验「确实是从多端表发起的声明」
        body: JSON.stringify({ action: "declare_lookup", id: modal.rel.id, tableId: objectId, displayColumns: picked }),
      });
      toast.push({
        kind: "success",
        title: "已声明维度退化",
        description: `查询用到 ${nameOf(modal.rel.leftTableId)}.${formatCols(modal.rel.leftColumns)} 时，会自动带出 ${picked.join("、")}`,
      });
      setModal(null);
      await load();
    } catch (e) {
      toast.push({ kind: "error", title: "声明失败", description: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function revoke(rel: Relation) {
    setBusy(rel.id);
    try {
      await api("/api/semantic/relations", {
        method: "POST",
        body: JSON.stringify({ action: "revoke_lookup", id: rel.id }),
      });
      toast.push({ kind: "info", title: "已撤销维度退化", description: "关联关系本身保留" });
      await load();
    } catch (e) {
      toast.push({ kind: "error", title: "撤销失败", description: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-slate-800">
            <Sparkles className="h-3.5 w-3.5 text-violet-500" />
            维度退化
            {declared.length > 0 && <span className="badge-violet">{declared.length} 条已声明</span>}
            {declared.length === 0 && declaredIncoming.length > 0 && (
              <span className="badge-slate">{declaredIncoming.length} 条被引用</span>
            )}
          </h3>
          <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">
            把「编码列」翻译成可读名称。声明后，查询用到该列时引擎会<b>自动</b>关联目标表并带出你选的列。
          </p>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-4 text-[12px] text-slate-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> 加载中…
        </div>
      ) : (
        <>
          {/* ---- 已声明的退化 ---- */}
          {declared.length > 0 && (
            <div className="mb-4 space-y-2">
              {declared.map((r) => (
                <div key={r.id} className="rounded-lg border border-violet-200 bg-violet-50/50 p-2.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                    <span className="font-mono text-slate-700">{nameOf(r.leftTableId)}.{formatCols(r.leftColumns)}</span>
                    <ArrowRight className="h-3 w-3 text-violet-400" />
                    <span className="font-mono text-slate-700">{nameOf(r.rightTableId)}</span>
                    <span className="rounded bg-violet-600 px-1.5 py-0.5 text-[10px] font-medium text-white">自动展开</span>
                    {!r.enabled && <span className="badge-slate">已停用（不生效）</span>}
                  </div>
                  <div className="mt-1.5 text-[11.5px] text-slate-600">
                    带出列：
                    {(r.displayColumns ?? []).length
                      ? (r.displayColumns ?? []).map((c) => (
                          <code key={c} className="mr-1 rounded bg-white px-1 py-0.5 font-mono text-[11px]">
                            {`${nameOf(r.rightTableId)}_${c}`}
                          </code>
                        ))
                      : "—"}
                  </div>
                  {canWrite && (
                    <div className="mt-2">
                      <button
                        className="btn-ghost text-[11.5px] text-rose-600 hover:bg-rose-50"
                        disabled={busy === r.id}
                        onClick={() => revoke(r)}
                      >
                        {busy === r.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
                        撤销声明
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* ---- 被别的表引为维度退化（本表是「一」端，只读） ---- */}
          {declaredIncoming.length > 0 && (
            <div className="mb-4 space-y-2">
              {declaredIncoming.map((r) => (
                <div key={r.id} className="rounded-lg border border-slate-200 bg-slate-50/60 p-2.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                    <span className="rounded bg-slate-500 px-1.5 py-0.5 text-[10px] font-medium text-white">被引用</span>
                    <span className="font-mono text-slate-700">{nameOf(r.leftTableId)}.{formatCols(r.leftColumns)}</span>
                    <ArrowRight className="h-3 w-3 text-slate-400" />
                    <span className="font-mono text-slate-700">{nameOf(r.rightTableId)}.{formatCols(r.rightColumns)}</span>
                    {!r.enabled && <span className="badge-slate">已停用（不生效）</span>}
                  </div>
                  <div className="mt-1.5 text-[11.5px] text-slate-600">
                    {nameOf(r.leftTableId)} 用到上面这列时会自动 JOIN 本表，带出：
                    {(r.displayColumns ?? []).length
                      ? (r.displayColumns ?? []).map((c) => (
                          <code key={c} className="mr-1 rounded bg-white px-1 py-0.5 font-mono text-[11px]">
                            {c}
                          </code>
                        ))
                      : "—"}
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">
                    声明由「{nameOf(r.leftTableId)}」维护，请到那张表的「维度退化」里撤销或修改。
                  </p>
                </div>
              ))}
            </div>
          )}

          {/* ---- 可声明的候选 ---- */}
          {candidates.length > 0 ? (
            <div>
              <p className="mb-1.5 text-[11.5px] font-medium text-slate-600">可声明为维度退化的关联</p>
              <div className="space-y-1.5">
                {candidates.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center gap-2 rounded border border-slate-200 px-2.5 py-1.5">
                    <span className="font-mono text-[11.5px] text-slate-700">{nameOf(r.leftTableId)}.{formatCols(r.leftColumns)}</span>
                    <ArrowRight className="h-3 w-3 text-slate-300" />
                    <span className="font-mono text-[11.5px] text-slate-700">{nameOf(r.rightTableId)}</span>
                    <span className="badge-slate">{CARDINALITY_LABEL[r.cardinality] ?? r.cardinality}</span>
                    {canWrite && (
                      <button
                        className="btn-ghost ml-auto text-[11.5px] text-violet-700 hover:bg-violet-50"
                        disabled={busy === r.id}
                        onClick={() => openDeclare(r)}
                      >
                        {busy === r.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                        声明为维度退化
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            declared.length === 0 &&
            declaredIncoming.length === 0 && (
              <p className="rounded bg-slate-50 px-2.5 py-2 text-[11.5px] text-slate-500">
                还没有可声明的关联。请先在「关联关系」里建好「多 → 一」方向的关联，再回到这里声明退化。
              </p>
            )
          )}

          {relations.some((r) => r.enabled && !lookbackable(r) && r.role !== "lookup" && r.leftTableId === objectId) && (
            <p className="mt-2 flex items-start gap-1 text-[11px] text-amber-700">
              <Info className="mt-0.5 h-3 w-3 shrink-0" />
              部分关联因方向为「一 → 多」而不可声明：退化必须走「多 → 一」，否则会放大查询行数。
            </p>
          )}
        </>
      )}

      {/* ---- 声明弹窗 ---- */}
      {modal && (
        <Modal
          open
          title="声明为维度退化"
          onClose={() => setModal(null)}
          footer={
            <>
              <button className="btn-ghost" onClick={() => setModal(null)}>取消</button>
              <button className="btn-primary" disabled={busy === modal.rel.id || picked.length === 0} onClick={submitDeclare}>
                {busy === modal.rel.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                确认声明
              </button>
            </>
          }
        >
          <div className="space-y-3">
            <div className="rounded bg-slate-50 px-2.5 py-2 text-[12px]">
              <div className="font-mono text-slate-700">
                <span className="font-semibold">{nameOf(modal.rel.leftTableId)}</span>.{formatCols(modal.rel.leftColumns)}
                <ArrowRight className="mx-1 inline h-3 w-3 text-slate-400" />
                {nameOf(modal.rel.rightTableId)}.{formatCols(modal.rel.rightColumns)}
              </div>
              <p className="mt-1 text-[11px] text-slate-500">左侧为「多」端，是这条退化的触发方</p>
            </div>

            <Field
              label="要自动带出的展示列"
              hint={`从「${nameOf(modal.rel.rightTableId)}」中选择。声明后，任何查询用到 ${nameOf(modal.rel.leftTableId)} 上的 ${formatCols(modal.rel.leftColumns)} 列时，会自动 JOIN「${nameOf(modal.rel.rightTableId)}」并带出这些列。`}
            >
              <MultiSelect
                value={picked}
                onChange={setPicked}
                placeholder="选择展示列"
                searchable
                options={modal.columns.map((c) => ({
                  value: c.name,
                  label: c.displayName && c.displayName !== c.name ? `${c.displayName}（${c.name}）` : c.name,
                }))}
              />
            </Field>

            <div className="rounded border border-violet-200 bg-violet-50/60 px-2.5 py-2 text-[11.5px] leading-relaxed text-violet-900">
              <b>声明后立即生效：</b>引擎在该列被用到时会自动关联右表并带出所选列；
              带出的列名统一为「表名_列名」。你可以随时撤销，关联关系本身不受影响。
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
