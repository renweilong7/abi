import {
  Loader2,
} from "lucide-react";
import { useState, useEffect } from "react";
import { Field } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { Modal } from "@/components/ui/modal";
import { api, useToast } from "@/components/ui/toast";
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
  onSaved: (patch?: { displayName?: string; description?: string; owner?: string }) => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState({
    displayName: table.displayName,
    description: table.description,
    owner: table.owner,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setForm({ displayName: table.displayName, description: table.description, owner: table.owner });
  }, [open, table.id, table.displayName, table.description, table.owner]);

  async function save() {
    setSaving(true);
    try {
      // 业务域由表配置页单独保存（/api/catalog/[id]），不随这个弹窗提交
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
        <Field label="业务域" hint="表级归属，在当前页面的「表级配置 → 业务域」修改">
          <input className="input bg-slate-50 text-slate-500" value={table.domains.join("、") || "未归类"} disabled readOnly />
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
        <Field label="负责人">
          <input className="input" value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} />
        </Field>
      </div>
    </Modal>
  );
}
