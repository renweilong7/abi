"use client";

/**
 * 图表渲染：输入始终是服务端返回的「图表就绪」行 + ChartSpec。
 * 不在前端做聚合/过滤，也不读取 SQL。
 */
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ChartSpec, ChartSeries } from "@/types/dashboard";

const COLORS = ["#1e40af", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#475569", "#0891b2", "#65a30d"];

const fmtCache = new Map<string, Intl.NumberFormat>();
function numberFormat(kind?: ChartSeries["format"]): Intl.NumberFormat {
  const key = kind ?? "number";
  let f = fmtCache.get(key);
  if (!f) {
    f =
      key === "currency"
        ? new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", maximumFractionDigits: 2 })
        : key === "percent"
          ? new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 })
          : new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
    fmtCache.set(key, f);
  }
  return f;
}

export function formatChartValue(value: unknown, format?: ChartSeries["format"]): string {
  if (value == null || value === "") return "—";
  const n = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(n)) return numberFormat(format).format(n);
  return String(value);
}

function compactNumber(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? "");
  const abs = Math.abs(n);
  if (abs >= 1e8) return `${(n / 1e8).toFixed(1)}亿`;
  if (abs >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
  return numberFormat().format(n);
}

function seriesName(s: ChartSeries): string {
  return s.label || s.field;
}

function formatLookup(spec: ChartSpec): Map<string, ChartSeries["format"] | undefined> {
  const map = new Map<string, ChartSeries["format"] | undefined>();
  for (const s of spec.series) {
    map.set(seriesName(s), s.format);
    map.set(s.field, s.format);
  }
  return map;
}

function ChartFrame({ children }: { children: React.ReactNode }) {
  return <div className="h-full w-full min-w-0">{children}</div>;
}

function EmptyChart() {
  return <div className="flex h-full items-center justify-center text-[12.5px] text-slate-400">当前条件下无数据</div>;
}

export function ChartView({
  spec,
  rows,
  columns,
}: {
  spec: ChartSpec;
  rows: Record<string, unknown>[];
  columns: { name: string; type: string }[];
}) {
  if (rows.length === 0) return <EmptyChart />;

  if (spec.type === "kpi") {
    const s = spec.series[0];
    if (!s) return <EmptyChart />;
    return (
      <div className="flex h-full flex-col justify-center">
        <p className="text-[12px] text-slate-500">{s.label || s.field}</p>
        <p className="num mt-1 text-[30px] font-semibold leading-none tracking-tight text-slate-900">
          {formatChartValue(rows[0]?.[s.field], s.format)}
        </p>
      </div>
    );
  }

  if (spec.type === "table") {
    const cols = spec.columns?.length
      ? spec.columns.map((c) => ({ field: c.field, label: c.label || c.field }))
      : columns.map((c) => ({ field: c.name, label: c.name }));
    const formats = formatLookup(spec);
    const limit = 500;
    const visible = rows.slice(0, limit);
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-slate-100">
          <table className="data-table">
            <thead className="sticky top-0 z-[1] bg-white">
              <tr>
                {cols.map((c) => (
                  <th key={c.field}>{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((row, i) => (
                <tr key={i}>
                  {cols.map((c) => (
                    <td key={c.field} className={formats.get(c.field) ? "num" : undefined}>
                      {formats.get(c.field) ? formatChartValue(row[c.field], formats.get(c.field)) : String(row[c.field] ?? "—")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length > limit && (
          <p className="mt-1 text-[11px] text-slate-400">共 {rows.length} 行，表格仅展示前 {limit} 行</p>
        )}
      </div>
    );
  }

  const x = spec.x;
  if (!x || spec.series.length === 0) return <EmptyChart />;
  const formats = formatLookup(spec);

  const common = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
      <XAxis
        dataKey={x.field}
        tick={{ fontSize: 11, fill: "#64748b" }}
        tickLine={false}
        axisLine={{ stroke: "#cbd5e1" }}
        minTickGap={24}
        tickFormatter={x.kind === "time" ? (v: unknown) => String(v).slice(0, 10) : undefined}
      />
      <YAxis
        tick={{ fontSize: 11, fill: "#64748b" }}
        tickLine={false}
        axisLine={false}
        width={52}
        tickFormatter={compactNumber}
      />
      <Tooltip
        formatter={(value: unknown, name: unknown) => [formatChartValue(value, formats.get(String(name))), String(name)]}
        labelFormatter={(label: unknown) => String(label ?? "")}
        contentStyle={{
          borderRadius: 8,
          borderColor: "#e2e8f0",
          fontSize: 12,
          boxShadow: "0 8px 24px rgba(15,23,42,.08)",
        }}
      />
      {spec.series.length > 1 && (
        <Legend wrapperStyle={{ fontSize: 12 }} iconType="plainline" />
      )}
    </>
  );

  if (spec.type === "bar") {
    return (
      <ChartFrame>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
            {common}
            {spec.series.map((s, i) => (
              <Bar
                key={s.field}
                dataKey={s.field}
                name={seriesName(s)}
                fill={COLORS[i % COLORS.length]}
                stackId={spec.stacked ? "a" : undefined}
                radius={spec.stacked ? undefined : [3, 3, 0, 0]}
                isAnimationActive={false}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </ChartFrame>
    );
  }

  if (spec.type === "area") {
    return (
      <ChartFrame>
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={rows} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
            {common}
            {spec.series.map((s, i) => (
              <Area
                key={s.field}
                type="monotone"
                dataKey={s.field}
                name={seriesName(s)}
                stroke={COLORS[i % COLORS.length]}
                fill={COLORS[i % COLORS.length]}
                fillOpacity={0.16}
                stackId={spec.stacked ? "a" : undefined}
                strokeWidth={2}
                isAnimationActive={false}
              />
            ))}
          </AreaChart>
        </ResponsiveContainer>
      </ChartFrame>
    );
  }

  return (
    <ChartFrame>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={rows} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          {common}
          {spec.series.map((s, i) => (
            <Line
              key={s.field}
              type="monotone"
              dataKey={s.field}
              name={seriesName(s)}
              stroke={COLORS[i % COLORS.length]}
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </ChartFrame>
  );
}
