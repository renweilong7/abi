/**
 * 图表定义的 Zod schema（ChartDefinition）
 *
 * 保存前、每次手动编辑/Agent 修改时都用它校验。真正的「能不能执行」还要过
 * compile.ts（筛选占位展开）和受治理 SQL 执行。
 */
import { z } from "zod";
import { DATE_PRESETS } from "@/types/dashboard";

export const dateRangeValueSchema = z
  .object({
    preset: z.enum(DATE_PRESETS).optional().describe("相对日期预设（today/yesterday/last_7d/last_30d/last_90d/this_month/last_month）；与 from/to 互斥"),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD").optional().describe("起始日（包含），YYYY-MM-DD；与 to 一起使用"),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD").optional().describe("结束日（包含），YYYY-MM-DD"),
  })
  .strict()
  .refine(
    (v) => (v.preset ? v.from === undefined && v.to === undefined : Boolean(v.from && v.to)),
    { message: "日期筛选要么给 preset，要么同时给 from 和 to" },
  );

const enumValueSchema = z.union([z.string().max(200), z.array(z.string().max(200)).max(200)]);
const finiteNumber = z.number().refine((n) => Number.isFinite(n), { message: "必须是有限数字" });
const numberValueSchema = z.union([finiteNumber, z.array(finiteNumber)]).describe("单个数值，或 between 时的 [最小, 最大]");
const filterValueSchema = z.union([dateRangeValueSchema, enumValueSchema, finiteNumber, z.array(finiteNumber), z.null()]);

const filterKey = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, "筛选 key 需以字母开头，仅含字母、数字、下划线")
  .describe("筛选器 key：SQL 模板里对应 {{f:key}}，每个 key 只能出现一次");

const dashboardKey = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, "看板筛选分组 key 需以字母开头，仅含字母、数字、下划线")
  .describe(
    "可选：显式绑定到看板级筛选分组。同 key 的已固定图表共享顶部筛选值；同组必须同 kind/operator（枚举还须同静态 options），日期筛选不支持",
  );

export const dateFilterSchema = z
  .object({
    key: filterKey,
    label: z.string().min(1).max(60).describe("筛选器在界面上的名称"),
    kind: z.literal("date_range"),
    expression: z.string().min(1).max(500).describe("被筛选的 SQL 表达式（全限定列，如 o.paid_at）"),
    columnType: z.enum(["date", "timestamp"]).optional().describe("时间字段类型：DATE 用 date，timestamp 用 timestamp"),
    timeZone: z.string().max(80).optional().describe("该日期字段的 IANA 时区；省略则用查看者时区"),
    required: z.boolean().optional().describe("是否必填；枚举筛选为空表示不筛选"),
    active: z.boolean().optional().describe("false = 预声明但隐藏的筛选槽位；不启用时谓词为空"),
    defaultValue: dateRangeValueSchema.optional().describe("默认日期范围；推荐 {preset: 'last_30d'}"),
  })
  .strict();

export const dynamicFilterOptionsSchema = z
  .object({
    sql: z.string().min(1).max(20000).describe("单条只读查询，返回候选值；例如 SELECT DISTINCT region FROM orders ORDER BY 1"),
    valueColumn: z.string().min(1).max(120).describe("结果中作为候选值的列名"),
  })
  .strict();

export const enumOptionsSchema = z
  .union([z.array(z.string().max(200)).min(1).max(500), dynamicFilterOptionsSchema])
  .describe(
    "候选值：静态字符串数组，或 {sql, valueColumn} 动态查询（按当前查看者权限实时执行；不支持 {{f:key}} 占位符）",
  );

export const enumFilterSchema = z
  .object({
    key: filterKey,
    label: z.string().min(1).max(60).describe("筛选器在界面上的名称"),
    kind: z.literal("enum"),
    expression: z.string().min(1).max(500).describe("被筛选的 SQL 维度表达式，如 o.region"),
    operator: z.enum(["eq", "in"]).optional().describe("in（默认，多选）或 eq（单选）"),
    options: enumOptionsSchema,
    required: z.boolean().optional(),
    active: z.boolean().optional(),
    dashboardKey: dashboardKey.optional(),
    defaultValue: enumValueSchema.optional().describe("默认值；空串/空数组表示全部"),
  })
  .strict();

export const numberFilterSchema = z
  .object({
    key: filterKey,
    label: z.string().min(1).max(60).describe("筛选器在界面上的名称"),
    kind: z.literal("number"),
    expression: z.string().min(1).max(500).describe("被筛选的数值表达式，如 o.paid_amount / SUM(o.amount)"),
    operator: z.enum(["eq", "gt", "gte", "lt", "lte", "between"]).optional().describe("比较运算符；缺省 eq，between 需要 [最小, 最大]"),
    required: z.boolean().optional(),
    active: z.boolean().optional(),
    dashboardKey: dashboardKey.optional(),
    defaultValue: numberValueSchema.optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.defaultValue === undefined) return;
    const between = (f.operator ?? "eq") === "between";
    if (between && (!Array.isArray(f.defaultValue) || f.defaultValue.length !== 2)) {
      ctx.addIssue({ code: "custom", message: "between 运算符的默认值必须是长度为 2 的数值数组", path: ["defaultValue"] });
    }
    if (!between && Array.isArray(f.defaultValue)) {
      ctx.addIssue({ code: "custom", message: "只有 between 运算符可以使用数组默认值", path: ["defaultValue"] });
    }
  });

export const textFilterSchema = z
  .object({
    key: filterKey,
    label: z.string().min(1).max(60).describe("筛选器在界面上的名称"),
    kind: z.literal("text"),
    expression: z.string().min(1).max(500).describe("被筛选的文本表达式，如 o.channel"),
    operator: z.enum(["contains", "eq"]).optional().describe("contains（默认，LIKE 包含）或 eq（等于）"),
    required: z.boolean().optional(),
    active: z.boolean().optional(),
    dashboardKey: dashboardKey.optional(),
    defaultValue: z.string().max(1000).optional().describe("默认文本值；空串表示不筛选"),
  })
  .strict();

export const filterDefSchema = z.discriminatedUnion("kind", [
  dateFilterSchema,
  enumFilterSchema,
  numberFilterSchema,
  textFilterSchema,
]);

export const chartSeriesSchema = z
  .object({
    field: z.string().min(1).max(120).describe("结果列名（必须与 SQL 的 AS 别名完全一致）"),
    label: z.string().max(80).optional().describe("图例/指标显示名"),
    format: z.enum(["number", "currency", "percent"]).optional().describe("数值格式；percent 的值是比例（0.35 = 35%）"),
  })
  .strict();

export const chartSpecSchema = z
  .object({
    type: z.enum(["line", "bar", "area", "kpi", "table"]).describe("图表类型：line/bar/area 是趋势/对比图，kpi 必须是单行单指标，table 展示明细"),
    x: z
      .object({
        field: z.string().min(1).max(120).describe("X 轴字段（结果列名）"),
        label: z.string().max(80).optional().describe("X 轴显示名"),
        kind: z.enum(["time", "category"]).optional().describe("time = 时间轴，category = 分类轴"),
      })
      .strict()
      .optional(),
    series: z.array(chartSeriesSchema).max(8).default([]).describe("数值系列；line/bar/area 至少 1 个，kpi 恰好 1 个"),
    stacked: z.boolean().optional().describe("柱状/面积图是否堆叠"),
    columns: z
      .array(z.object({ field: z.string().min(1).max(120), label: z.string().max(80).optional() }).strict())
      .max(80)
      .optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.type === "line" || c.type === "bar" || c.type === "area") {
      if (!c.x) ctx.addIssue({ code: "custom", message: "折线/柱状/面积图必须声明 x 轴字段", path: ["x"] });
      if (c.series.length === 0) ctx.addIssue({ code: "custom", message: "至少需要一个 series 字段", path: ["series"] });
    }
    if (c.type === "kpi") {
      if (c.series.length !== 1) ctx.addIssue({ code: "custom", message: "KPI 图只能有一个 series 字段", path: ["series"] });
    }
    if (c.type === "table" && c.columns && c.columns.length === 0) {
      ctx.addIssue({ code: "custom", message: "table 的 columns 不能为空", path: ["columns"] });
    }
  });

export const timeGrainSchema = z.enum(["day", "week", "month"]);

const bucketExpression = z
  .string()
  .min(1)
  .max(500)
  .refine((s) => !s.includes("{{") && !s.includes("}}"), { message: "时间桶表达式里不能再嵌套 {{...}} 占位符" });

export const chartBucketsSchema = z
  .object({
    day: bucketExpression.describe("按日的 SQL 时间桶表达式，例如 DATE_TRUNC('day', o.paid_at)"),
    week: bucketExpression.describe("按周的 SQL 时间桶表达式"),
    month: bucketExpression.describe("按月的 SQL 时间桶表达式"),
  })
  .strict();

export const chartQuerySchema = z
  .object({
    sqlTemplate: z
      .string()
      .min(1)
      .max(30000)
      .describe("单条 SELECT/WITH 模板；用户筛选通过 {{f:key}} 进入，每个 key 恰好一次；可选一个 {{b:time}} 时间桶占位；返回图表就绪行，≤1000 行"),
    filters: z.array(filterDefSchema).max(30).default([]).describe("筛选器声明；key 必须与 SQL 中的 {{f:key}} 一一对应"),
    buckets: chartBucketsSchema
      .optional()
      .describe(
        "可选：如果 SQL 使用 {{b:time}} 表示时间桶，必须提供 day/week/month 三段已校验的表达式；用户只能在这三者间切换",
      ),
  })
  .strict()
  .superRefine((q, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < q.filters.length; i++) {
      const key = q.filters[i]!.key;
      if (seen.has(key)) ctx.addIssue({ code: "custom", message: `筛选 key 重复：${key}`, path: ["filters", i, "key"] });
      seen.add(key);
    }
    const dates = q.filters.filter((f) => f.kind === "date_range");
    if (dates.length > 1) {
      ctx.addIssue({ code: "custom", message: "一张图表最多只能声明一个日期筛选器", path: ["filters"] });
    }
  });

/** 前端/Agent 提交给创建/更新图表的完整定义（不含 id/owner） */
export const chartDefinitionInputSchema = z
  .object({
    title: z.string().min(1).max(80).describe("图表标题"),
    description: z.string().max(500).optional().describe("一句话说明这张图看什么"),
    datasourceId: z.string().min(1).max(80).describe("物理数据源 id（不能是 workspace）"),
    query: chartQuerySchema.describe("SQL 模板与筛选器声明"),
    chart: chartSpecSchema.describe("图表类型、X 轴与数值系列"),
    /** 引用的业务口径 id（由 Agent 显式声明） */
    definitionRefs: z.array(z.string().min(1).max(80)).max(20).optional().describe("你实际依据的业务口径 id 列表（search_assets 返回）；没有就省略"),
    assumptions: z.array(z.string().max(300)).max(20).optional().describe("你做的口径假设，会展示给用户"),
  })
  .strict();

export const chartCreateToolInputSchema = chartDefinitionInputSchema.extend({
  /** 可选：说明为什么建这张图，写入版本记录 */
  reason: z.string().max(500).optional().describe("为什么建/改这张图（写入版本记录）"),
});

export const chartUpdateToolInputSchema = chartCreateToolInputSchema.extend({
  chartId: z.string().min(1).max(80).describe("要修改的图表 id"),
  baseVersion: z.number().int().min(1).describe("get_chart 返回的当前版本；与服务器不一致会被拒绝"),
});


/** 手动编辑：只允许改展示/筛选器配置，SQL 模板与筛选表达式不可变 */
export const filterConfigPatchSchema = z
  .object({
    key: filterKey,
    label: z.string().min(1).max(60).optional(),
    active: z.boolean().optional(),
    /** null = 清除默认值 */
    defaultValue: filterValueSchema.nullable().optional(),
    /** null = 解除看板级绑定 */
    dashboardKey: dashboardKey.nullable().optional(),
    operator: z
      .enum(["eq", "in", "gt", "gte", "lt", "lte", "between", "contains"])
      .optional(),
  })
  .strict();

export const chartEditInputSchema = z
  .object({
    baseVersion: z.number().int().min(1),
    title: z.string().min(1).max(80).optional(),
    description: z.string().max(500).optional(),
    chart: chartSpecSchema.optional(),
    filters: z.array(filterConfigPatchSchema).max(30).optional(),
  })
  .strict();

export type ChartEditInput = z.infer<typeof chartEditInputSchema>;

export const chartDataRequestSchema = z
  .object({
    filters: z.record(z.string(), filterValueSchema).optional(),
    timeZone: z.string().max(80).optional(),
    /** 时间粒度：仅当图表定义了 buckets 时生效；缺省 day */
    bucket: timeGrainSchema.optional(),
    /** 手动刷新：绕过 TTL 缓存 */
    refresh: z.boolean().optional(),
  })
  .strict();

export const layoutSaveSchema = z
  .object({
    layoutRev: z.number().int().min(1),
    items: z
      .array(
        z
          .object({
            chartId: z.string().min(1).max(80),
            x: z.number().int().min(0).max(23),
            y: z.number().int().min(0).max(4095),
            w: z.number().int().min(1).max(24),
            h: z.number().int().min(1).max(200),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

export type ChartDefinitionInput = z.infer<typeof chartDefinitionInputSchema>;
export type ChartDataRequest = z.infer<typeof chartDataRequestSchema>;
export type LayoutSaveInput = z.infer<typeof layoutSaveSchema>;
