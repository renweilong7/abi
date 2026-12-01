"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2, Save, Plus, Trash2, Calculator, AlertTriangle } from "lucide-react";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";

/**
 * 指标（派生字段）录入：三段式
 *
 *   ① 输入：从本表已有字段中选取，并给一个别名（公式里用它）
 *   ② 计算：结构化公式（聚合 + 四则运算），自然语言说明单独一栏
 *   ③ 输出：类型由公式推导（只读展示），格式可覆盖
 *
 * 设计依据：docs/field-entity-design.md
 */

type InputSpec = { alias: string; fieldId: string };

type FieldOption = {
  id: string;
  key: string;
  displayName: string;
  kind: "native" | "derived";
  dataType: string;
  role: string;
};

type TableOption = {
  objectId: string;
  schemaName: string;
  name: string;
  displayName: string;
  datasourceId: string;
  datasourceName: string;
  fields: FieldOption[];
};

type FormulaKind = "agg" | "binary";
type AggFn = "sum" | "count" | "count_distinct" | "avg" | "max" | "min";
type BinaryOp = "add" | "sub" | "mul" | "div";

/** 简化后供 UI 编辑的公式：只支持「聚合」或「两个聚合相运算」两种形态，覆盖绝大多数指标 */
type SimpleFormula =
  | { kind: "agg"; fn: AggFn; alias: string } // count(*) 时 alias 可为空
  | { kind: "binary"; op: BinaryOp; left: SimpleFormula; right: SimpleFormula };

function toServerFormula(f: SimpleFormula): unknown {
  if (f.kind === "agg") {
    if (f.fn === "count" && !f.alias) return { op: "agg", fn: "count" };
    return { op: "agg", fn: f.fn, arg: { op: "ref", alias: f.alias } };
  }
  return { op: f.op, left: toServerFormula(f.left), right: toServerFormula(f.right) };
}

const AGG_LABEL: Record<AggFn, string> = {
  sum: "求和 SUM",
  count: "计数 COUNT(*)",
  count_distinct: "去重计数 COUNT(DISTINCT)",
  avg: "平均 AVG",
  max: "最大 MAX",
  min: "最小 MIN",
};

const OP_LABEL: Record<BinaryOp, string> = { add: "加 +", sub: "减 −", mul: "乘 ×", div: "除 ÷" };

const TYPE_LABEL: Record<string, string> = {
  integer: "整数",
  decimal: "小数",
  percentage: "百分比",
  string: "文本",
  boolean: "布尔",
  timestamp: "时间",
};

export function DerivedFieldModal({
  open,
  datasourceId,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** 可选：限定只在某个数据源里选表 */
  datasourceId?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [tables, setTables] = useState<TableOption[]>([]);
  const [loading, setLoading] = useState(false);
  /** 每个输入所属表（用于展示与确定归属表） */
  const [inputTable, setInputTable] = useState<Record<string, string>>({});
  /** ① 输入 的「当前选中的表」 */
  const [pickedTableId, setPickedTableId] = useState("");
  const [saving, setSaving] = useState(false);

  const [key, setKey] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [aliases, setAliases] = useState("");
  const [description, setDescription] = useState("");
  const [unit, setUnit] = useState("");
  const [folder, setFolder] = useState("");
  const [status, setStatus] = useState<"draft" | "certified" | "deprecated">("draft");
  const [formatOverride, setFormatOverride] = useState("");
  const [inputs, setInputs] = useState<InputSpec[]>([]);
  const [formula, setFormula] = useState<SimpleFormula>({ kind: "agg", fn: "sum", alias: "" });

  // 输出预览：由服务端推导，保证与写库时一致
  const [preview, setPreview] = useState<{ type: string; format: string; crossTable: boolean } | null>(null);
  const [issue, setIssue] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    const q = datasourceId ? `&datasourceId=${datasourceId}` : "";
    api<{ items: TableOption[] }>(`/api/fields?mode=inputTables${q}`)
      .then((r) => setTables(r.items))
      .catch(() => setTables([]))
      .finally(() => setLoading(false));
    // 重置表单
    setKey("");
    setDisplayName("");
    setAliases("");
    setDescription("");
    setUnit("");
    setFolder("");
    setStatus("draft");
    setFormatOverride("");
    setInputs([]);
    setFormula({ kind: "agg", fn: "sum", alias: "" });
    setInputTable({});
    setPickedTableId("");
    setPreview(null);
    setIssue(null);
  }, [open, datasourceId]);

  /**
   * 选中一个字段后自动生成别名并加入输入。
   *
   * 别名必须全局唯一：跨表时两张表很可能都有 `status` / `bd_delete` 这类同名列，
   * 直接用列名会撞车（服务端会以"输入别名重复"拒绝）。
   * 规则：第一个输入直接用列名（单表最常见的场景读起来最顺）；
   *       后续如果撞名，用「列名_表名」区分，便于在公式里辨认来源。
   */
  function addInput(c: FieldOption, tableName: string) {
    const base = c.key.replace(/[^A-Za-z0-9_]/g, "_") || "x";
    const free = (a: string) => !inputs.some((x) => x.alias.toLowerCase() === a.toLowerCase());
    let alias = base;
    if (!free(alias)) {
      const suffix = tableName.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 20);
      alias = suffix ? `${base}_${suffix}` : base;
    }
    let i = 2;
    while (!free(alias)) alias = `${base}_${i++}`;
    setInputs([...inputs, { alias, fieldId: c.id }]);
    setInputTable((m) => ({ ...m, [c.id]: tableName }));
  }

  function removeInput(idx: number) {
    setInputs(inputs.filter((_, i) => i !== idx));
  }

  const usedAliases = inputs.map((i) => i.alias);
  const canPreview = inputs.length > 0 || formula.kind === "binary";

  // 变更即预检（防抖由依赖变化天然触发）
  useEffect(() => {
    if (!open || !canPreview) {
      setPreview(null);
      setIssue(null);
      return;
    }
    let cancelled = false;
    api<{ ok: boolean; type?: string; format?: string; crossTable?: boolean; issues?: { message: string }[] }>("/api/fields", {
      method: "PUT",
      body: JSON.stringify({ inputs, formula: toServerFormula(formula) }),
    })
      .then((r) => {
        if (cancelled) return;
        if (r.ok) {
          setPreview({ type: r.type!, format: r.format!, crossTable: Boolean(r.crossTable) });
          setIssue(null);
        } else {
          setPreview(null);
          setIssue(r.issues?.map((x) => x.message).join("；") ?? "公式不合法");
        }
      })
      .catch((e) => {
        if (!cancelled) setIssue((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, JSON.stringify(inputs), JSON.stringify(formula)]);

  async function save() {
    setSaving(true);
    try {
      await api("/api/fields", {
        method: "POST",
        body: JSON.stringify({
          key: key.trim(),
          displayName: displayName.trim(),
          comment: "",
          aliases: aliases.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean),
          keywords: [],
          tags: [],
          inputs,
          formula: toServerFormula(formula),
          description,
          formatOverride,
          unit,
          code: key.trim(),
          folder,
          owner: "",
          status,
        }),
      });
      toast.push({ kind: "success", title: "指标已创建" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const aliasOptions = useMemo(() => {
    const all = tables.flatMap((t) => t.fields);
    return inputs.map((i) => ({ value: i.alias, label: `${i.alias}（${all.find((c) => c.id === i.fieldId)?.displayName ?? ""}）` }));
  }, [inputs, tables]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title="新增指标"
      description="指标是「派生字段」：由已有字段计算得出。可以选 A 表的列和 B 表的列作为输入，指标本身不归属任何单张表。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={save}
            disabled={saving || !key.trim() || !displayName.trim() || inputs.length === 0 || Boolean(issue)}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {/* 基本信息 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="指标名称" required>
            <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="客单价" />
          </Field>
          <Field label="字段标识" required hint="英文，问数与 SQL 引用用">
            <input className="input font-mono" value={key} onChange={(e) => setKey(e.target.value)} placeholder="avg_order_value" />
          </Field>
          <Field label="别名" className="sm:col-span-2" hint="用逗号分隔，会参与检索召回">
            <input className="input" value={aliases} onChange={(e) => setAliases(e.target.value)} placeholder="AOV，平均订单金额" />
          </Field>
        </div>

        {/* ① 输入：表 → 字段 两级选择 */}
        <section className="rounded-xl border border-slate-200 p-3.5">
          <h3 className="text-[13px] font-semibold text-slate-800">① 输入</h3>
          <p className="mb-2 text-[11.5px] text-slate-500">
            先选表、再选字段。别名是公式里引用它的名字；指标可以引用其他表的字段。
          </p>
          {inputs.length > 0 && (
            <ul className="mb-2 space-y-1.5">
              {inputs.map((inp, idx) => {
                const c = tables.flatMap((t) => t.fields).find((x) => x.id === inp.fieldId);
                return (
                  <li key={idx} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[12px]">
                    <code className="rounded bg-white px-1.5 py-0.5 font-mono text-brand-700">{inp.alias}</code>
                    <span className="text-slate-400">←</span>
                    <span className="text-slate-500">{inputTable[inp.fieldId] ?? "—"}</span>
                    <span className="text-slate-300">.</span>
                    <span className="font-mono text-slate-700">{c?.key}</span>
                    {c?.kind === "derived" && <span className="rounded bg-amber-100 px-1 text-[10px] text-amber-700">指标</span>}
                    <span className="text-slate-400">{TYPE_LABEL[c?.dataType ?? ""] ?? c?.dataType}</span>
                    <button type="button" className="ml-auto text-red-500 hover:text-red-700" onClick={() => removeInput(idx)} aria-label="移除">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {/* 两级选择：表下拉 → 字段下拉 */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <Select
              value={pickedTableId}
              onChange={(v) => setPickedTableId(v)}
              searchable
              placeholder={loading ? "加载表…" : tables.length ? "① 选择表" : "没有可用的表"}
              options={tables.map((t) => ({
                value: t.objectId,
                label: t.displayName || t.name,
                hint: `${t.datasourceName} · ${t.name}`,
              }))}
            />
            <Select
              value=""
              onChange={(v) => {
                const t = tables.find((x) => x.objectId === pickedTableId);
                const f = t?.fields.find((x) => x.id === v);
                if (t && f) addInput(f, t.displayName || t.name);
              }}
              searchable
              placeholder={
                !pickedTableId
                  ? "② 先选表"
                  : (tables.find((t) => t.objectId === pickedTableId)?.fields.filter((f) => !inputs.some((i) => i.fieldId === f.id)).length ?? 0) > 0
                    ? "② 选择字段"
                    : "该表字段已全部添加"
              }
              options={(tables.find((t) => t.objectId === pickedTableId)?.fields ?? [])
                .filter((f) => !inputs.some((i) => i.fieldId === f.id))
                .map((f) => ({
                  value: f.id,
                  label: `${f.displayName || f.key}${f.kind === "derived" ? "（指标）" : ""}`,
                  hint: `${f.key} · ${TYPE_LABEL[f.dataType] ?? f.dataType}`,
                }))}
            />
          </div>
        </section>

        {/* ② 公式 */}
        <section className="rounded-xl border border-slate-200 p-3.5">
          <h3 className="mb-2 text-[13px] font-semibold text-slate-800">② 计算</h3>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <Field label="聚合方式" hint="count(*) 不需要选输入">
              <Select
                value={formula.kind === "agg" ? formula.fn : "sum"}
                onChange={(v) => setFormula({ kind: "agg", fn: v as AggFn, alias: formula.kind === "agg" ? formula.alias : "" })}
                options={Object.entries(AGG_LABEL).map(([value, label]) => ({ value, label }))}
              />
            </Field>
            <Field label="作用于" hint={formula.kind === "agg" && formula.fn === "count" ? "COUNT(*) 不需要" : undefined}>
              <Select
                value={formula.kind === "agg" ? formula.alias : ""}
                onChange={(v) => setFormula({ kind: "agg", fn: formula.kind === "agg" ? formula.fn : "sum", alias: v })}
                options={aliasOptions}
                placeholder={aliasOptions.length ? "选择输入" : "先添加输入"}
              />
            </Field>
            <Field label="再多一步（可选）">
              <Select
                value=""
                onChange={(v) => {
                  const second = inputs.find((i) => i.alias !== (formula.kind === "agg" ? formula.alias : undefined));
                  if (!second || formula.kind !== "agg") return;
                  setFormula({
                    kind: "binary",
                    op: v as BinaryOp,
                    left: formula,
                    right: { kind: "agg", fn: "sum", alias: second.alias },
                  });
                }}
                options={Object.entries(OP_LABEL).map(([value, label]) => ({ value, label }))}
                placeholder="与另一个输入运算"
              />
            </Field>
          </div>
          {formula.kind === "binary" && (
            <div className="mt-2 flex items-center gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[12px]">
              <Calculator className="h-3.5 w-3.5 text-slate-400" />
              <span className="font-mono text-slate-700">
                {formula.left.kind === "agg" ? `${formula.left.fn}(${formula.left.alias})` : "…"} {OP_LABEL[formula.op]}
                {formula.right.kind === "agg" ? ` ${formula.right.fn}(${formula.right.alias})` : "…"}
              </span>
              <button type="button" className="ml-auto text-[11.5px] text-slate-500 hover:text-slate-800" onClick={() => setFormula(formula.left)}>
                改回单聚合
              </button>
            </div>
          )}
          <Field label="说明" className="mt-2.5" hint="自然语言，给人看，不参与执行">
            <textarea className="textarea" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="已完成订单的订单金额合计，不含取消与退款" />
          </Field>
        </section>

        {/* ③ 输出 */}
        <section className="rounded-xl border border-slate-200 p-3.5">
          <h3 className="mb-2 text-[13px] font-semibold text-slate-800">③ 输出</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="类型（自动推导）">
              <div className="input flex items-center bg-slate-50 font-mono text-slate-600">
                {preview ? `${TYPE_LABEL[preview.type] ?? preview.type}` : "—"}
              </div>
            </Field>
            <Field label="格式" hint="留空则按类型推导">
              <Select
                value={formatOverride}
                onChange={setFormatOverride}
                options={[
                  { value: "", label: preview ? `自动（${preview.format}）` : "自动" },
                  { value: "number", label: "数字" },
                  { value: "currency", label: "金额" },
                  { value: "percent", label: "百分比" },
                  { value: "integer", label: "整数" },
                ]}
              />
            </Field>
            <Field label="单位">
              <input className="input" value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="元 / 单 / 人" />
            </Field>
          </div>
          {preview?.crossTable && (
            <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11.5px] text-amber-800">该指标跨表计算，问数时引擎会自动补 JOIN 路径。</p>
          )}
        </section>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="目录">
            <input className="input" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="销售/核心" />
          </Field>
          <Field label="状态">
            <Select
              value={status}
              onChange={(v) => setStatus(v as typeof status)}
              options={[
                { value: "draft", label: "草稿" },
                { value: "certified", label: "已认证" },
                { value: "deprecated", label: "已废弃（不参与召回）" },
              ]}
            />
          </Field>
        </div>

        {issue && (
          <div className="flex items-start gap-2 rounded-lg bg-red-50 px-2.5 py-2 text-[12px] text-red-700">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{issue}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
