"use client";

import { useMemo, useState } from "react";
import { Loader2, Save, TriangleAlert } from "lucide-react";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import {
  DEFINITION_MAX_LENGTH,
  MAX_ALIASES,
  MAX_KEYWORDS,
  STATUS_LABEL,
  dateInputToSeconds,
  isValidAlias,
  secondsToDateInput,
  splitWords,
} from "./business-definition-ui";
import type { DefinitionInputView, DefinitionStatus } from "./business-definition-ui";
import { InputBindingsEditor, newDraftRow, rowsFromOriginal, type DraftInput } from "./input-bindings-editor";

/**
 * 从保存异常里取出逐条问题（`issues[]`）。
 *
 * `api()` 抛的是 `ApiError`，它把服务端响应体里的 `issues[]` 原样带到错误对象上
 * （见 components/ui/toast.tsx）。这里同时兼容 `cause.issues`，免得将来有人把 issues
 * 挪到 cause 上时弹窗悄悄退回到「只显示第一条」。
 */
function issuesOf(e: unknown): string[] {
  const bag = e as { issues?: unknown; cause?: { issues?: unknown } };
  const raw = Array.isArray(bag.issues) ? bag.issues : Array.isArray(bag.cause?.issues) ? bag.cause.issues : [];
  return raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

/**
 * 业务口径的新建 / 编辑弹窗。
 *
 * 刻意**没有**公式、类型、单位、格式这些字段：口径是一段**给人读的业务定义** +
 * 一组「变量 → 原生字段」的输入绑定，平台不解析、不编译、不生成 SQL
 * （docs/business-definitions-design.md §2.2 / §2.3）。任何「口径 = 可执行表达式」的
 * 联想都会把旧派生字段那套带回来，别加。
 *
 * 保存失败时把服务端返回的 `issues[]` **全部**列出来：校验是逐条的，
 * 只显示第一条会让人反复试错。
 */

export type DefinitionTagOption = { key: string; name: string };

/** 提交给 `/api/business-definitions` 的整份草稿（POST / PUT 共用） */
type DraftBody = {
  key: string;
  name: string;
  definition: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  enabled: boolean;
  status: DefinitionStatus;
  version: string;
  effectiveFrom: number;
  owner: string;
  inputs: { alias: string; fieldId: string }[];
};

/** 编辑时传入的初始值（来自服务端 `loadAllDefinitions()` 的一项） */
export type DefinitionInitial = {
  id: string;
  key: string;
  name: string;
  definition: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  enabled: boolean;
  status: DefinitionStatus;
  version: string;
  effectiveFrom: number;
  owner: string;
  /** 直接复用列表项里的输入形状，两边结构不会漂移 */
  inputs: DefinitionInputView[];
};

/** 表单的完整状态（一次性重置的最小单位） */
type FormState = {
  key: string;
  name: string;
  definition: string;
  aliasesRaw: string;
  keywordsRaw: string;
  tags: string[];
  enabled: boolean;
  status: DefinitionStatus;
  version: string;
  effectiveFrom: string;
  owner: string;
  rows: DraftInput[];
};

function formFromInitial(initial: DefinitionInitial | null): FormState {
  return {
    key: initial?.key ?? "",
    name: initial?.name ?? "",
    definition: initial?.definition ?? "",
    aliasesRaw: (initial?.aliases ?? []).join("，"),
    keywordsRaw: (initial?.keywords ?? []).join("，"),
    tags: initial?.tags ?? [],
    enabled: initial?.enabled ?? true,
    status: initial?.status ?? "draft",
    version: initial?.version ?? "",
    effectiveFrom: initial?.effectiveFrom ? secondsToDateInput(initial.effectiveFrom) : "",
    owner: initial?.owner ?? "",
    /** 新建时默认给一行空绑定，省一次点击 */
    rows: initial ? rowsFromOriginal(initial.inputs) : [newDraftRow()],
  };
}

export function DefinitionModal({
  open,
  initial,
  tagOptions,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** 编辑时给出；为空表示新建 */
  initial: DefinitionInitial | null;
  tagOptions: DefinitionTagOption[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const editing = Boolean(initial);

  /**
   * 表单状态整体放在一个对象里，并在挂载时由 `initial` 初始化。
   *
   * 不用「useEffect 里 setState 重置」的写法：编辑过一半关掉再开，确实要看到干净的初始值，
   * 但那应该由「重新挂载」保证 —— 调用方把「哪条口径 / 新建」编进 `key`（见列表页的
   * `<DefinitionModalHost key=…>`），而不是每次 open 变化都在 effect 里刷一遍状态
   * （会多一次渲染，也容易漏掉某个字段）。
   */
  const [form, setForm] = useState(() => formFromInitial(initial));
  const { key, name, definition, aliasesRaw, keywordsRaw, tags, enabled, status, version, effectiveFrom, owner, rows } = form;
  const patchForm = (p: Partial<FormState>) => setForm((f) => ({ ...f, ...p }));

  /** 保存中 / 服务端校验返回的逐条问题 */
  const [saving, setSaving] = useState(false);
  const [issues, setIssues] = useState<string[]>([]);

  const aliases = useMemo(() => splitWords(aliasesRaw), [aliasesRaw]);
  const keywords = useMemo(() => splitWords(keywordsRaw), [keywordsRaw]);

  /** 前端预检：只拦「明显不合法」，真正的校验以服务端 issues[] 为准 */
  const preflight = useMemo(() => {
    const out: string[] = [];
    if (aliases.length > MAX_ALIASES) out.push(`别名最多 ${MAX_ALIASES} 个，当前 ${aliases.length} 个（保存时多余的会被截掉）`);
    if (keywords.length > MAX_KEYWORDS) out.push(`关键词最多 ${MAX_KEYWORDS} 个，当前 ${keywords.length} 个（保存时多余的会被截掉）`);
    if (definition.length > DEFINITION_MAX_LENGTH) out.push(`业务定义超过 ${DEFINITION_MAX_LENGTH} 字`);
    for (const r of rows) {
      if (r.alias && !isValidAlias(r.alias)) out.push(`变量名「${r.alias}」不合法：需以字母 / 中文 / 下划线开头，最长 32 位`);
      if (!r.fieldId && !r.broken) out.push(`输入「${r.alias || "未命名"}」还没有选择来源字段`);
    }
    return out;
  }, [aliases.length, keywords.length, definition.length, rows]);

  const canSave = Boolean(name.trim() && key.trim() && definition.trim()) && !saving;

  async function save() {
    setSaving(true);
    setIssues([]);
    const body: DraftBody = {
      key: key.trim(),
      name: name.trim(),
      definition: definition.trim(),
      aliases,
      keywords,
      tags,
      enabled,
      status,
      version: version.trim(),
      effectiveFrom: dateInputToSeconds(effectiveFrom),
      owner: owner.trim(),
      inputs: rows.filter((r) => r.fieldId).map((r) => ({ alias: r.alias.trim(), fieldId: r.fieldId })),
    };
    try {
      if (initial) {
        await api("/api/business-definitions", { method: "PUT", body: JSON.stringify({ id: initial.id, ...body }) });
      } else {
        await api("/api/business-definitions", { method: "POST", body: JSON.stringify(body) });
      }
      toast.push({ kind: "success", title: initial ? "已保存" : "已创建业务口径", description: body.name });
      onSaved();
    } catch (e) {
      // 400 时服务端会带 issues[]（api() 已挂到 ApiError 上），逐条展示；
      // 403 / 500 / 网络错误只有一句 message，退回单条展示。
      const msg = (e as Error).message || "保存失败";
      const list = issuesOf(e);
      setIssues(list.length ? list : [msg]);
      toast.push({ kind: "error", title: "保存失败", description: msg });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={editing ? `编辑业务口径 · ${initial?.name ?? ""}` : "新建业务口径"}
      description="口径 = 一段给人读的业务定义 + 它的数据来源（变量 → 字段）。平台不执行定义，只把它作为语义依据提供给问数。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={!canSave} title={!canSave ? "名称、标识与业务定义必填" : undefined}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="space-y-4">
        {/* 基本信息 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="口径名称" required hint="业务人员说的那个词，例如「竞价空间」「退货率」">
            <input className="input" value={name} onChange={(e) => patchForm({ name: e.target.value })} placeholder="竞价空间" />
          </Field>
          <Field label="稳定标识 key" required hint="英文 / 数字 / 下划线，创建后尽量不要改：外部引用按它对齐">
            <input className="input font-mono" value={key} onChange={(e) => patchForm({ key: e.target.value })} placeholder="bidding_space" />
          </Field>
        </div>

        {/* 业务定义：口径的核心，给足空间 */}
        <Field
          label="业务定义"
          required
          hint="用业务语言写清楚：算什么、算什么范围、排除什么、按什么维度。这是模型理解口径的唯一依据，写得越具体越好。"
        >
          <textarea
            className="textarea min-h-[200px] leading-relaxed"
            rows={9}
            value={definition}
            onChange={(e) => patchForm({ definition: e.target.value })}
            placeholder={
              "竞价空间 = 可售卖库存 − 已售出库存 − 保底预留，按「媒体 / 日期 / 广告位」粒度统计。\n" +
              "只统计处于在售状态的广告位；测试账号与内部账号不计入。"
            }
          />
          <div className="mt-1 flex items-center justify-between text-[11px]">
            <span className="text-slate-400">支持多行纯文本，不需要写 SQL / 公式</span>
            <span className={cn("num", definition.length > DEFINITION_MAX_LENGTH ? "text-red-600" : "text-slate-400")}>
              {definition.length} / {DEFINITION_MAX_LENGTH}
            </span>
          </div>
        </Field>

        {/* 召回用词：别名 / 关键词 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field
            label={`别名（最多 ${MAX_ALIASES} 个）`}
            hint="别的叫法，与名称**等价**，如「竞价余量」。逗号分隔。"
          >
            <input
              className="input"
              value={aliasesRaw}
              onChange={(e) => patchForm({ aliasesRaw: e.target.value })}
              placeholder="竞价余量，可售空间"
            />
          </Field>
          <Field
            label={`关键词（最多 ${MAX_KEYWORDS} 个）`}
            hint="检索线索，**不等价**（「库存」未必指本口径）。逗号分隔。"
          >
            <input className="input" value={keywordsRaw} onChange={(e) => patchForm({ keywordsRaw: e.target.value })} placeholder="库存，售卖，广告位" />
          </Field>
        </div>
        {(aliases.length > 0 || keywords.length > 0) && (
          <div className="-mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
            {aliases.map((a, i) => (
              <span key={`a${a}`} className={cn("badge-blue", i >= MAX_ALIASES && "opacity-40 line-through")}>
                别名 · {a}
              </span>
            ))}
            {keywords.map((k, i) => (
              <span key={`k${k}`} className={cn("badge-slate", i >= MAX_KEYWORDS && "opacity-40 line-through")}>
                {k}
              </span>
            ))}
          </div>
        )}

        {/* 标签：来自标签词表，多选 */}
        <Field label="标签" hint="业务含义标签，取值来自字段标签词表（与字段治理共用一套）">
          {tagOptions.length === 0 ? (
            <div className="input flex items-center text-slate-400">标签词表为空，可先到「元数据配置 → 字段标签」新增</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {tagOptions.map((t) => {
                const on = tags.includes(t.key);
                return (
                  <button
                    key={t.key}
                    type="button"
                    aria-pressed={on}
                    title={t.key}
                    onClick={() => patchForm({ tags: on ? tags.filter((x) => x !== t.key) : [...tags, t.key] })}
                    className={cn(
                      "rounded-md px-2 py-1 text-[11.5px] ring-1 transition-colors",
                      on
                        ? "bg-brand-50 text-brand-800 ring-brand-600/30"
                        : "bg-white text-slate-600 ring-slate-300 hover:bg-slate-50",
                    )}
                  >
                    {t.name}
                  </button>
                );
              })}
            </div>
          )}
        </Field>

        {/* 输入绑定 */}
        <InputBindingsEditor
          rows={rows}
          onChange={(next) => patchForm({ rows: next })}
          onAdd={() => patchForm({ rows: [...rows, newDraftRow()] })}
          disabled={saving}
          onNotice={(msg) => toast.push({ kind: "warning", title: msg })}
        />

        {/* 治理属性 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="状态">
            <Select
              value={status}
              onChange={(v) => patchForm({ status: v as DefinitionStatus })}
              options={[
                { value: "draft", label: STATUS_LABEL.draft },
                { value: "certified", label: `${STATUS_LABEL.certified}（可用于问数）` },
                { value: "deprecated", label: `${STATUS_LABEL.deprecated}（不参与召回）` },
              ]}
            />
          </Field>
          <Field label="版本" hint="如 2026.03 / v2">
            <input className="input font-mono" value={version} onChange={(e) => patchForm({ version: e.target.value })} placeholder="2026.03" />
          </Field>
          {/* 提示只在填写后出现：date 输入框本身是空的，不能拿「显示值为空」当结论 */}
          <Field label="生效时间" hint={effectiveFrom ? "用于标注这条口径从哪天起适用" : "可选。用于标注这条口径从哪天起适用"}>
            <input
              type="date"
              className="input"
              value={effectiveFrom}
              onChange={(e) => patchForm({ effectiveFrom: e.target.value })}
            />
          </Field>
          <Field label="维护人" hint="出问题找谁">
            <input className="input" value={owner} onChange={(e) => patchForm({ owner: e.target.value })} placeholder="张三" />
          </Field>
        </div>

        <div className="rounded-lg bg-slate-50 px-3 py-2">
          <Switch
            checked={enabled}
            onChange={(v) => patchForm({ enabled: v })}
            label="启用"
            description="停用后不参与召回，已存在的引用不受影响"
          />
        </div>

        {preflight.length > 0 && (
          <div className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <ul className="space-y-0.5">
              {preflight.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}

        {issues.length > 0 && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700" role="alert">
            <p className="flex items-center gap-1.5 font-medium">
              <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
              保存失败，需要先处理以下 {issues.length} 个问题：
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5">
              {issues.map((x, i) => (
                <li key={`${i}-${x}`}>{x}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
