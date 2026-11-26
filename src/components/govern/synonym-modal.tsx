"use client";

/**
 * 新增同义词：把业务叫法映射到「本表」或「本表某个字段」
 *
 * 注意与「字段别名」的分工（见 docs/field-recall-assets-v2-concept.md）：
 *   - 同义词 semantic_terms：跨表/跨指标的叫法映射，带 targetType，可指向表或字段
 *   - 字段别名 columns.aliases：同表内唯一的等价叫法，只属于一个字段
 * 共性是"用户说的词指的就是它"，区别是同义词是全局映射、别名是字段自身属性。
 */
import { useState } from "react";
import { Loader2, Save } from "lucide-react";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";

export function SynonymModal({
  open,
  onClose,
  onSaved,
  datasourceId,
  tableId,
  tableName,
  columns,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  datasourceId: string;
  tableId: string;
  tableName: string;
  columns: { name: string; displayName: string; comment: string }[];
}) {
  const toast = useToast();
  const [term, setTerm] = useState("");
  const [kind, setKind] = useState<"table" | "column">("table");
  const [column, setColumn] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!term.trim()) {
      toast.push({ kind: "error", title: "请填写同义词" });
      return;
    }
    if (kind === "column" && !column) {
      toast.push({ kind: "error", title: "请选择字段" });
      return;
    }
    setSaving(true);
    try {
      await api("/api/semantic", {
        method: "POST",
        body: JSON.stringify({
          action: "add_term",
          term: term.trim(),
          targetType: kind,
          targetRef: kind === "table" ? tableId : `${tableId}.${column}`,
          datasourceId,
        }),
      });
      toast.push({ kind: "success", title: "同义词已添加" });
      setTerm("");
      setColumn("");
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "添加失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`为 ${tableName} 新增同义词`}
      description="问数时命中该同义词的表/字段会被优先召回。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            添加
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="同义词" required className="sm:col-span-2">
          <input className="input" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="如：GMV、成交总额" />
        </Field>
        <Field label="映射到">
          <Select
            value={kind}
            onChange={(v) => setKind(v as "table" | "column")}
            options={[
              { value: "table", label: `整张表（${tableName}）` },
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
