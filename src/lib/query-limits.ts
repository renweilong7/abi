/** 平台级查询限制与看板日期预置（客户端/服务端共用） */
import type { DatePreset } from "@/types/dashboard";

export const QUERY_MAX_ROWS_MIN = 1;
export const QUERY_MAX_ROWS_MAX = 1000;
export const QUERY_MAX_ROWS_DEFAULT = 1000;

export const DASHBOARD_MAX_DATE_SPAN_DAYS_MIN = 1;
export const DASHBOARD_MAX_DATE_SPAN_DAYS_MAX = 3650;
export const DASHBOARD_MAX_DATE_SPAN_DAYS_DEFAULT = 366;

export const DASHBOARD_DEFAULT_DATE_PRESET: DatePreset = "last_30d";

export const DATE_PRESET_LABELS: Record<DatePreset, string> = {
  today: "今天",
  yesterday: "昨天",
  last_7d: "近 7 天",
  last_30d: "近 30 天",
  last_90d: "近 90 天",
  this_month: "本月",
  last_month: "上月",
};

/** 预置日期可能覆盖的最大自然日数（逗号表示跨月，取最坏值） */
export const DATE_PRESET_MAX_DAYS: Record<DatePreset, number> = {
  today: 1,
  yesterday: 1,
  last_7d: 7,
  last_30d: 30,
  last_90d: 90,
  this_month: 31,
  last_month: 31,
};

export function datePresetMaxDays(preset: DatePreset): number {
  return DATE_PRESET_MAX_DAYS[preset] ?? 1;
}

function parseDay(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const t = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(t) ? t : null;
}

/** 两个 YYYY-MM-DD 之间相差的自然日数（end - start） */
export function calendarDaysBetween(start: string, end: string): number | null {
  const a = parseDay(start);
  const b = parseDay(end);
  if (a === null || b === null) return null;
  return Math.round((b - a) / 86_400_000);
}

/** from/to 都是包含端点的日期，返回包含天数 */
export function inclusiveDateSpanDays(from: string, to: string): number | null {
  const diff = calendarDaysBetween(from, to);
  return diff === null ? null : diff + 1;
}
