"use client";

/**
 * 质量规则编辑器（字段级与表级规则共用）
 *
 * 从原「表详情 → 字段与治理信息」页抽出来，供「元数据配置」页复用。
 * 与页面的耦合只有 `table`（数据源/库/表名）与 `columns`（字段下拉）。
 */
import { useEffect, useState } from "react";
import { Loader2, Save, Trash2 } from "lucide-react";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";

export type QualityRule = {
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

/** 规则类型：决定维度、是否需要字段、阈值含义 */
export const RULE_TYPES: { value: string; label: string; dimension: string; needsColumn: boolean; hint: string }[] = [
  { value: "not_null", label: "非空率", dimension: "completeness", needsColumn: true, hint: "阈值 = 允许的最大空值率（%）" },
  { value: "unique", label: "唯一性", dimension: "uniqueness", needsColumn: true, hint: "阈值 = 允许的最大重复率（%）" },
  { value: "range", label: "取值范围", dimension: "validity", needsColumn: true, hint: "表达式填 min,max；阈值 = 允许的越界占比（%）" },
  { value: "enum", label: "枚举值", dimension: "validity", needsColumn: true, hint: "表达式填合法值（逗号分隔）；阈值 = 允许的非法占比（%）" },
  { value: "regex", label: "正则格式", dimension: "validity", needsColumn: true, hint: "表达式填正则；阈值 = 允许的不匹配占比（%）" },
  { value: "custom", label: "自定义条件", dimension: "accuracy", needsColumn: false, hint: "表达式填 WHERE 条件，统计异常行数；阈值 = 允许的最大行数" },
  { value: "freshness", label: "数据新鲜度", dimension: "timeliness", needsColumn: false, hint: "阈值 = 允许的最大延迟（小时）" },
  { value: "row_count", label: "行数下限", dimension: "completeness", needsColumn: false, hint: "阈值 = 期望的最小行数" },
];

export function QualityRuleModal({
  open,
  table,
  columns,
  rule,
  presetColumn,
  onClose,
  onSaved,
}: {
  open: boolean;
  table: { id: string; datasourceId: string; schema: string; name: string };
  columns: { name: string; comment: string; dataType: string }[];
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
      name: form.name || `${table.name}${form.columnName ? "." + form.columnName : ""}${typeMeta.label}`,
      datasourceId: table.datasourceId,
      schemaName: table.schema,
      tableName: table.name,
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
      toast.push({ kind: "success", title: "规则已删除" });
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
            <button type="button" className="btn-primary" onClick={save} disabled={saving || (typeMeta.needsColumn && !form.columnName)}>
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
          <Select value={form.type} onChange={(v) => setForm({ ...form, type: v })} options={RULE_TYPES.map((t) => ({ value: t.value, label: t.label }))} />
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
