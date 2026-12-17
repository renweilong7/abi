/**
 * 看板服务：图表定义 CRUD、版本、固定、布局。
 *
 * 图表定义的执行与安全在 execute.ts / execute_sql.ts；这里只做持久化与所有权校验。
 */
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/server/db";
import {
  chartDefinitionRefs,
  chartVersions,
  charts,
  dashboardItems,
  dashboards,
  datasources,
  users,
} from "@/server/db/schema";
import { newId, nowSeconds, parseJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import type { SessionUser } from "@/server/auth";
import type {
  ChartMeta,
  ChartQuery,
  ChartSpec,
  DashboardChart,
  ChartDataResponse,
  ChartHealth,
  ChartVersionSummary,
  DashboardPayload,
  DefinitionRef,
  FilterOptionsResponse,
  FilterValue,
  TimeGrain,
} from "@/types/dashboard";
import { isDynamicFilterOptions } from "@/types/dashboard";
import { dashboardBindingInfo } from "@/lib/dashboard-filter-bindings";
import { getSettings } from "@/server/settings";
import { chartDefinitionInputSchema, chartQuerySchema, chartSpecSchema, filterDefSchema, chartEditInputSchema, layoutSaveSchema, type LayoutSaveInput, type ChartDefinitionInput, type ChartEditInput } from "./spec";
import { ChartError } from "./errors";
import { buildDefinitionRefs, checkDefinitionRefs } from "./definition-refs";
import { executeChart, runChartOptionsQuery, validateChartBuckets } from "./execute";
import { compileChartQuery } from "./compile";
import { cachedChartData } from "./cache";
import { acquireChartSlot } from "./limiter";
import { buildToolContext } from "@/server/tools/context-builder";

const DEFAULT_LAYOUT: Record<string, { w: number; h: number }> = {
  kpi: { w: 6, h: 5 },
  table: { w: 12, h: 9 },
  line: { w: 12, h: 8 },
  bar: { w: 12, h: 8 },
  area: { w: 12, h: 8 },
};

/** 默认看板 id 由用户稳定派生，并发首次访问也不会创建出两块默认看板 */
export function defaultDashboardId(userId: string): string {
  return `dash_${createHash("sha1").update(userId).digest("hex").slice(0, 16)}`;
}

export async function ensureDefaultDashboard(userId: string) {
  const id = defaultDashboardId(userId);
  const now = nowSeconds();
  await db
    .insert(dashboards)
    .values({ id, userId, name: "我的看板", isDefault: 1, layoutRev: 1, createdAt: now, updatedAt: now })
    .onConflictDoNothing();
  const [row] = await db.select().from(dashboards).where(eq(dashboards.id, id)).limit(1);
  if (!row) throw new ChartError("无法创建默认看板", "execution_failed");
  return row;
}

function parseQuery(raw: string): ChartQuery {
  const parsed = chartQuerySchema.safeParse(parseJson<unknown>(raw, {}));
  if (!parsed.success) throw new ChartError(`图表查询定义损坏：${parsed.error.issues[0]?.message ?? "未知错误"}`, "invalid_definition");
  return parsed.data;
}

function parseChart(raw: string): ChartSpec {
  const parsed = chartSpecSchema.safeParse(parseJson<unknown>(raw, {}));
  if (!parsed.success) throw new ChartError(`图表规格损坏：${parsed.error.issues[0]?.message ?? "未知错误"}`, "invalid_definition");
  return parsed.data;
}

function parseMeta(raw: string): ChartMeta {
  return parseJson<ChartMeta>(raw, {});
}

function parseHealth(raw: string): ChartHealth {
  const parsed = parseJson<Partial<ChartHealth>>(raw, {});
  if (parsed.status === "invalid") {
    return {
      status: "invalid",
      ...(parsed.reason ? { reason: String(parsed.reason) } : {}),
      ...(parsed.checkedAt ? { checkedAt: Number(parsed.checkedAt) } : {}),
    };
  }
  return { status: "ok", ...(parsed.checkedAt ? { checkedAt: Number(parsed.checkedAt) } : {}) };
}

function toDashboardChart(
  row: typeof charts.$inferSelect,
  pinned: boolean,
  datasourceName: string | undefined,
): DashboardChart {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    datasourceId: row.datasourceId,
    ...(datasourceName ? { datasourceName } : {}),
    query: parseQuery(row.queryJson),
    chart: parseChart(row.chartJson),
    columns: parseJson<{ name: string; type: string }[]>(row.columnsJson, []),
    meta: parseMeta(row.metaJson),
    health: parseHealth(row.healthJson),
    version: row.currentVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    pinned,
  };
}

async function datasourceNames(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: datasources.id, name: datasources.name })
    .from(datasources)
    .where(inArray(datasources.id, unique));
  return new Map(rows.map((r) => [r.id, r.name]));
}

export async function getDashboardPayload(user: { id: string }): Promise<DashboardPayload> {
  const dashboard = await ensureDefaultDashboard(user.id);

  const [chartRows, itemRows] = await Promise.all([
    db
      .select()
      .from(charts)
      .where(and(eq(charts.userId, user.id), eq(charts.deletedAt, 0)))
      .orderBy(desc(charts.updatedAt)),
    db.select().from(dashboardItems).where(eq(dashboardItems.dashboardId, dashboard.id)).orderBy(dashboardItems.y, dashboardItems.x),
  ]);
  const names = await datasourceNames(chartRows.map((c) => c.datasourceId));
  const pinned = new Set(itemRows.map((i) => i.chartId));

  return {
    dashboard: { id: dashboard.id, name: dashboard.name, layoutRev: dashboard.layoutRev },
    charts: chartRows.map((row) => toDashboardChart(row, pinned.has(row.id), names.get(row.datasourceId))),
    items: itemRows.map((i) => ({
      id: i.id,
      chartId: i.chartId,
      x: i.x,
      y: i.y,
      w: i.w,
      h: i.h,
      visible: i.visible === 1,
      pinnedAt: i.pinnedAt,
    })),
  };
}

export async function getChartForUser(userId: string, chartId: string) {
  const [row] = await db
    .select()
    .from(charts)
    .where(and(eq(charts.id, chartId), eq(charts.userId, userId), eq(charts.deletedAt, 0)))
    .limit(1);
  if (!row) throw new ChartError("图表不存在", "not_found");
  return row;
}

export async function getChartDetailForUser(userId: string, chartId: string) {
  const row = await getChartForUser(userId, chartId);
  const rows = await db
    .select({ pinned: sql<number>`count(*)` })
    .from(dashboardItems)
    .where(and(eq(dashboardItems.chartId, chartId), eq(dashboardItems.dashboardId, defaultDashboardId(userId))));
  return toDashboardChart(row, Number(rows[0]?.pinned ?? 0) > 0, undefined);
}

export type ChartSummary = {
  id: string;
  title: string;
  description: string;
  chartType: ChartSpec["type"];
  datasourceId: string;
  datasourceName?: string;
  version: number;
  updatedAt: number;
  pinned: boolean;
  health?: ChartHealth;
};

export async function listChartSummaries(userId: string): Promise<{ dashboard: DashboardPayload["dashboard"]; charts: ChartSummary[] }> {
  const dashboard = await ensureDefaultDashboard(userId);
  const [rows, items] = await Promise.all([
    db
      .select()
      .from(charts)
      .where(and(eq(charts.userId, userId), eq(charts.deletedAt, 0)))
      .orderBy(desc(charts.updatedAt)),
    db.select().from(dashboardItems).where(eq(dashboardItems.dashboardId, dashboard.id)),
  ]);
  const names = await datasourceNames(rows.map((r) => r.datasourceId));
  const pinned = new Set(items.map((i) => i.chartId));
  return {
    dashboard: { id: dashboard.id, name: dashboard.name, layoutRev: dashboard.layoutRev },
    charts: rows.map((row) => {
      const chart = parseChart(row.chartJson);
      return {
        id: row.id,
        title: row.title,
        description: row.description,
        chartType: chart.type,
        datasourceId: row.datasourceId,
        ...(names.get(row.datasourceId) ? { datasourceName: names.get(row.datasourceId) } : {}),
        version: row.currentVersion,
        updatedAt: row.updatedAt,
        pinned: pinned.has(row.id),
        health: parseHealth(row.healthJson),
      };
    }),
  };
}

async function saveDefinitionRefs(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  chartId: string,
  version: number,
  refs: DefinitionRef[],
) {
  await tx.delete(chartDefinitionRefs).where(eq(chartDefinitionRefs.chartId, chartId));
  if (refs.length === 0) return;
  await tx.insert(chartDefinitionRefs).values(
    refs.map((r) => ({
      id: newId("cdr"),
      chartId,
      chartVersion: version,
      definitionId: r.definitionId,
      definitionKey: r.key,
      definitionName: r.name,
      definitionVersion: r.version,
      semanticHash: r.semanticHash,
      snapshotJson: JSON.stringify(r),
      createdAt: nowSeconds(),
    })),
  );
}

function versionSpec(params: {
  title: string;
  description: string;
  datasourceId: string;
  query: ChartQuery;
  chart: ChartSpec;
  meta: ChartMeta;
}) {
  return JSON.stringify(params);
}

export type ChartWriteInput = {
  user: SessionUser;
  input: ChartDefinitionInput;
  actorType: "agent" | "manual" | "repair";
  source: ChartMeta["source"];
  prompt?: string | null;
  conversationId?: string | null;
  reason?: string;
  /** 手动编辑：沿用原口径快照/假设/来源，不按当前口径重新生成指纹 */
  preserveMeta?: ChartMeta;
};

function assertPhysicalDatasource(datasourceId: string): void {
  if (datasourceId === "workspace") {
    throw new ChartError("图表只能查物理数据源，不能使用 workspace/中间结果", "invalid_definition", [
      "把多步计算写成一条 SQL；图表每次加载都要能独立重跑",
    ]);
  }
}

/** 构建期校验（真实执行一次），不写运行记录 */
export async function validateDefinition(params: {
  user: SessionUser;
  datasourceId: string;
  query: ChartQuery;
  chart: ChartSpec;
}) {
  const ctx = await buildToolContext(params.user, { origin: "dashboard", enableAudit: false });
  const draftChart = {
    id: "draft",
    datasourceId: params.datasourceId,
    query: params.query,
    chart: params.chart,
    version: 0,
  } as const;
  const result = await executeChart({
    user: params.user,
    chart: draftChart,
    timeZone: "UTC",
    bucket: params.query.buckets ? "day" : undefined,
    log: false,
    ctx,
  });
  if (params.query.buckets) {
    await validateChartBuckets({ user: params.user, chart: draftChart, ctx });
  }
  // 动态枚举候选也要真实跑一次（按创建者权限），避免保存一个一到下拉就报错的筛选器
  for (const f of params.query.filters) {
    if (f.kind !== "enum" || !isDynamicFilterOptions(f.options)) continue;
    await runChartOptionsQuery({
      user: params.user,
      datasourceId: params.datasourceId,
      sql: f.options.sql,
      valueColumn: f.options.valueColumn,
      ctx,
    });
  }
  return result;
}

/**
 * 看板级筛选绑定校验：同一 dashboardKey 的 kind/operator/静态 options 必须跨图表一致。
 * 只做显式绑定的检查；不按同名自动合并。
 */
async function validateDashboardBindings(params: { userId: string; query: ChartQuery; chartId?: string }): Promise<void> {
  const incoming = new Map<string, { signature: string; label: string }>();
  for (const f of params.query.filters) {
    if (!f.dashboardKey) continue;
    if (f.kind === "enum" && isDynamicFilterOptions(f.options)) {
      throw new ChartError(`看板级筛选「${f.label}」暂不支持动态候选`, "invalid_definition", [
        "改为静态 options，或去掉该筛选器的 dashboardKey",
      ]);
    }
    const info = dashboardBindingInfo(f);
    if (!info) throw new ChartError(`筛选「${f.label}」不能绑定到看板级`, "invalid_definition");
    const prev = incoming.get(info.key);
    if (prev && prev.signature !== info.signature) {
      throw new ChartError(`同一张图里的看板筛选分组「${info.key}」定义不一致`, "invalid_definition");
    }
    if (!prev) incoming.set(info.key, { signature: info.signature, label: f.label });
  }
  if (incoming.size === 0) return;

  const rows = await db
    .select({ id: charts.id, title: charts.title, queryJson: charts.queryJson })
    .from(charts)
    .where(
      and(
        eq(charts.userId, params.userId),
        eq(charts.deletedAt, 0),
        ...(params.chartId ? [ne(charts.id, params.chartId)] : []),
      ),
    );
  for (const row of rows) {
    let query: ChartQuery;
    try {
      query = parseQuery(row.queryJson);
    } catch {
      continue;
    }
    for (const f of query.filters) {
      if (!f.dashboardKey) continue;
      const info = dashboardBindingInfo(f);
      if (!info) continue;
      const ours = incoming.get(info.key);
      if (!ours) continue;
      if (ours.signature !== info.signature) {
        throw new ChartError(
          `看板级筛选「${ours.label}」与图表「${row.title}」的绑定不一致；同组筛选必须使用相同类型、运算符和选项`,
          "invalid_definition",
        );
      }
    }
  }
}

export async function createChartForUser(params: ChartWriteInput) {
  const input = chartDefinitionInputSchema.parse(params.input);
  assertPhysicalDatasource(input.datasourceId);
  const refs = await buildDefinitionRefs(input.definitionRefs);
  const meta: ChartMeta = {
    createdBy: params.user.id,
    source: params.source ?? "agent",
    ...(params.prompt ? { prompt: params.prompt.slice(0, 500) } : {}),
    ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    ...(input.assumptions?.length ? { assumptions: input.assumptions } : {}),
    ...(refs.length ? { definitionRefs: refs } : {}),
  };

  await validateDashboardBindings({ userId: params.user.id, query: input.query });
  const result = await validateDefinition({
    user: params.user,
    datasourceId: input.datasourceId,
    query: input.query,
    chart: input.chart,
  });

  const chartId = newId("chart");
  const version = 1;
  const now = nowSeconds();
  await db.transaction(async (tx) => {
    await tx.insert(charts).values({
      id: chartId,
      userId: params.user.id,
      title: input.title,
      description: input.description ?? "",
      datasourceId: input.datasourceId,
      queryJson: JSON.stringify(input.query),
      chartJson: JSON.stringify(input.chart),
      columnsJson: JSON.stringify(result.columns),
      metaJson: JSON.stringify(meta),
      healthJson: JSON.stringify({ status: "ok", checkedAt: now }),
      currentVersion: version,
      createdAt: now,
      updatedAt: now,
    });
    await tx.insert(chartVersions).values({
      id: newId("cv"),
      chartId,
      version,
      specJson: versionSpec({
        title: input.title,
        description: input.description ?? "",
        datasourceId: input.datasourceId,
        query: input.query,
        chart: input.chart,
        meta,
      }),
      actorId: params.user.id,
      actorType: params.actorType,
      reason: params.reason ?? "",
      createdAt: now,
    });
    await saveDefinitionRefs(tx, chartId, version, refs);
  });

  await logAudit({
    userId: params.user.id,
    actorName: params.user.name,
    action: "chart.create",
    targetType: "chart",
    targetId: chartId,
    detail: JSON.stringify({ title: input.title, datasourceId: input.datasourceId, version, actorType: params.actorType }),
  }).catch(() => undefined);

  return { chartId, version, result, title: input.title };
}

export async function updateChartForUser(params: ChartWriteInput & { chartId: string; baseVersion: number }) {
  const existing = await getChartForUser(params.user.id, params.chartId);
  if (existing.currentVersion !== params.baseVersion) {
    throw new ChartError("图表已被修改，请先读取最新版本", "conflict", [
      "调用 get_chart 重新读取定义后再更新，避免覆盖别人/用户刚做的修改",
    ]);
  }
  const input = chartDefinitionInputSchema.parse(params.input);
  assertPhysicalDatasource(input.datasourceId);
  const refs = params.preserveMeta?.definitionRefs ?? (await buildDefinitionRefs(input.definitionRefs));
  const meta: ChartMeta = params.preserveMeta ?? {
    createdBy: params.user.id,
    source: params.source ?? "agent",
    ...(params.prompt ? { prompt: params.prompt.slice(0, 500) } : {}),
    ...(params.conversationId ? { conversationId: params.conversationId } : {}),
    ...(input.assumptions?.length ? { assumptions: input.assumptions } : {}),
    ...(refs.length ? { definitionRefs: refs } : {}),
  };

  await validateDashboardBindings({ userId: params.user.id, query: input.query, chartId: params.chartId });
  const result = await validateDefinition({
    user: params.user,
    datasourceId: input.datasourceId,
    query: input.query,
    chart: input.chart,
  });

  const nextVersion = params.baseVersion + 1;
  const now = nowSeconds();
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(charts)
      .set({
        title: input.title,
        description: input.description ?? "",
        datasourceId: input.datasourceId,
        queryJson: JSON.stringify(input.query),
        chartJson: JSON.stringify(input.chart),
        columnsJson: JSON.stringify(result.columns),
        metaJson: JSON.stringify(meta),
        healthJson: JSON.stringify({ status: "ok", checkedAt: now }),
        currentVersion: nextVersion,
        updatedAt: now,
      })
      .where(
        and(
          eq(charts.id, params.chartId),
          eq(charts.userId, params.user.id),
          eq(charts.currentVersion, params.baseVersion),
          eq(charts.deletedAt, 0),
        ),
      )
      .returning({ id: charts.id });
    if (updated.length === 0) {
      throw new ChartError("图表已被修改，请重新读取最新版本", "conflict");
    }
    await tx.insert(chartVersions).values({
      id: newId("cv"),
      chartId: params.chartId,
      version: nextVersion,
      specJson: versionSpec({
        title: input.title,
        description: input.description ?? "",
        datasourceId: input.datasourceId,
        query: input.query,
        chart: input.chart,
        meta,
      }),
      actorId: params.user.id,
      actorType: params.actorType,
      reason: params.reason ?? "",
      createdAt: now,
    });
    await saveDefinitionRefs(tx, params.chartId, nextVersion, refs);
  });

  await logAudit({
    userId: params.user.id,
    actorName: params.user.name,
    action: "chart.update",
    targetType: "chart",
    targetId: params.chartId,
    detail: JSON.stringify({ version: nextVersion, actorType: params.actorType, reason: params.reason ?? "" }),
  }).catch(() => undefined);

  return { chartId: params.chartId, version: nextVersion, result, title: input.title };
}

async function defaultDashboardAndChart(userId: string, chartId: string) {
  const dashboard = await ensureDefaultDashboard(userId);
  const row = await getChartForUser(userId, chartId);
  return { dashboard, row };
}

export async function pinChart(userId: string, chartId: string): Promise<DashboardPayload> {
  const { dashboard, row } = await defaultDashboardAndChart(userId, chartId);
  const now = nowSeconds();
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: dashboardItems.id })
      .from(dashboardItems)
      .where(and(eq(dashboardItems.dashboardId, dashboard.id), eq(dashboardItems.chartId, chartId)))
      .limit(1);
    if (!existing) {
      const items = await tx.select().from(dashboardItems).where(eq(dashboardItems.dashboardId, dashboard.id));
      const y = items.reduce((max, i) => Math.max(max, i.y + i.h), 0);
      const chart = parseChart(row.chartJson);
      const size = DEFAULT_LAYOUT[chart.type] ?? DEFAULT_LAYOUT.line;
      await tx.insert(dashboardItems).values({
        id: newId("di"),
        dashboardId: dashboard.id,
        chartId,
        x: 0,
        y,
        w: size.w,
        h: size.h,
        visible: 1,
        pinnedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }
    await tx
      .update(dashboards)
      .set({ layoutRev: dashboard.layoutRev + 1, updatedAt: now })
      .where(eq(dashboards.id, dashboard.id));
  });
  await logAudit({ userId, action: "chart.pin", targetType: "chart", targetId: chartId }).catch(() => undefined);
  return getDashboardPayload({ id: userId });
}

export async function unpinChart(userId: string, chartId: string): Promise<DashboardPayload> {
  const dashboard = await ensureDefaultDashboard(userId);
  await getChartForUser(userId, chartId);
  await db.transaction(async (tx) => {
    await tx
      .delete(dashboardItems)
      .where(and(eq(dashboardItems.dashboardId, dashboard.id), eq(dashboardItems.chartId, chartId)));
    await tx
      .update(dashboards)
      .set({ layoutRev: dashboard.layoutRev + 1, updatedAt: nowSeconds() })
      .where(eq(dashboards.id, dashboard.id));
  });
  await logAudit({ userId, action: "chart.unpin", targetType: "chart", targetId: chartId }).catch(() => undefined);
  return getDashboardPayload({ id: userId });
}

function rectsOverlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export async function saveLayout(user: SessionUser, raw: LayoutSaveInput): Promise<DashboardPayload> {
  const input = layoutSaveSchema.parse(raw);
  const dashboard = await ensureDefaultDashboard(user.id);
  const items = await db.select().from(dashboardItems).where(eq(dashboardItems.dashboardId, dashboard.id));

  const currentIds = new Set(items.map((i) => i.chartId));
  const sentIds = new Set(input.items.map((i) => i.chartId));
  if (currentIds.size !== sentIds.size || [...currentIds].some((id) => !sentIds.has(id))) {
    throw new ChartError("布局与当前固定的图表不一致，请刷新后重试", "conflict");
  }
  const rects = input.items.map((i) => ({ ...i }));
  for (const i of rects) {
    if (i.x + i.w > 24) throw new ChartError(`图 ${i.chartId} 超出 24 列网格`, "invalid_definition");
  }
  for (let a = 0; a < rects.length; a++) {
    for (let b = a + 1; b < rects.length; b++) {
      if (rectsOverlap(rects[a]!, rects[b]!)) {
        throw new ChartError("布局中存在重叠的卡片", "invalid_definition");
      }
    }
  }

  const now = nowSeconds();
  await db.transaction(async (tx) => {
    const bumped = await tx
      .update(dashboards)
      .set({ layoutRev: input.layoutRev + 1, updatedAt: now })
      .where(and(eq(dashboards.id, dashboard.id), eq(dashboards.layoutRev, input.layoutRev)))
      .returning({ id: dashboards.id });
    if (bumped.length === 0) throw new ChartError("布局已在别处更新，请刷新后重试", "conflict");
    for (const item of input.items) {
      await tx
        .update(dashboardItems)
        .set({ x: item.x, y: item.y, w: item.w, h: item.h, updatedAt: now })
        .where(and(eq(dashboardItems.dashboardId, dashboard.id), eq(dashboardItems.chartId, item.chartId)));
    }
  });
  await logAudit({ userId: user.id, action: "dashboard.layout", targetType: "dashboard", targetId: dashboard.id }).catch(() => undefined);
  return getDashboardPayload(user);
}


/** 看板卡片取数：读定义、按查看者执行、附带口径变更检查 */
export async function executeChartForUser(params: {
  user: SessionUser;
  chartId: string;
  filters?: Record<string, FilterValue>;
  timeZone?: string | null;
  /** 时间粒度（仅在 chart.query.buckets 存在时生效；缺省 day） */
  bucket?: TimeGrain;
  /** 用户手动点刷新：绕过 TTL 缓存，但仍会刷新缓存条目 */
  refresh?: boolean;
}): Promise<ChartDataResponse> {
  const row = await getChartForUser(params.user.id, params.chartId);
  const query = parseQuery(row.queryJson);
  const chart = parseChart(row.chartJson);

  /**
   * 缓存 key：图表版本 + 展开后的 SQL（含日期边界/枚举值）+ 查看者权限指纹。
   * 同一 SQL、同一查看者、同一版本才会命中；权限变化（授权/行级/列级）立即换 key。
   */
  const ctx = await buildToolContext(params.user, { origin: "dashboard", enableAudit: false });
  const settings = await getSettings();
  const compiled = compileChartQuery({
    query,
    runtimeFilters: params.filters,
    timeZone: params.timeZone,
    bucket: params.bucket,
    maxDateSpanDays: settings.dashboard.maxDateSpanDays,
  });
  const plan = await ctx.accessPlan(row.datasourceId);
  const auth = createHash("sha256")
    .update(
      JSON.stringify({
        user: {
          id: params.user.id,
          isAdmin: params.user.isAdmin,
          permissions: params.user.permissions,
          roleIds: params.user.roleIds,
        },
        plan,
      }),
    )
    .digest("hex");
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({
        chartId: row.id,
        version: row.currentVersion,
        datasourceId: row.datasourceId,
        sql: compiled.sql,
        auth,
        timeZone: params.timeZone ?? null,
        queryMaxRows: settings.query.maxRows,
        dashboardMaxDateSpanDays: settings.dashboard.maxDateSpanDays,
      }),
    )
    .digest("hex");

  const { data, cached } = await cachedChartData(
    cacheKey,
    async () => {
      const release = await acquireChartSlot({ userId: params.user.id, datasourceId: row.datasourceId });
      try {
        return await executeChart({
          user: params.user,
          chart: {
            id: row.id,
            datasourceId: row.datasourceId,
            query,
            chart,
            version: row.currentVersion,
          },
          filters: params.filters,
          timeZone: params.timeZone,
          ctx,
          compiled,
        });
      } finally {
        release();
      }
    },
    { refresh: params.refresh },
  );
  data.meta.cached = cached;

  // 成功执行说明定义至少还能跑：清掉主动检查留下的 invalid（命中缓存不清理，避免掩盖缓存后的坏表）
  let health = parseHealth(row.healthJson);
  if (!cached && health.status === "invalid") {
    const checkedAt = nowSeconds();
    await db
      .update(charts)
      .set({ healthJson: JSON.stringify({ status: "ok", checkedAt }) })
      .where(eq(charts.id, row.id))
      .catch(() => undefined);
    health = { status: "ok", checkedAt };
  }
  data.meta.health = health;

  const meta = parseMeta(row.metaJson);
  if (meta.definitionRefs?.length) {
    try {
      data.meta.definitionChecks = await checkDefinitionRefs(meta.definitionRefs);
    } catch {
      // 口径检查失败只影响提示，不影响本次取数
    }
  }
  return data;
}


/**
 * 用户手动编辑图表：标题/描述、图表编码、已有筛选器的配置。
 * SQL 模板、筛选表达式、口径引用不可改（需要改这些时走 Agent）。
 */
export async function editChartForUser(params: {
  user: SessionUser;
  chartId: string;
  input: ChartEditInput;
}): Promise<{ chartId: string; version: number; changedDefinition: boolean }> {
  const patch = chartEditInputSchema.parse(params.input);
  const existing = await getChartForUser(params.user.id, params.chartId);
  if (existing.currentVersion !== patch.baseVersion) {
    throw new ChartError("图表已被修改，请刷新后再编辑", "conflict");
  }
  const query = parseQuery(existing.queryJson);
  const currentChart = parseChart(existing.chartJson);
  const meta = parseMeta(existing.metaJson);

  let filters = query.filters;
  if (patch.filters?.length) {
    const byKey = new Map(query.filters.map((f) => [f.key, f]));
    const seen = new Set<string>();
    for (const item of patch.filters) {
      if (seen.has(item.key)) throw new ChartError(`筛选器 ${item.key} 重复`, "invalid_filter");
      seen.add(item.key);
      const current = byKey.get(item.key);
      if (!current) {
        throw new ChartError(`筛选器 ${item.key} 不存在；手动编辑只能修改已声明的筛选项`, "invalid_filter");
      }
      const merged = { ...current } as Record<string, unknown>;
      if (item.label !== undefined) merged.label = item.label;
      if (item.active !== undefined) merged.active = item.active;
      if (item.operator !== undefined) merged.operator = item.operator;
      if (item.dashboardKey !== undefined) {
        if (item.dashboardKey === null) delete merged.dashboardKey;
        else merged.dashboardKey = item.dashboardKey;
      }
      if (item.defaultValue !== undefined) {
        if (item.defaultValue === null) delete merged.defaultValue;
        else merged.defaultValue = item.defaultValue;
      }
      const parsed = filterDefSchema.safeParse(merged);
      if (!parsed.success) {
        throw new ChartError(`筛选器「${current.label}」配置不合法：${parsed.error.issues[0]?.message ?? "未知错误"}`, "invalid_filter");
      }
      byKey.set(item.key, parsed.data as typeof current);
    }
    filters = query.filters.map((f) => byKey.get(f.key)!);
  }

  const nextChart = patch.chart ? chartSpecSchema.parse(patch.chart) : currentChart;
  const title = patch.title ?? existing.title;
  const description = patch.description ?? existing.description;
  const chartChanged = JSON.stringify(nextChart) !== JSON.stringify(currentChart);
  const filtersChanged = JSON.stringify(filters) !== JSON.stringify(query.filters);

  if (!chartChanged && !filtersChanged) {
    if (title !== existing.title || description !== existing.description) {
      const updated = await db
        .update(charts)
        .set({ title, description, updatedAt: nowSeconds() })
        .where(
          and(
            eq(charts.id, params.chartId),
            eq(charts.userId, params.user.id),
            eq(charts.currentVersion, patch.baseVersion),
            eq(charts.deletedAt, 0),
          ),
        )
        .returning({ id: charts.id });
      if (updated.length === 0) throw new ChartError("图表已被修改，请刷新后再编辑", "conflict");
    }
    await logAudit({
      userId: params.user.id,
      actorName: params.user.name,
      action: "chart.edit",
      targetType: "chart",
      targetId: params.chartId,
      detail: "title/description",
    }).catch(() => undefined);
    return { chartId: params.chartId, version: existing.currentVersion, changedDefinition: false };
  }

  const result = await updateChartForUser({
    user: params.user,
    chartId: params.chartId,
    baseVersion: patch.baseVersion,
    actorType: "manual",
    source: "manual",
    preserveMeta: meta,
    input: {
      title,
      description,
      datasourceId: existing.datasourceId,
      query: { sqlTemplate: query.sqlTemplate, filters },
      chart: nextChart,
      ...(meta.assumptions?.length ? { assumptions: meta.assumptions } : {}),
    },
  });
  await logAudit({
    userId: params.user.id,
    actorName: params.user.name,
    action: "chart.edit",
    targetType: "chart",
    targetId: params.chartId,
    detail: JSON.stringify({ version: result.version }),
  }).catch(() => undefined);
  return { chartId: params.chartId, version: result.version, changedDefinition: true };
}


/** 版本列表（当前版本标 current；最多返回 200 个） */
export async function listChartVersionsForUser(
  userId: string,
  chartId: string,
): Promise<{ currentVersion: number; versions: ChartVersionSummary[] }> {
  const chart = await getChartForUser(userId, chartId);
  const rows = await db
    .select({ v: chartVersions, actorName: users.name })
    .from(chartVersions)
    .leftJoin(users, eq(users.id, chartVersions.actorId))
    .where(eq(chartVersions.chartId, chartId))
    .orderBy(desc(chartVersions.version))
    .limit(200);
  return {
    currentVersion: chart.currentVersion,
    versions: rows.map(({ v, actorName }) => {
      const spec = parseJson<Record<string, unknown>>(v.specJson, {});
      const chartSpec = chartSpecSchema.safeParse(spec.chart);
      return {
        version: v.version,
        title: typeof spec.title === "string" ? spec.title : "",
        ...(chartSpec.success ? { chartType: chartSpec.data.type } : {}),
        actorType: v.actorType,
        actorId: v.actorId,
        ...(actorName ? { actorName } : {}),
        reason: v.reason,
        createdAt: v.createdAt,
        current: v.version === chart.currentVersion,
      };
    }),
  };
}

function versionSpecForRestore(raw: string): {
  title: string;
  description: string;
  datasourceId: string;
  query: ChartQuery;
  chart: ChartSpec;
  meta: ChartMeta;
} {
  const obj = parseJson<Record<string, unknown>>(raw, {});
  const query = chartQuerySchema.safeParse(obj.query);
  const chart = chartSpecSchema.safeParse(obj.chart);
  const title = typeof obj.title === "string" ? obj.title : "";
  const datasourceId = typeof obj.datasourceId === "string" ? obj.datasourceId : "";
  if (!title || !datasourceId || !query.success || !chart.success) {
    throw new ChartError("历史版本的图表定义损坏，无法恢复", "invalid_definition");
  }
  const description = typeof obj.description === "string" ? obj.description : "";
  const meta = (obj.meta && typeof obj.meta === "object" ? obj.meta : {}) as ChartMeta;
  return { title, description, datasourceId, query: query.data, chart: chart.data, meta };
}

/**
 * 恢复到历史版本：按当前数据源/当前权限重新执行校验，成功后生成**新版本**（不删除历史）。
 */
export async function restoreChartVersionForUser(params: {
  user: SessionUser;
  chartId: string;
  version: number;
}): Promise<{ chartId: string; version: number; restoredFrom: number; title: string }> {
  const current = await getChartForUser(params.user.id, params.chartId);
  const [row] = await db
    .select()
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, params.chartId), eq(chartVersions.version, params.version)))
    .limit(1);
  if (!row) throw new ChartError(`版本 v${params.version} 不存在`, "not_found");
  const spec = versionSpecForRestore(row.specJson);

  const restored = await updateChartForUser({
    user: params.user,
    chartId: params.chartId,
    baseVersion: current.currentVersion,
    actorType: "manual",
    source: "manual",
    preserveMeta: spec.meta,
    reason: `恢复自 v${params.version}`,
    input: {
      title: spec.title,
      description: spec.description,
      datasourceId: spec.datasourceId,
      query: spec.query,
      chart: spec.chart,
      ...(spec.meta.assumptions?.length ? { assumptions: spec.meta.assumptions } : {}),
    },
  });

  await logAudit({
    userId: params.user.id,
    actorName: params.user.name,
    action: "chart.restore",
    targetType: "chart",
    targetId: params.chartId,
    detail: JSON.stringify({ from: params.version, to: restored.version }),
  }).catch(() => undefined);

  return { chartId: params.chartId, version: restored.version, restoredFrom: params.version, title: restored.title };
}

/**
 * 删除图表：软删除 `charts.deleted_at`，保留版本、口径引用与运行记录供审计。
 * 同时从所有看板移除固定项并推进这些看板的 layout_rev。
 */
export async function deleteChartForUser(params: { user: SessionUser; chartId: string }): Promise<DashboardPayload> {
  const row = await getChartForUser(params.user.id, params.chartId);
  const now = nowSeconds();
  let removedFrom = 0;
  await db.transaction(async (tx) => {
    const items = await tx
      .select({ dashboardId: dashboardItems.dashboardId })
      .from(dashboardItems)
      .where(eq(dashboardItems.chartId, params.chartId));
    const dashboardIds = [...new Set(items.map((i) => i.dashboardId))];
    if (dashboardIds.length > 0) {
      await tx.delete(dashboardItems).where(eq(dashboardItems.chartId, params.chartId));
      for (const dashboardId of dashboardIds) {
        await tx
          .update(dashboards)
          .set({ layoutRev: sql`${dashboards.layoutRev} + 1`, updatedAt: now })
          .where(eq(dashboards.id, dashboardId));
      }
    }
    removedFrom = items.length;
    const deleted = await tx
      .update(charts)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(charts.id, params.chartId),
          eq(charts.userId, params.user.id),
          eq(charts.deletedAt, 0),
        ),
      )
      .returning({ id: charts.id });
    if (deleted.length === 0) throw new ChartError("图表不存在或已删除", "not_found");
  });
  await logAudit({
    userId: params.user.id,
    actorName: params.user.name,
    action: "chart.delete",
    targetType: "chart",
    targetId: params.chartId,
    detail: JSON.stringify({ title: row.title, removedFromDashboards: removedFrom }),
  }).catch(() => undefined);
  return getDashboardPayload(params.user);
}


/** 读取某个枚举筛选器的候选值（静态直接返回；动态按查看者权限执行 options SQL） */
export async function getChartFilterOptionsForUser(params: {
  user: SessionUser;
  chartId: string;
  key: string;
}): Promise<FilterOptionsResponse> {
  const row = await getChartForUser(params.user.id, params.chartId);
  const query = parseQuery(row.queryJson);
  const filter = query.filters.find((f) => f.key === params.key);
  if (!filter) throw new ChartError("筛选器不存在", "not_found");
  if (filter.kind !== "enum") throw new ChartError("该筛选器不是枚举筛选器", "invalid_filter");
  if (!isDynamicFilterOptions(filter.options)) {
    return { key: params.key, values: filter.options };
  }
  const ctx = await buildToolContext(params.user, { origin: "dashboard", enableAudit: false });
  const release = await acquireChartSlot({ userId: params.user.id, datasourceId: row.datasourceId });
  try {
    const result = await runChartOptionsQuery({
      user: params.user,
      datasourceId: row.datasourceId,
      sql: filter.options.sql,
      valueColumn: filter.options.valueColumn,
      ctx,
    });
    return { key: params.key, values: result.values, ...(result.truncated ? { truncated: true } : {}) };
  } finally {
    release();
  }
}
