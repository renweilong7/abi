/**
 * 图表 SQL 模板的筛选展开
 *
 * 模板只接受 `{{f:key}}`，其中 key 必须在 filters 中声明，且每个 key 恰好出现一次。
 * 用户/前端只能提供筛选值；SQL 片段、列表达式全部来自保存的图表定义。
 */
import type { ChartQuery, DateRangeValue, FilterDef, FilterValue, DatePreset, TimeGrain } from "@/types/dashboard";
import { literalSql } from "@/server/govern/predicate";
import { calendarDaysBetween } from "@/lib/query-limits";
import { dateRangeValueSchema } from "./spec";
import { ChartError } from "./errors";

export type CompiledChartQuery = {
  sql: string;
  /** 规整后的筛选值（用于日志/响应） */
  applied: Record<string, FilterValue>;
  resolvedDates: Record<string, { start: string; end: string }>;
  /** 实际使用的时间粒度（仅当模板使用 {{b:time}} 时） */
  bucket?: TimeGrain;
};

const PLACEHOLDER = /\{\{\s*f:([A-Za-z][A-Za-z0-9_]{0,39})\s*\}\}/g;
const BUCKET_PLACEHOLDER = /\{\{\s*b:time\s*\}\}/g;

export function isValidTimeZone(tz: string | null | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** 当前时刻在指定时区的日历日期（YYYY-MM-DD），不依赖服务器本地时区 */
function todayInZone(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const g = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")}`;
}

function isValidDateOnly(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function dayNumber(s: string): number {
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

function dateFromDayNumber(n: number): string {
  const dt = new Date(n * 86_400_000);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function addDays(dateOnly: string, days: number): string {
  return dateFromDayNumber(dayNumber(dateOnly) + days);
}

/**
 * 把一个日期筛选值解析为 `[start, end)` 的日历日期。
 * `end` 是排他的：用户选「12 月 17 日」得到 end=12 月 18 日。
 */
export function resolveDateRange(
  value: DateRangeValue,
  timeZone: string,
  now = new Date(),
): { start: string; end: string } {
  const tz = isValidTimeZone(timeZone) ? timeZone : "UTC";
  if (value.preset) {
    const today = todayInZone(tz, now);
    const preset: DatePreset = value.preset;
    switch (preset) {
      case "today":
        return { start: today, end: addDays(today, 1) };
      case "yesterday": {
        const start = addDays(today, -1);
        return { start, end: today };
      }
      case "last_7d":
        return { start: addDays(today, -6), end: addDays(today, 1) };
      case "last_30d":
        return { start: addDays(today, -29), end: addDays(today, 1) };
      case "last_90d":
        return { start: addDays(today, -89), end: addDays(today, 1) };
      case "this_month": {
        const start = `${today.slice(0, 8)}01`;
        const nextMonth = addDays(start, 32).slice(0, 8) + "01";
        return { start, end: nextMonth };
      }
      case "last_month": {
        const thisMonth = `${today.slice(0, 8)}01`;
        const start = addDays(thisMonth, -1).slice(0, 8) + "01";
        return { start, end: thisMonth };
      }
    }
  }
  if (!value.from || !value.to) throw new ChartError("日期筛选缺少 from/to", "invalid_filter");
  if (!isValidDateOnly(value.from) || !isValidDateOnly(value.to)) {
    throw new ChartError("日期筛选不是合法日期（YYYY-MM-DD）", "invalid_filter");
  }
  if (dayNumber(value.from) > dayNumber(value.to)) {
    throw new ChartError("日期筛选的开始日期不能晚于结束日期", "invalid_filter");
  }
  return { start: value.from, end: addDays(value.to, 1) };
}

function dateLiteral(dateOnly: string, columnType: "date" | "timestamp"): string {
  return literalSql(columnType === "date" ? dateOnly : `${dateOnly} 00:00:00`, false);
}

function noopPredicate(): string {
  return "(1 = 1)";
}

function enumValues(raw: FilterValue | undefined, filter: Extract<FilterDef, { kind: "enum" }>): string[] {
  if (raw == null) return [];
  const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const clean = [...new Set(arr.map((v) => String(v)).filter((v) => v.length > 0))];
  // 静态候选做白名单校验；动态候选由 options SQL 实时产生，值只作为类型化字面量进入 SQL
  if (Array.isArray(filter.options) && filter.options.length > 0) {
    const allowed = new Set(filter.options);
    const bad = clean.find((v) => !allowed.has(v));
    if (bad !== undefined) {
      throw new ChartError(`筛选「${filter.label}」的值不在候选范围内：${bad}`, "invalid_filter");
    }
  }
  return clean;
}

function renderFilter(
  filter: FilterDef,
  raw: FilterValue | undefined,
  timeZone: string,
): { predicate: string; applied: FilterValue; resolvedDate?: { start: string; end: string } } {
  if (filter.active === false) {
    return { predicate: noopPredicate(), applied: null };
  }

  if (filter.kind === "date_range") {
    if (raw == null) {
      if (filter.required) throw new ChartError(`筛选「${filter.label}」必填`, "invalid_filter");
      return { predicate: noopPredicate(), applied: null };
    }
    const parsed = dateRangeValueSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ChartError(parsed.error.issues[0]?.message ?? `日期筛选「${filter.label}」不合法`, "invalid_filter");
    }
    const tz = isValidTimeZone(filter.timeZone) ? filter.timeZone : timeZone;
    const range = resolveDateRange(parsed.data, tz);
    const type = filter.columnType ?? "timestamp";
    const expr = `(${filter.expression})`;
    return {
      predicate: `(${expr} >= ${dateLiteral(range.start, type)} AND ${expr} < ${dateLiteral(range.end, type)})`,
      applied: parsed.data,
      resolvedDate: range,
    };
  }

  if (filter.kind === "number") {
    if (raw == null || raw === "") {
      if (filter.required) throw new ChartError(`筛选「${filter.label}」必填`, "invalid_filter");
      return { predicate: noopPredicate(), applied: null };
    }
    const toNumber = (v: unknown): number => {
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string" && v.trim() !== "") {
        const n = Number(v);
        if (Number.isFinite(n)) return n;
      }
      throw new ChartError(`筛选「${filter.label}」的值不是合法数字`, "invalid_filter");
    };
    const expr = `(${filter.expression})`;
    const op = filter.operator ?? "eq";
    if (op === "between") {
      if (!Array.isArray(raw) || raw.length !== 2) {
        throw new ChartError(`筛选「${filter.label}」需要两个数值组成区间`, "invalid_filter");
      }
      const a = toNumber(raw[0]);
      const b = toNumber(raw[1]);
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      return {
        predicate: `${expr} BETWEEN ${lo} AND ${hi}`,
        applied: [lo, hi],
      };
    }
    if (Array.isArray(raw)) {
      throw new ChartError(`筛选「${filter.label}」只需要一个数值`, "invalid_filter");
    }
    const n = toNumber(raw);
    const opSql: Record<string, string> = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" };
    return {
      predicate: `${expr} ${opSql[op] ?? "="} ${n}`,
      applied: n,
    };
  }

  if (filter.kind === "text") {
    if (raw == null || raw === "") {
      if (filter.required) throw new ChartError(`筛选「${filter.label}」必填`, "invalid_filter");
      return { predicate: noopPredicate(), applied: null };
    }
    if (typeof raw !== "string") {
      throw new ChartError(`筛选「${filter.label}」需要文本值`, "invalid_filter");
    }
    const expr = `(${filter.expression})`;
    const op = filter.operator ?? "contains";
    if (op === "eq") {
      return { predicate: `${expr} = ${literalSql(raw, false)}`, applied: raw };
    }
    const escaped = raw.replace(/~/g, "~~").replace(/%/g, "~%").replace(/_/g, "~_");
    return {
      predicate: `${expr} LIKE ${literalSql(`%${escaped}%`, false)} ESCAPE '~'`,
      applied: raw,
    };
  }

  // enum
  const values = enumValues(raw, filter);
  if (values.length === 0) {
    if (filter.required) throw new ChartError(`筛选「${filter.label}」必填`, "invalid_filter");
    return { predicate: noopPredicate(), applied: Array.isArray(raw) ? [] : "" };
  }
  const expr = `(${filter.expression})`;
  const operator = filter.operator ?? "in";
  if (operator === "eq") {
    if (values.length > 1) {
      throw new ChartError(`筛选「${filter.label}」只能选一个值`, "invalid_filter");
    }
    return {
      predicate: `${expr} = ${literalSql(values[0]!, false)}`,
      applied: Array.isArray(raw) ? values : values[0]!,
    };
  }
  return {
    predicate: `${expr} IN (${values.map((v) => literalSql(v, false)).join(", ")})`,
    applied: values,
  };
}

function findPlaceholderCounts(sql: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const match of sql.matchAll(PLACEHOLDER)) {
    const key = match[1]!;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** 校验模板里的占位符与 filters 声明完全一致 */
export function validateFilterPlaceholders(query: ChartQuery): Map<string, number> {
  const counts = findPlaceholderCounts(query.sqlTemplate);

  // 只允许 f:<key> 和 b:time；其他花括号占位一律拒绝
  const allOpen = [...query.sqlTemplate.matchAll(/\{\{([^}]*)\}\}/g)];
  for (const m of allOpen) {
    const inner = m[1] ?? "";
    if (/^\s*f:[A-Za-z][A-Za-z0-9_]{0,39}\s*$/.test(inner)) continue;
    if (/^\s*b:time\s*$/.test(inner)) continue;
    throw new ChartError(`SQL 模板含不支持的占位符：{{${inner}}}`, "invalid_definition", [
      "只支持 {{f:<filterKey>}} 筛选占位符，以及可选的 {{b:time}} 时间粒度占位符",
    ]);
  }

  const bucketCount = [...query.sqlTemplate.matchAll(BUCKET_PLACEHOLDER)].length;
  if (query.buckets) {
    if (bucketCount !== 1) {
      throw new ChartError("声明了 buckets，SQL 模板必须恰好包含一个 {{b:time}}", "invalid_definition");
    }
  } else if (bucketCount > 0) {
    throw new ChartError("SQL 模板使用了 {{b:time}}，但没有声明 buckets", "invalid_definition");
  }

  const declared = new Map(query.filters.map((f) => [f.key, f]));
  for (const [key, count] of counts) {
    if (!declared.has(key)) {
      throw new ChartError(`SQL 模板引用了未声明的筛选器：${key}`, "invalid_definition");
    }
    if (count !== 1) {
      throw new ChartError(`筛选器 ${key} 在 SQL 模板里出现 ${count} 次，必须恰好 1 次`, "invalid_definition");
    }
  }
  for (const filter of query.filters) {
    if (!counts.has(filter.key)) {
      throw new ChartError(`筛选器 ${filter.key} 没有在 SQL 模板里使用（缺少 {{f:${filter.key}}}）`, "invalid_definition");
    }
  }
  return counts;
}

/**
 * 展开模板。调用方应先确保 query 已通过 chartQuerySchema（但这里再做一次占位校验）。
 */
export function compileChartQuery(params: {
  query: ChartQuery;
  runtimeFilters?: Record<string, FilterValue>;
  timeZone?: string | null;
  bucket?: TimeGrain;
  /** 管理员配置的看板日期筛选最大跨度（天）；未传则不做上限校验 */
  maxDateSpanDays?: number;
}): CompiledChartQuery {
  const { query } = params;
  const counts = validateFilterPlaceholders(query);
  const timeZone = isValidTimeZone(params.timeZone) ? params.timeZone : "UTC";
  const runtime = params.runtimeFilters ?? {};

  // 只传声明的 key，避免拼写错误悄悄失效
  const declaredKeys = new Set(query.filters.map((f) => f.key));
  for (const key of Object.keys(runtime)) {
    if (!declaredKeys.has(key)) {
      throw new ChartError(`未知筛选器：${key}`, "invalid_filter");
    }
  }

  const predicates = new Map<string, string>();
  const applied: Record<string, FilterValue> = {};
  const resolvedDates: Record<string, { start: string; end: string }> = {};
  for (const filter of query.filters) {
    const hasRuntime = runtime[filter.key] !== undefined;
    const raw = hasRuntime ? runtime[filter.key] : filter.defaultValue;
    const rendered = renderFilter(filter, raw, timeZone);
    if (rendered.resolvedDate && params.maxDateSpanDays !== undefined) {
      const span = calendarDaysBetween(rendered.resolvedDate.start, rendered.resolvedDate.end);
      if (span !== null && span > params.maxDateSpanDays) {
        throw new ChartError(
          `筛选「${filter.label || filter.key}」的日期范围超过平台上限 ${params.maxDateSpanDays} 天`,
          "invalid_filter",
          ["缩短日期范围后再执行"],
        );
      }
    }
    predicates.set(filter.key, rendered.predicate);
    applied[filter.key] = rendered.applied;
    if (rendered.resolvedDate) resolvedDates[filter.key] = rendered.resolvedDate;
  }

  let sql = query.sqlTemplate.replace(PLACEHOLDER, (_all, key: string) => {
    const pred = predicates.get(key);
    if (!pred) throw new ChartError(`筛选器 ${key} 未展开`, "invalid_definition");
    return pred;
  });

  let bucket: TimeGrain | undefined;
  if (query.buckets) {
    bucket = params.bucket ?? "day";
    const expression = query.buckets[bucket];
    if (!expression) throw new ChartError(`时间粒度 ${bucket} 未声明表达式`, "invalid_definition");
    sql = sql.replace(BUCKET_PLACEHOLDER, () => expression);
  }

  // 计数只用于调试：调用方在 validateFilterPlaceholders 已经确认过每个恰好 1 次
  void counts;

  return { sql, applied, resolvedDates, ...(bucket ? { bucket } : {}) };
}

/** 供工具/错误提示复用 */
export function placeholderHint(key: string): string {
  return `在 SQL 的筛选位置写 {{f:${key}}}，并在 filters 里声明同 key 的筛选器；每个 key 只能出现一次`;
}
