"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Cpu, Plus, Loader2, Save, Trash2, Plug, CheckCircle2, XCircle, Star, Pencil, Info, KeyRound } from "lucide-react";
import { PageHeader, EmptyState } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatRelative } from "@/lib/utils";

type Model = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKeyMasked: string;
  hasKey: boolean;
  temperature: number;
  maxTokens: number;
  isDefault: boolean;
  status: string;
  statusMessage: string;
  lastTestedAt: number | null;
};

const PRESETS = [
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { label: "通义千问 DashScope", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  { label: "Moonshot Kimi", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  { label: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-plus" },
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "vLLM / Ollama 本地", baseUrl: "http://127.0.0.1:8000/v1", model: "Qwen2.5-7B-Instruct" },
];

export function ModelsPage({ items, env }: { items: Model[]; env: { baseUrl: string; model: string } | null }) {
  const router = useRouter();
  const toast = useToast();
  const [editing, setEditing] = useState<Model | null>(null);
  const [creating, setCreating] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const hasActive = items.some((m) => m.hasKey && m.isDefault) || items.some((m) => m.hasKey) || Boolean(env);

  async function test(m: Model) {
    setTesting(m.id);
    try {
      const r = await api<{ ok: boolean; message: string; latencyMs: number; model?: string }>("/api/admin/models", {
        method: "POST",
        body: JSON.stringify({ action: "test", id: m.id }),
      });
      toast.push({ kind: r.ok ? "success" : "error", title: r.ok ? `模型可用（${r.latencyMs}ms）` : "调用失败", description: r.message });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "测试失败", description: (e as Error).message });
    } finally {
      setTesting(null);
    }
  }

  async function setDefault(m: Model) {
    try {
      await api("/api/admin/models", { method: "POST", body: JSON.stringify({ action: "default", id: m.id }) });
      toast.push({ kind: "success", title: `已将「${m.name}」设为默认模型` });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    }
  }

  async function remove(m: Model) {
    if (!confirm(`删除模型「${m.name}」？`)) return;
    try {
      await api(`/api/admin/models?id=${m.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <div>
      <PageHeader
        title="模型管理"
        description="智能问数依赖大模型的 SQL 生成能力。支持任意 OpenAI 兼容接口，API Key 加密存储。"
        actions={
          <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" />
            新增模型
          </button>
        }
      />

      {!hasActive && (
        <div className="mb-3 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-[12.5px] text-amber-900">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <span>还没有可用的模型 API Key，问数功能不会工作。请新增一个模型并填写 Key，然后点击「测试」。</span>
        </div>
      )}

      {env && (
        <div className="mb-3 flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50/60 px-3.5 py-2.5 text-[12px] text-blue-900">
          <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
          <span>
            检测到环境变量配置的模型：<code className="font-mono">{env.model}</code> @ <code className="font-mono">{env.baseUrl}</code>。平台内配置的默认模型优先于环境变量。
          </span>
        </div>
      )}

      {items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<Cpu className="h-5 w-5" />}
            title="还没有配置模型"
            description="选择一个服务商预设，填入 Base URL、模型名与 API Key 即可使用。"
            action={
              <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
                新增模型
              </button>
            }
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {items.map((m) => (
            <article key={m.id} className="card p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="flex flex-wrap items-center gap-1.5 text-[14px] font-semibold text-slate-900">
                    {m.name}
                    {m.isDefault && (
                      <span className="badge-amber">
                        <Star className="h-3 w-3" />
                        默认
                      </span>
                    )}
                  </h2>
                  <p className="mt-0.5 truncate font-mono text-[11.5px] text-slate-500">
                    {m.model} @ {m.baseUrl}
                  </p>
                </div>
                {m.status === "ok" ? (
                  <span className="badge-green shrink-0">
                    <CheckCircle2 className="h-3 w-3" />
                    可用
                  </span>
                ) : m.status === "error" ? (
                  <span className="badge-red shrink-0" title={m.statusMessage}>
                    <XCircle className="h-3 w-3" />
                    异常
                  </span>
                ) : (
                  <span className="badge-slate shrink-0">未测试</span>
                )}
              </div>

              <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11.5px]">
                <div className="flex justify-between">
                  <dt className="text-slate-500">API Key</dt>
                  <dd className={cn("font-mono", m.hasKey ? "text-slate-700" : "text-red-600")}>{m.hasKey ? m.apiKeyMasked : "未配置"}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">温度</dt>
                  <dd className="num text-slate-700">{m.temperature}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">最大 tokens</dt>
                  <dd className="num text-slate-700">{m.maxTokens}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">最近测试</dt>
                  <dd className="text-slate-700">{formatRelative(m.lastTestedAt)}</dd>
                </div>
              </dl>
              {m.status === "error" && m.statusMessage && <p className="mt-1.5 line-clamp-2 text-[11.5px] text-red-600">{m.statusMessage}</p>}

              <div className="mt-3 flex items-center justify-between border-t border-slate-100 pt-2.5">
                <div className="flex gap-1">
                  <button type="button" className="btn-secondary btn-sm" onClick={() => test(m)} disabled={testing === m.id || !m.hasKey}>
                    {testing === m.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plug className="h-3.5 w-3.5" />}
                    测试
                  </button>
                  {!m.isDefault && (
                    <button type="button" className="btn-ghost btn-sm" onClick={() => setDefault(m)}>
                      <Star className="h-3.5 w-3.5" />
                      设为默认
                    </button>
                  )}
                </div>
                <div className="flex gap-1">
                  <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setEditing(m)} aria-label="编辑">
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50" onClick={() => remove(m)} aria-label="删除">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      <div className="mt-4 rounded-xl border border-slate-200 bg-white px-4 py-3">
        <p className="text-[12.5px] font-medium text-slate-700">接入说明</p>
        <ul className="mt-1.5 space-y-0.5 text-[11.5px] leading-relaxed text-slate-500">
          <li>· Base URL 填到 <code className="font-mono">/v1</code> 级别，平台会自动拼接 <code className="font-mono">/chat/completions</code>。</li>
          <li>· 推荐使用支持 JSON 输出的模型（如 DeepSeek、Qwen-Plus），问数结果解析更稳定。</li>
          <li>· 生产环境请设置 <code className="font-mono">ABI_SECRET</code> 环境变量，用于加密存储 API Key 与数据源密码。</li>
        </ul>
      </div>

      <ModelModal
        open={creating || Boolean(editing)}
        model={editing}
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

function ModelModal({ open, model, onClose, onSaved }: { open: boolean; model: Model | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState({ name: "", baseUrl: PRESETS[0].baseUrl, model: PRESETS[0].model, apiKey: "", temperature: 0, maxTokens: 0, isDefault: true });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      model
        ? { name: model.name, baseUrl: model.baseUrl, model: model.model, apiKey: "", temperature: model.temperature, maxTokens: model.maxTokens, isDefault: model.isDefault }
        : { name: "DeepSeek", baseUrl: PRESETS[0].baseUrl, model: PRESETS[0].model, apiKey: "", temperature: 0, maxTokens: 0, isDefault: true },
    );
  }, [open, model]);

  async function save() {
    setSaving(true);
    try {
      const payload = { ...form, ...(form.apiKey ? {} : { apiKey: "" }) };
      if (model) await api("/api/admin/models", { method: "PATCH", body: JSON.stringify({ id: model.id, ...payload, ...(form.apiKey ? { apiKey: form.apiKey } : {}) }) });
      else await api("/api/admin/models", { method: "POST", body: JSON.stringify(payload) });
      toast.push({ kind: "success", title: model ? "模型已更新" : "模型已创建", description: "建议点击「测试」验证连通性" });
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
      title={model ? `编辑模型 · ${model.name}` : "新增模型"}
      description="任何兼容 OpenAI /chat/completions 的服务都可以接入。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.name || !form.baseUrl || !form.model}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="mb-3 flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => setForm({ ...form, name: p.label, baseUrl: p.baseUrl, model: p.model })}
            className="rounded-full border border-slate-200 px-2.5 py-1 text-[11.5px] text-slate-600 transition-colors hover:border-brand-300 hover:bg-brand-50 hover:text-brand-800"
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="名称" required>
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="模型名" required>
          <input className="input font-mono" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
        </Field>
        <Field label="Base URL" required className="sm:col-span-2">
          <input className="input font-mono" value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} />
        </Field>
        <Field label={model ? "API Key（留空不修改）" : "API Key"} required={!model} className="sm:col-span-2">
          <input className="input font-mono" type="password" value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} autoComplete="off" placeholder="sk-..." />
        </Field>
        <Field label="温度" hint="问数建议 0，保证稳定">
          <input className="input num" type="number" min={0} max={2} step={0.1} value={form.temperature} onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })} />
        </Field>
        <Field label="最大输出 tokens" hint="0 = 不限制，交给模型服务端决定（推荐）">
          <input className="input num" type="number" min={0} max={32000} step={256} value={form.maxTokens} onChange={(e) => setForm({ ...form, maxTokens: Number(e.target.value) })} />
        </Field>
        <div className="sm:col-span-2">
          <Switch checked={form.isDefault} onChange={(v) => setForm({ ...form, isDefault: v })} label="设为默认模型" />
        </div>
      </div>
    </Modal>
  );
}
