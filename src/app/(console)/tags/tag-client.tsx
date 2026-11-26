"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus, Pencil, Trash2, Loader2, Save, Tag as TagIcon, Info } from "lucide-react";
import { PageHeader, EmptyState } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";

export type TagRow = {
  id: string;
  key: string;
  name: string;
  domain: string;
  description: string;
  enabled: boolean;
  sortOrder: number;
  usedBy: number;
};

/**
 * 标签管理（字段标签词表）
 *
 * 关键概念：**标签是载体，"业务域"是标签上的一个属性**——不是把业务域编码进 key。
 * 这样同一业务域下可以有多个细分标签，后续新增标签属性也不需要改 key 规则。
 *
 * 边界：标签只能人工维护；表级业务域由字段标签的 domain **单向推导**（列 → 表），
 * 这张词表只决定"有哪些标签可选"，不会往任何字段回填。
 */
export function TagManager({ tags, canWrite }: { tags: TagRow[]; canWrite: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [modal, setModal] = useState<{ tag: TagRow | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ key: "", name: "", domain: "", description: "", enabled: true });

  /** 按业务域分组：同一域下的细分标签归到一起展示 */
  const groups = useMemo(() => {
    const m = new Map<string, TagRow[]>();
    for (const t of tags) {
      const d = t.domain || "未归类";
      if (!m.has(d)) m.set(d, []);
      m.get(d)!.push(t);
    }
    return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh"));
  }, [tags]);

  function openCreate() {
    setForm({ key: "", name: "", domain: "", description: "", enabled: true });
    setModal({ tag: null });
  }

  function openEdit(t: TagRow) {
    setForm({ key: t.key, name: t.name, domain: t.domain, description: t.description, enabled: t.enabled });
    setModal({ tag: t });
  }

  async function save() {
    if (!form.name.trim()) {
      toast.push({ kind: "error", title: "标签名不能为空" });
      return;
    }
    setSaving(true);
    try {
      if (modal?.tag) {
        await api("/api/field-assets", {
          method: "POST",
          body: JSON.stringify({
            action: "update_tag",
            id: modal.tag.id,
            name: form.name,
            domain: form.domain || form.name,
            description: form.description,
            enabled: form.enabled,
          }),
        });
        toast.push({ kind: "success", title: "标签已更新" });
      } else {
        await api("/api/field-assets", {
          method: "POST",
          body: JSON.stringify({
            action: "create_tag",
            key: form.key.trim() || undefined,
            name: form.name,
            domain: form.domain || form.name,
            description: form.description,
          }),
        });
        toast.push({ kind: "success", title: "标签已创建" });
      }
      setModal(null);
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  async function remove(t: TagRow) {
    if (!confirm(`删除标签「${t.name}」？该标签当前被 ${t.usedBy} 个字段使用，删除后会从这些字段上移除。`)) return;
    try {
      const r = await api<{ cleaned: number }>("/api/field-assets", { method: "POST", body: JSON.stringify({ action: "delete_tag", id: t.id }) });
      toast.push({ kind: "success", title: "已删除", description: `已从 ${r.cleaned} 个字段上移除该标签` });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <>
      <PageHeader
        title="标签管理"
        description="字段标签词表。标签是载体，「业务域」是标签上的一个属性；字段打上标签后，表级业务域由这些标签的 domain 单向推导得出。"
        actions={
          canWrite && (
            <button type="button" className="btn-primary" onClick={openCreate}>
              <Plus className="h-4 w-4" />
              新建标签
            </button>
          )
        }
      />

      <div className="mb-4 flex items-start gap-2 rounded-lg border border-sky-200/70 bg-sky-50/60 px-3.5 py-2.5 text-[12px] leading-relaxed text-sky-900">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-600" />
        <div>
          <p>
            <b>标签是受控词表</b>：字段只能从这里选标签，不能自由填写——自由文本会退化成关键词，失去可筛选、可统计的能力。
          </p>
          <p className="mt-0.5 text-sky-800/80">
            继承方向是<b>单向</b>的：字段标签 → 表级业务域（并集推导，只读）。表级不会反向向字段回填，本页维护的只是「可选项」。
          </p>
        </div>
      </div>

      {tags.length === 0 ? (
        <div className="card">
          <EmptyState icon={<TagIcon className="h-5 w-5" />} title="还没有标签" description="新建标签后，即可在表详情的「召回资产」列里为字段打标签。" />
        </div>
      ) : (
        <div className="space-y-3">
          {groups.map(([domain, list]) => (
            <section key={domain} className="card">
              <div className="card-header">
                <div className="flex items-center gap-2">
                  <h2 className="card-title">{domain}</h2>
                  <span className="badge-slate">{list.length}</span>
                </div>
                <span className="text-[11.5px] text-slate-400">业务域</span>
              </div>
              <div className="table-wrap rounded-none border-0">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>标签名</th>
                      <th>key</th>
                      <th>说明</th>
                      <th className="text-right">使用字段数</th>
                      <th>状态</th>
                      {canWrite && <th className="text-right">操作</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((t) => (
                      <tr key={t.id} className={cn(!t.enabled && "opacity-60")}>
                        <td className="font-medium text-slate-900">{t.name}</td>
                        <td className="font-mono text-[11.5px] text-slate-500">{t.key}</td>
                        <td className="max-w-[320px] truncate text-[12px] text-slate-600">{t.description || "—"}</td>
                        <td className="num text-right text-slate-700">
                          {t.usedBy > 0 ? (
                            <Link href="/sources" className="text-brand-700 hover:underline">
                              {t.usedBy}
                            </Link>
                          ) : (
                            <span className="text-slate-300">0</span>
                          )}
                        </td>
                        <td>{t.enabled ? <span className="badge-green">启用</span> : <span className="badge-slate">已停用</span>}</td>
                        {canWrite && (
                          <td className="text-right">
                            <div className="flex items-center justify-end gap-0.5">
                              <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => openEdit(t)} aria-label={`编辑 ${t.name}`}>
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button type="button" className="btn-ghost btn-sm px-1.5 text-red-500 hover:bg-red-50" onClick={() => void remove(t)} aria-label={`删除 ${t.name}`}>
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </div>
      )}

      <Modal
        open={Boolean(modal)}
        onClose={() => setModal(null)}
        title={modal?.tag ? `编辑标签 · ${modal.tag.name}` : "新建标签"}
        description="标签是维护载体，「业务域」是标签的一个属性——同一业务域下可以建多个细分标签。"
        footer={
          <>
            <button type="button" className="btn-secondary" onClick={() => setModal(null)}>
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
          <Field label="标签名" required>
            <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：销售交易、退款" />
          </Field>
          <Field label="业务域" hint="留空则与标签名相同；同一域下的标签会归到一组展示">
            <input className="input" value={form.domain} onChange={(e) => setForm({ ...form, domain: e.target.value })} placeholder="如：销售交易" />
          </Field>
          <Field
            label="key"
            className="sm:col-span-2"
            hint={
              modal?.tag
                ? "key 是字段引用该标签的锚点，创建后不可修改"
                : "留空自动生成（tag:名称）。建议用 domain:xxx 便于识别"
            }
          >
            <input
              className="input font-mono text-[12px] disabled:bg-slate-50 disabled:text-slate-500"
              value={form.key}
              onChange={(e) => setForm({ ...form, key: e.target.value })}
              placeholder="如：domain:trade"
              disabled={Boolean(modal?.tag)}
            />
          </Field>
          <Field label="说明" className="sm:col-span-2">
            <textarea
              className="textarea"
              rows={2}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="这个标签涵盖哪些字段？给治理人员看的提示"
            />
          </Field>
          {modal?.tag && (
            <Field label="状态" className="sm:col-span-2" hint="停用后：已打此标签的字段保留，但不可再新增；推导表级业务域时会排除">
              <Switch checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label={form.enabled ? "启用" : "已停用"} />
            </Field>
          )}
        </div>
      </Modal>
    </>
  );
}
