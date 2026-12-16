"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Plus, Pencil, Trash2, Loader2, Network, Info, AlertTriangle, Sparkles } from "lucide-react";
import { PageHeader, EmptyState, Field } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Select, Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";

export type DomainRow = {
  id: string;
  key: string;
  name: string;
  description: string;
  coreEntities: string[];
  enabled: boolean;
  sortOrder: number;
  tableCount: number;
};

export function DomainManager({
  domains,
  unclassifiedTableCount,
  totalTableCount,
  datasourceDefaults,
  canWrite,
}: {
  domains: DomainRow[];
  unclassifiedTableCount: number;
  totalTableCount: number;
  /** 数据源级默认域：库里没单独指定域的表跟随它 */
  datasourceDefaults: { datasourceId: string; datasourceName: string; domainId: string }[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [modal, setModal] = useState<{ domain: DomainRow | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ key: "", name: "", description: "", coreEntities: "", enabled: true });

  /** 说明为空的域标出来：模型只能看到一个名字，几乎无法据此判断问题是否落在本域 */
  const emptyDesc = domains.filter((d) => !d.description.trim()).length;

  function openCreate() {
    setForm({ key: "", name: "", description: "", coreEntities: "", enabled: true });
    setModal({ domain: null });
  }

  function openEdit(d: DomainRow) {
    setForm({
      key: d.key,
      name: d.name,
      description: d.description,
      coreEntities: d.coreEntities.join("、"),
      enabled: d.enabled,
    });
    setModal({ domain: d });
  }

  async function save() {
    if (!modal) return;
    if (!form.name.trim()) {
      toast.push({ kind: "error", title: "请填写域名" });
      return;
    }
    setSaving(true);
    try {
      // 核心实体允许用「、」「,」或换行分隔——比让人拼 JSON 现实
      const coreEntities = form.coreEntities
        .split(/[、,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const payload = {
        name: form.name.trim(),
        description: form.description,
        coreEntities,
        enabled: form.enabled,
      };
      if (modal.domain) {
        await api("/api/domains", { method: "POST", body: JSON.stringify({ action: "update", id: modal.domain.id, ...payload }) });
        toast.push({ kind: "success", title: "已保存" });
      } else {
        await api("/api/domains", {
          method: "POST",
          body: JSON.stringify({ action: "create", key: form.key.trim(), ...payload }),
        });
        toast.push({ kind: "success", title: "已新建业务域" });
      }
      setModal(null);
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  /**
   * 设置某个数据源的默认域。
   *
   * 只改数据源上的 `defaultDomainId`，**不动任何表的 domainId**——
   * 这就是「继承」而不是「批量赋值」：批量赋值只覆盖当时的表，
   * 之后新扫描进来的表还得再设一次。
   */
  async function setDatasourceDefault(datasourceId: string, domainId: string) {
    try {
      await api("/api/domains", {
        method: "POST",
        body: JSON.stringify({ action: "set_datasource_default", datasourceId, domainId }),
      });
      toast.push({ kind: "success", title: "已保存库默认域" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    }
  }

  async function remove(d: DomainRow) {
    /**
     * 删除是不可逆的，且会把该域下的表全部变回「未归类」——
     * 必须把影响说清楚，而不是只问一句「确定删除吗」。
     */
    const msg =
      d.tableCount > 0
        ? `确定删除「${d.name}」？该域下的 ${d.tableCount} 张表会变成「未归类」，使用它作为默认域的数据源也会被清空。`
        : `确定删除「${d.name}」？`;
    if (!window.confirm(msg)) return;
    try {
      const r = await api<{ unassigned?: number }>("/api/domains", {
        method: "POST",
        body: JSON.stringify({ action: "delete", id: d.id }),
      });
      toast.push({
        kind: "success",
        title: "已删除",
        description: r.unassigned ? `${r.unassigned} 张表转为未归类` : undefined,
      });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <>
      <PageHeader
        title="业务域"
        description="业务域是问数的检索导航单元：Agent 先看「有哪些域」，再按域去找表。域说明里请写清边界（做什么 / 【不含】什么），那是模型判断问题是否落在本域的主要依据。"
        actions={
          canWrite ? (
            <>
              {/*
                AI 完善业务域（docs/ai-governance-design.md §8.2 快捷入口）。
                跳进治理对话而不是就地弹窗：写边界说明要读一些表、还可能顺手纠正归类，
                那是一个会话级的任务，不是一次表单提交。
              */}
              <Link href="/chat?mode=govern&q=帮我检查并完善当前业务域的描述和核心实体" className="btn-secondary btn-sm">
                <Sparkles className="h-3.5 w-3.5" />
                AI 完善业务域
              </Link>
              <button type="button" className="btn-primary btn-sm" onClick={openCreate}>
                <Plus className="h-3.5 w-3.5" />
                新建业务域
              </button>
            </>
          ) : undefined
        }
      />

      <div className="space-y-3">
        {(emptyDesc > 0 || unclassifiedTableCount > 0) && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <div className="space-y-0.5">
              {emptyDesc > 0 && (
                <p>
                  有 <b>{emptyDesc}</b> 个域没有写说明。没有说明的域对模型几乎无用——它只看到一个名字，无法判断是否有问题落在本域。
                </p>
              )}
              {unclassifiedTableCount > 0 && (
                <p>
                  还有 <b>{unclassifiedTableCount}</b> / {totalTableCount} 张表未归类。未归类的表不会出现在域地图里，模型只能靠关键词兜底搜索。
                </p>
              )}
            </div>
          </div>
        )}

        {/*
          库级默认域：比逐表指定高一层。
          库里没单独指定域的表**动态跟随**这里——改库的默认域，跟随的表一起变；
          单独指定过域的表不受影响。这也是新扫描进来的表能自动归域的原因。
        */}
        {datasourceDefaults.length > 0 && domains.length > 0 && (
          <section className="card p-4">
            <div className="mb-2.5 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[13px] font-semibold text-slate-800">库默认域</h3>
                <p className="mt-0.5 text-[11.5px] text-slate-500">
                  库里没单独指定域的表会跟随这里（包括之后新扫描进来的表）；单独指定过的表不受影响。
                </p>
              </div>
            </div>
            <div className="space-y-2">
              {datasourceDefaults.map((ds) => (
                <div key={ds.datasourceId} className="flex items-center gap-3">
                  <span className="w-48 shrink-0 truncate text-[12.5px] text-slate-700">{ds.datasourceName}</span>
                  <div className="w-56">
                    <Select
                      value={ds.domainId}
                      onChange={(v) => void setDatasourceDefault(ds.datasourceId, v)}
                      searchable
                      disabled={!canWrite}
                      options={[
                        { value: "", label: "不设默认域" },
                        ...domains.map((d) => ({ value: d.id, label: d.name })),
                      ]}
                    />
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {domains.length === 0 ? (
          <div className="card">
            <EmptyState
              icon={<Network className="h-5 w-5" />}
              title="还没有业务域"
              description="新建业务域后，再到元数据页把表归到对应的域里；list_datasources 会据此返回域地图。"
            />
          </div>
        ) : (
          <div className="card">
            <div className="table-wrap rounded-none border-0">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>域名</th>
                    <th>说明（边界）</th>
                    <th>核心实体</th>
                    <th className="text-right">表数</th>
                    <th>状态</th>
                    {canWrite && <th className="text-right">操作</th>}
                  </tr>
                </thead>
                <tbody>
                  {domains.map((d) => (
                    <tr key={d.id} className={cn(!d.enabled && "opacity-60")}>
                      <td>
                        <div className="font-medium text-slate-900">{d.name}</div>
                        <div className="font-mono text-[11px] text-slate-400">{d.key}</div>
                      </td>
                      <td className="max-w-[380px] text-[12px] text-slate-600">
                        {d.description ? (
                          <span className="line-clamp-2">{d.description}</span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-amber-600">
                            <Info className="h-3 w-3" aria-hidden />
                            未填写说明
                          </span>
                        )}
                      </td>
                      <td className="max-w-[220px]">
                        {d.coreEntities.length > 0 ? (
                          <span className="flex flex-wrap gap-1">
                            {d.coreEntities.slice(0, 4).map((e) => (
                              <span key={e} className="badge-slate">
                                {e}
                              </span>
                            ))}
                            {d.coreEntities.length > 4 && <span className="text-[11px] text-slate-400">+{d.coreEntities.length - 4}</span>}
                          </span>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>
                      <td className="num text-right text-slate-700">{d.tableCount > 0 ? d.tableCount : <span className="text-slate-300">0</span>}</td>
                      <td>{d.enabled ? <span className="badge-green">启用</span> : <span className="badge-slate">已停用</span>}</td>
                      {canWrite && (
                        <td className="text-right">
                          <div className="flex items-center justify-end gap-0.5">
                            <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => openEdit(d)} aria-label={`编辑 ${d.name}`}>
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              className="btn-ghost btn-sm px-1.5 text-red-500 hover:bg-red-50"
                              onClick={() => void remove(d)}
                              aria-label={`删除 ${d.name}`}
                            >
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
          </div>
        )}
      </div>

      <Modal
        open={!!modal}
        onClose={() => setModal(null)}
        title={modal?.domain ? `编辑业务域：${modal.domain.name}` : "新建业务域"}
        footer={
          <>
            <button type="button" className="btn-secondary btn-sm" onClick={() => setModal(null)} disabled={saving}>
              取消
            </button>
            <button type="button" className="btn-primary btn-sm" onClick={() => void save()} disabled={saving}>
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              保存
            </button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <Field label="域名" required>
            <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：售后退货域" />
          </Field>
          <Field
            label="标识（key）"
            hint={modal?.domain ? "建好后不可改：它会被已有引用持有" : "留空自动生成；只允许小写字母、数字、下划线"}
          >
            <input
              className="input font-mono"
              value={form.key}
              onChange={(e) => setForm({ ...form, key: e.target.value })}
              placeholder="aftersales"
              disabled={!!modal?.domain}
            />
          </Field>

          <Field
            label="说明与边界"
            required
            className="sm:col-span-2"
            hint="模型判断「这个问题是否落在本域」主要靠这一句。请写清做什么、以及【不含】什么"
          >
            <textarea
              className="input min-h-[72px]"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="负责退款、退货申请、质检与逆向物流；【不含】正向支付下单与广告投放明细"
            />
          </Field>

          <Field label="核心业务实体" className="sm:col-span-2" hint="用「、」或逗号分隔，如：退货单、退款金额、退货率。给模型一个「这个域在谈什么」的抓手">
            <input
              className="input"
              value={form.coreEntities}
              onChange={(e) => setForm({ ...form, coreEntities: e.target.value })}
              placeholder="退货单、退款金额、退货原因、退货率"
            />
          </Field>

          <Field label="启用" hint="停用后不参与域地图，但表的归属会保留">
            <Switch checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} />
          </Field>
        </div>
      </Modal>
    </>
  );
}
