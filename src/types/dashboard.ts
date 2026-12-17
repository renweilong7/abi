/**
 * 个人看板的前后端共享类型。
 *
 * 这些形状是 ChartDefinition 的**契约**：服务端用 Zod 校验（server/dashboard/spec.ts），
 * 前端只用于渲染与请求（不 import 服务端模块）。两边改字段必须同步。
 */

export const DATE_PRESETS = ["today", "yesterday", "last_7d", "last_30d", "last_90d", "this_month", "last_month"] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

export type DateRangeValue = {
  preset?: DatePreset;
  /** 包含起始日，YYYY-MM-DD */
  from?: string;
  /** 包含结束日，YYYY-MM-DD（服务端转成半开区间） */
  to?: string;
};

export type FilterValue = DateRangeValue | string | string[] | number | number[] | null;

type BaseFilterDef = {
  key: string;
  label: string;
  /** 被筛选的 SQL 表达式，例如 o.paid_at / o.region */
  expression: string;
  required?: boolean;
  /** false = 预声明的筛选槽位，默认不显示；目前先保留给手动编辑 */
  active?: boolean;
  /** 显式绑定到看板级筛选分组；同组图表共享顶部筛选值 */
  dashboardKey?: string;
};

export type DateRangeFilterDef = BaseFilterDef & {
  kind: "date_range";
  defaultValue?: DateRangeValue;
  /** 时间字段类型：DATE 用 date，timestamp 用 timestamp */
  columnType?: "date" | "timestamp";
  timeZone?: string;
};

/** 动态候选：一条只读 SQL，按当前查看者的权限实时执行 */
export type DynamicFilterOptions = {
  sql: string;
  valueColumn: string;
};

export type EnumOptions = string[] | DynamicFilterOptions;

export function isDynamicFilterOptions(options: EnumOptions): options is DynamicFilterOptions {
  return !Array.isArray(options);
}

export type EnumFilterDef = BaseFilterDef & {
  kind: "enum";
  operator?: "eq" | "in";
  defaultValue?: string | string[];
  /** 静态候选值，或一条只读 distinct 查询 */
  options: EnumOptions;
};

export type FilterOptionsResponse = {
  key: string;
  values: string[];
  truncated?: boolean;
};

export type NumberFilterDef = BaseFilterDef & {
  kind: "number";
  operator?: "eq" | "gt" | "gte" | "lt" | "lte" | "between";
  defaultValue?: number | number[];
};

export type TextFilterDef = BaseFilterDef & {
  kind: "text";
  operator?: "contains" | "eq";
  defaultValue?: string;
};

export type FilterDef = DateRangeFilterDef | EnumFilterDef | NumberFilterDef | TextFilterDef;

export type ChartType = "line" | "bar" | "area" | "kpi" | "table";

export type ChartSeries = {
  field: string;
  label?: string;
  format?: "number" | "currency" | "percent";
};

export type ChartSpec = {
  type: ChartType;
  x?: { field: string; label?: string; kind?: "time" | "category" };
  series: ChartSeries[];
  stacked?: boolean;
  columns?: { field: string; label?: string }[];
};

export type TimeGrain = "day" | "week" | "month";

export type ChartQuery = {
  sqlTemplate: string;
  filters: FilterDef[];
  /** 可选：{{b:time}} 对应的时间桶表达式白名单（Agent 保存，用户只能切换） */
  buckets?: Record<TimeGrain, string>;
};

export type ChartMeta = {
  createdBy?: string;
  source?: "agent" | "chat" | "manual" | "repair";
  prompt?: string;
  conversationId?: string;
  assumptions?: string[];
  definitionRefs?: DefinitionRef[];
};

export type DefinitionRef = {
  definitionId: string;
  key: string;
  name: string;
  version: string;
  semanticHash: string;
  statusAtBuild?: string;
  enabledAtBuild?: boolean;
  snapshot?: {
    definition: string;
    effectiveFrom: number;
    inputs: { alias: string; fieldId: string }[];
  };
};

export type ChartHealth = {
  status: "ok" | "invalid";
  reason?: string;
  checkedAt?: number;
};

export type DashboardChart = {
  id: string;
  title: string;
  description: string;
  datasourceId: string;
  datasourceName?: string;
  query: ChartQuery;
  chart: ChartSpec;
  /** 最近一次校验的 SQL 结果列（手动编辑编码的字段候选） */
  columns: { name: string; type: string }[];
  meta: ChartMeta;
  health?: ChartHealth;
  version: number;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
};

export type ChartVersionSummary = {
  version: number;
  title: string;
  chartType?: ChartSpec["type"];
  actorType: string;
  actorId: string;
  actorName?: string;
  reason: string;
  createdAt: number;
  current: boolean;
};

export type DashboardItem = {
  id: string;
  chartId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
  pinnedAt: number;
};

export type DashboardPayload = {
  dashboard: {
    id: string;
    name: string;
    layoutRev: number;
  };
  charts: DashboardChart[];
  items: DashboardItem[];
};

export type ChartColumn = { name: string; type: string };

export type ChartDataMeta = {
  executedAt: number;
  durationMs: number;
  rowCount: number;
  cached?: boolean;
  /** 本次取数时确认的图表健康状态（扫描主动标记 / 成功取数后恢复） */
  health?: ChartHealth;
  /** 当前口径与建图快照的比较结果 */
  /** 当前口径与建图快照的比较结果 */
  definitionChecks?: DefinitionChange[];
  /** 当前日期筛选最终解析出的区间（用于 UI 展示实际范围） */
  resolvedDates?: Record<string, { start: string; end: string }>;
};

export type DefinitionChange = {
  definitionId: string;
  key?: string;
  name?: string;
  /** 建图时锁定的版本 */
  version?: string;
  status: "ok" | "changed" | "disabled" | "deprecated" | "deleted";
  message?: string;
  /** 当前口径内容（用于差异预览；已删除时不存在） */
  currentDefinition?: string;
  currentVersion?: string;
  currentEffectiveFrom?: number;
  currentInputs?: { alias: string; fieldId: string }[];
};

export type ChartDataResponse = {
  chartId: string;
  version: number;
  columns: ChartColumn[];
  rows: Record<string, unknown>[];
  warnings: string[];
  meta: ChartDataMeta;
  error?: { code: string; message: string; hints?: string[] };
};
