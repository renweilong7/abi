/**
 * 看板级条件筛选（纯函数，客户端与服务端共用）。
 *
 * 绑定方式是「每个卡片筛选器显式声明 dashboardKey」：同 key 的已固定图表共享一个
 * 顶部筛选值。分组只按显式 dashboardKey，不按 filter key / label 自动合并。
 * 只支持静态枚举、数值、文本；日期筛选继续由顶部日期条统一控制。
 */
import type { DashboardChart, DashboardItem, FilterDef, FilterValue } from "@/types/dashboard";
import { isDynamicFilterOptions } from "@/types/dashboard";

export type DashboardBindingInfo = {
  key: string;
  kind: "enum" | "number" | "text";
  operator: string;
  options?: string[];
  signature: string;
};

export type DashboardFilterGroup = DashboardBindingInfo & {
  label: string;
  defaultValue: FilterValue;
  /** 显式绑定到该分组的已固定图表 */
  chartIds: string[];
};

export function dashboardBindingInfo(filter: FilterDef): DashboardBindingInfo | null {
  if (!filter.dashboardKey) return null;
  if (filter.kind === "date_range") return null;
  if (filter.kind === "enum") {
    if (isDynamicFilterOptions(filter.options)) return null;
    const operator = filter.operator ?? "in";
    const options = [...new Set(filter.options)].sort();
    return {
      key: filter.dashboardKey,
      kind: "enum",
      operator,
      options,
      signature: JSON.stringify(["enum", operator, options]),
    };
  }
  if (filter.kind === "number") {
    const operator = filter.operator ?? "eq";
    return {
      key: filter.dashboardKey,
      kind: "number",
      operator,
      signature: JSON.stringify(["number", operator]),
    };
  }
  const operator = filter.operator ?? "contains";
  return {
    key: filter.dashboardKey,
    kind: "text",
    operator,
    signature: JSON.stringify(["text", operator]),
  };
}

function normalizeDefault(filter: FilterDef): FilterValue {
  if (filter.kind === "enum") {
    const v = filter.defaultValue;
    if (Array.isArray(v)) return v.map(String);
    if (typeof v === "string" && v) return [v];
    return [];
  }
  if (filter.kind === "number") {
    const v = filter.defaultValue;
    if (Array.isArray(v)) return v.map(Number);
    if (typeof v === "number") return v;
    return null;
  }
  if (filter.kind === "text") return typeof filter.defaultValue === "string" ? filter.defaultValue : "";
  return null;
}

type GroupAccumulator = DashboardFilterGroup & { chartIdSet: Set<string> };

export function deriveDashboardFilterGroups(
  charts: DashboardChart[],
  items: DashboardItem[],
): DashboardFilterGroup[] {
  const pinned = new Set(items.filter((i) => i.visible).map((i) => i.chartId));
  const groups = new Map<string, GroupAccumulator>();
  // 按图表 id 排序，避免 payload 的更新时间排序变化影响分组标题/默认值
  const ordered = [...charts].sort((a, b) => a.id.localeCompare(b.id));
  for (const chart of ordered) {
    if (!pinned.has(chart.id)) continue;
    for (const filter of chart.query.filters) {
      if (filter.active === false || !filter.dashboardKey) continue;
      const info = dashboardBindingInfo(filter);
      if (!info) continue;
      const existing = groups.get(info.key);
      if (!existing) {
        groups.set(info.key, {
          ...info,
          label: filter.label,
          defaultValue: normalizeDefault(filter),
          chartIds: [chart.id],
          chartIdSet: new Set([chart.id]),
        });
      } else if (existing.signature === info.signature && !existing.chartIdSet.has(chart.id)) {
        existing.chartIdSet.add(chart.id);
        existing.chartIds.push(chart.id);
      }
    }
  }
  return [...groups.values()]
    .map(({ chartIdSet, ...g }) => g)
    .sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}
