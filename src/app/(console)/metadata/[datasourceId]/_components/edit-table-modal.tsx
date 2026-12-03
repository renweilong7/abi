import {
  Loader2,
} from "lucide-react";
import { useState, useEffect } from "react";
import { Field } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { Modal } from "@/components/ui/modal";
import { api, useToast } from "@/components/ui/toast";
import { SENS } from "../labels";
import type { TableNode } from "../types";

/* ------------------------------------------------------------------ 表治理信息弹窗 */

export function EditTableModal({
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
