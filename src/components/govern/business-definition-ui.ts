/**
 * 业务口径治理 UI 的共享小工具（列表页 + 表详情页都要用）。
 *
 * 只放**纯函数与常量**：没有 React、没有 IO，所以 server / client 组件都能引用。
 * 文案口径以 docs/business-definitions-design.md 为准：
 * 口径是「语义依据」，不是可执行的 SQL；输入绑定失效时只说「不可作为可执行依据」，
 * 不猜、不自动改绑（§2.3 / §4）。
 */
import type { BusinessDefinition, DefinitionStatus, ResolvedInput } from "@/server/govern/business-definitions";

/**
 * 输入绑定在 UI 上的形状：服务端的解析结果 + 统一格式化的全路径。
 * 「数据源 / 表.字段」的拼法只在这里出现一次，列表页与编辑弹窗都复用它。
 */
export type { DefinitionStatus };

export type DefinitionInputView = {
  alias: string;
  fieldId: string;
  resolved: boolean;
  brokenReason?: string;
  /** 「数据源 / 表.列」完整路径 */
  path: string;
  /** 字段中文名（为空时等于列名） */
  label: string;
};

/**
 * 一条口径在 UI 上的形状：服务端实体 + 可执行性判定 + 格式化后的输入。
 *
 * 这是 page.tsx（server）与 metrics-client.tsx（client）之间的**唯一契约**，
 * 两边都从这里取类型，避免出现两份结构不同的同义类型。
 */
export type DefinitionItem = Pick<
  BusinessDefinition,
  | "id"
  | "key"
  | "name"
  | "definition"
  | "aliases"
  | "keywords"
  | "tags"
  | "enabled"
  | "status"
  | "version"
  | "effectiveFrom"
  | "owner"
  | "reviewNeeded"
> & {
  /** 能否作为可执行依据（服务端 `isExecutable` 的判定） */
  available: boolean;
  /** 不可用的原因（人话）；可用时为空串 */
  unavailableReason: string;
  inputs: DefinitionInputView[];
};

export const STATUS_LABEL: Record<DefinitionStatus, string> = {
  draft: "草稿",
  certified: "已认证",
  deprecated: "已废弃",
};

/**
 * 状态徽标配色。与项目现有 badge-* 组件类保持一致：
 * 认证是「可信」的黄标（沿用指标中心的既有观感），废弃用红色，草稿用中性色。
 */
export const STATUS_BADGE: Record<DefinitionStatus, string> = {
  draft: "badge-slate",
  certified: "badge-amber",
  deprecated: "badge-red",
};

/** 输入变量名规则：字母 / 中文 / 下划线开头，只含字母、数字、下划线，最长 32（与服务端一致） */
export const ALIAS_PATTERN = /^[\p{L}_][\p{L}\p{N}_]{0,31}$/u;

/** 别名 / 关键词上限：与 `field-assets.ts` 的 MAX_ALIASES / MAX_KEYWORDS 对齐 */
export const MAX_ALIASES = 5;
export const MAX_KEYWORDS = 10;
/** 服务端事实上限（`validateDraft` 里的 MAX_DEFINITION_ALIASES = 10），这里只用于展示「超出会截断」 */
export const DEFINITION_MAX_LENGTH = 8000;

/**
 * 一条绑定的**一行**展示文案：「数据源 / 表.字段」。
 *
 * 跨数据源时同名表、同名列都极常见（`orders.amount` 在三个库里都有），
 * 所以全路径里的数据源部分是**必填**的，不能省。
 */
export function inputPath(input: ResolvedInput): string {
  const ds = input.datasourceName || "未知数据源";
  const table = input.tableName || "未知表";
  const col = input.fieldName || "未知字段";
  return `${ds} / ${table}.${col}`;
}

/** 字段的中文名（为空时回落物理列名），用于「人话」展示 */
export function inputFieldLabel(input: ResolvedInput): string {
  return input.fieldDisplayName || input.fieldName || "—";
}

/** 变量名是否合法（未填时不算错，由「必填」另外判断） */
export function isValidAlias(alias: string): boolean {
  return ALIAS_PATTERN.test(alias);
}

/** 从一段自然语言（变量名 / 列名）生成一个合法的默认变量名 */
export function suggestAlias(columnName: string): string {
  const base = columnName.replace(/[^\p{L}\p{N}_]/gu, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  if (!base) return "field";
  return /^[\p{L}_]/u.test(base) ? base : `f_${base}`;
}

/** `pickerPath`（「数据源 / 表.列」）里的列名 */
export function columnOfPickerPath(path: string): string {
  const tail = path.split("/").pop() ?? "";
  return tail.includes(".") ? tail.slice(tail.lastIndexOf(".") + 1) : "";
}

/** 服务端输入解析结果 → UI 形状（列表与编辑器共用唯一口径） */
export function resolvedInputView(input: ResolvedInput): DefinitionInputView {
  return {
    alias: input.alias,
    fieldId: input.fieldId,
    resolved: input.resolved,
    brokenReason: input.brokenReason,
    path: inputPath(input),
    label: inputFieldLabel(input),
  };
}

/**
 * 服务端实体 + 判定结果 → 页面可序列化的列表项。
 *
 * 放在这里而不是 page.tsx，是为了让表详情页（metadata/[datasourceId]）用**同一套**路径文案：
 * 两处各写一遍「数据源 / 表.字段」迟早会漂移。
 */
export function toDefinitionItem(def: BusinessDefinition, available: boolean, reason: string): DefinitionItem {
  return {
    id: def.id,
    key: def.key,
    name: def.name,
    definition: def.definition,
    aliases: def.aliases,
    keywords: def.keywords,
    tags: def.tags,
    enabled: def.enabled,
    status: def.status,
    version: def.version,
    effectiveFrom: def.effectiveFrom,
    owner: def.owner,
    reviewNeeded: def.reviewNeeded,
    available,
    unavailableReason: reason,
    inputs: def.inputs.map(resolvedInputView),
  };
}

/** Unix 秒 → `<input type="date">` 的 yyyy-mm-dd（0 = 未设置 → 空串） */
export function secondsToDateInput(sec: number): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * `<input type="date">` → Unix 秒（当天 00:00 本地时间）。
 *
 * 不取 `new Date(str)`：它按 UTC 解析，东八区会差出 8 小时，
 * 同一个日期在不同时区看会变成前一天。
 */
export function dateInputToSeconds(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  const t = d.getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

/** 逗号 / 顿号 / 分号分隔的中文输入 → 去重后的词数组 */
export function splitWords(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、;；\n]+/)) {
    const w = part.trim().slice(0, 32);
    if (!w) continue;
    const k = w.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(w);
  }
  return out;
}
