"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus, Search, BookMarked, Pencil, Trash2, Loader2, Save, Link2, Info } from "lucide-react";
import { PageHeader, EmptyState, Badge } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";

type Status = "draft" | "approved" | "deprecated";
type Binding = { datasourceId: string; object: string; column: string; datasourceName?: string; objectId?: string | null };
type Item = {
  id: string;
  term: string;
  synonyms: string[];
  definition: string;
  domain: string;
  owner: string;
  status: Status;
  /** 预留：术语绑定（知识层落地后启用）。界面不再编辑，保存时原样回传，避免误清空 */
  bindings?: Binding[];
};

const STATUS: Record<Status, { label: string; tone: "green" | "slate" | "amber" }> = {
  approved: { label: "已发布", tone: "green" },
  draft: { label: "草稿", tone: "slate" },
  deprecated: { label: "已废弃", tone: "amber" },
};

type FormState = {
  term: string;
  synonyms: string;
  definition: string;
  domain: string;
  status: Status;
  /** 预留：绑定（界面已不编辑，仅用于原样回传已有值） */
  bindings?: Binding[];
};

const EMPTY: FormState = {
  term: "",
  synonyms: "",
  definition: "",
  domain: "",
  status: "draft",
};

export function GlossaryPage({
  items,
  tables,
  canWrite,
}: {
  items: Item[];
  tables: { key: string; name: string; displayName: string; datasourceId: string; datasourceName: string }[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [editing, setEditing] = useState<Item | null>(null);
  const [creating, setCreating] = useState(false);

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return items.filter((i) => {
      if (status !== "all" && i.status !== status) return false;
      if (!kw) return true;
      return (
        i.term.toLowerCase().includes(kw) ||
        i.definition.toLowerCase().includes(kw) ||
        i.synonyms.some((s) => s.toLowerCase().includes(kw)) ||
        (i.bindings ?? []).some((b) => b.object.toLowerCase().includes(kw))
      );
    });
  }, [items, q, status]);

  async function remove(i: Item) {
    if (!confirm(`删除术语「${i.term}」？`)) return;
    try {
      await api(`/api/glossary?id=${i.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <div>
      <PageHeader
        title="业务术语"
        description="解释业务黑话与跨表规则（例如“履约”“SKU 指什么”）。需要计算口径的，请到「指标中心」建指标；需要对字段取值做限定的，请到「元数据配置」配字段取值约束。"
        actions={
          canWrite && (
            <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" />
              新增术语
            </button>
          )
        }
      />

      <div className="mb-3 flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input className="input input-icon" placeholder="搜索术语、别名或定义" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索术语" />
        </div>
        <Select
          width="w-[150px]"
          value={status}
          onChange={setStatus}
          options={[
            { value: "all", label: "全部状态" },
            { value: "approved", label: "已发布" },
            { value: "draft", label: "草稿" },
            { value: "deprecated", label: "已废弃" },
          ]}
          ariaLabel="按状态筛选"
        />
      </div>

      {items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<BookMarked className="h-5 w-5" />}
            title="还没有业务术语"
            description="这里只放“解释”，不放计算。可算的请建指标，可按取值筛选的请配字段取值约束。"
            action={canWrite && <button type="button" className="btn-primary" onClick={() => setCreating(true)}>新增术语</button>}
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((i) => {
            const st = STATUS[i.status];
            return (
              <article key={i.id} className="card flex flex-col p-4 transition-shadow hover:shadow-pop">
                <div className="flex items-start justify-between gap-2">
                  <h2 className="text-[15px] font-semibold text-slate-900">{i.term}</h2>
                  <Badge tone={st.tone}>{st.label}</Badge>
                </div>
                {i.synonyms.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {i.synonyms.map((s) => (
                      <span key={s} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
                        {s}
                      </span>
                    ))}
                  </div>
                )}
                <p className="mt-2 line-clamp-3 flex-1 text-[12.5px] leading-relaxed text-slate-600">{i.definition || "（未填写定义）"}</p>
                <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5">
                  <span className="text-[11.5px] text-slate-400">
                    {i.domain || "未分类"} · {i.owner || "未署名"}
                  </span>
                  {canWrite && (
                    <div className="flex items-center gap-1">
                      <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setEditing(i)} aria-label="编辑">
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50" onClick={() => remove(i)} aria-label="删除">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
          {filtered.length === 0 && (
            <div className="card md:col-span-2 xl:col-span-3">
              <EmptyState icon={<Search className="h-5 w-5" />} title="没有匹配的术语" />
            </div>
          )}
        </div>
      )}

      <div className="mt-4 flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50/60 px-3.5 py-2.5 text-[12px] leading-relaxed text-blue-900">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
        <span>
          <strong className="font-semibold">放这里之前先判断：</strong>
          「销售额」「退货率」「客单价」这类能算出数的，属于<strong className="font-semibold">指标</strong>；
          「已支付」「华东」这类限定字段取值的，属于<strong className="font-semibold">字段取值约束</strong>；
          只有解释不清楚的<strong className="font-semibold">业务黑话和跨表规则</strong>才放这里。
        </span>
      </div>

      <TermModal
        open={creating || Boolean(editing)}
        item={editing}
        tables={tables}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
        onSaved={() => {
          setCreating(false);
          setEditing(null);
          router.refresh();
        }}
      />
    </div>
  );
}

function TermModal({
  open,
  item,
  tables,
  onClose,
  onSaved,
}: {
  open: boolean;
  item: Item | null;
  tables: { key: string; name: string; displayName: string; datasourceId: string; datasourceName: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      item
        ? {
            term: item.term,
            synonyms: item.synonyms.join("，"),
            definition: item.definition,
            domain: item.domain,
            status: item.status,
            bindings: item.bindings?.map(({ datasourceId, object, column }) => ({ datasourceId, object, column })),
          }
        : EMPTY,
    );
  }, [open, item]);

  async function save() {
    setSaving(true);
    const payload = {
      term: form.term,
      synonyms: form.synonyms.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean),
      definition: form.definition,
      domain: form.domain,
      status: form.status,
      // 预留字段：界面已不编辑绑定，原样回传已有值；新建时为空
      ...(form.bindings !== undefined && item ? { bindings: form.bindings } : {}),
    };
    try {
      if (item) await api("/api/glossary", { method: "PATCH", body: JSON.stringify({ id: item.id, ...payload }) });
      else await api("/api/glossary", { method: "POST", body: JSON.stringify(payload) });
      toast.push({ kind: "success", title: item ? "术语已更新" : "术语已创建" });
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
      title={item ? `编辑术语 · ${item.term}` : "新增业务术语"}
      description="别名越齐全，问数时的召回越准确。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.term.trim()}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="术语" required>
          <input className="input" value={form.term} onChange={(e) => setForm({ ...form, term: e.target.value })} placeholder="例如：销售额" />
        </Field>
        <Field label="别名" hint="用逗号分隔，例如：营收，GMV">
          <input className="input" value={form.synonyms} onChange={(e) => setForm({ ...form, synonyms: e.target.value })} />
        </Field>
        <Field label="定义" className="sm:col-span-2" hint="只写“这是什么”。计算口径请建指标，取值限定请配字段取值约束——写在定义里的口径不会被执行。">
          <textarea
            className="textarea"
            rows={3}
            value={form.definition}
            onChange={(e) => setForm({ ...form, definition: e.target.value })}
            placeholder="例如：履约指商家发货到买家签收的完整过程；SKU 是最小库存单位"
          />
        </Field>
        <Field label="业务域">
          <input className="input" value={form.domain} onChange={(e) => setForm({ ...form, domain: e.target.value })} />
        </Field>
        <Field label="状态">
          <Select
            value={form.status}
            onChange={(v) => setForm({ ...form, status: v as Status })}
            options={[
              { value: "draft", label: "草稿" },
              { value: "approved", label: "已发布" },
              { value: "deprecated", label: "已废弃" },
            ]}
          />
        </Field>
      </div>
    </Modal>
  );
}
