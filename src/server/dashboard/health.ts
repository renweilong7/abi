/**
 * 主动健康检查：数据源扫描导致表 missing / 字段删除后，标记受影响的图表定义。
 *
 * 只检查 SQL 引用了本次受影响表的图表（含动态枚举的候选查询）；用图表所有者身份
 * 重新跑一遍定义校验（不落 chart_runs），把结果写回 charts.health_json。
 */
import { db } from "@/server/db";
import { charts } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { loadUserById, type SessionUser } from "@/server/auth";
import { scanFromTables } from "@/server/policy/scope";
import { nowSeconds, parseJson } from "@/lib/utils";
import type { ChartQuery } from "@/types/dashboard";
import { chartQuerySchema, chartSpecSchema } from "./spec";
import { validateDefinition } from "./service";
import { clearChartDataCache } from "./cache";

export type ChartHealthSummary = {
  checked: number;
  invalidated: number;
};

function normalizeTable(raw: string): string {
  return raw.replace(/["`\[\]]/g, "").toLowerCase();
}

function chartTouches(sqls: string[], affected: Set<string>): boolean {
  for (const sql of sqls) {
    for (const ref of scanFromTables(sql)) {
      const normalized = normalizeTable(ref.raw);
      const bare = normalized.split(".").pop() ?? normalized;
      if (affected.has(normalized) || affected.has(bare)) return true;
    }
  }
  return false;
}

async function saveHealth(
  chartId: string,
  status: "ok" | "invalid",
  reason?: string,
): Promise<void> {
  await db
    .update(charts)
    .set({
      healthJson: JSON.stringify({
        status,
        ...(status === "invalid" ? { reason: (reason || "定义校验失败").slice(0, 500) } : {}),
        checkedAt: nowSeconds(),
      }),
    })
    .where(eq(charts.id, chartId));
}

export async function refreshChartHealth(params: {
  datasourceId: string;
  affectedTables: { schema: string; name: string }[];
}): Promise<ChartHealthSummary> {
  if (params.affectedTables.length === 0) return { checked: 0, invalidated: 0 };

  const affected = new Set<string>();
  for (const table of params.affectedTables) {
    const name = normalizeTable(table.name);
    const schema = normalizeTable(table.schema);
    if (name) affected.add(name);
    if (schema && name) affected.add(`${schema}.${name}`);
  }

  const rows = await db
    .select({
      id: charts.id,
      userId: charts.userId,
      queryJson: charts.queryJson,
      chartJson: charts.chartJson,
    })
    .from(charts)
    .where(and(eq(charts.datasourceId, params.datasourceId), eq(charts.deletedAt, 0)))
    .orderBy(charts.updatedAt)
    .limit(200);

  const users = new Map<string, SessionUser | null>();
  const loadOwner = async (userId: string) => {
    if (!users.has(userId)) users.set(userId, await loadUserById(userId));
    return users.get(userId) ?? null;
  };

  let checked = 0;
  let invalidated = 0;
  let changed = false;

  for (const row of rows) {
    let parsedQuery: ChartQuery | null = null;
    try {
      const parsed = chartQuerySchema.safeParse(parseJson<unknown>(row.queryJson, {}));
      if (parsed.success) parsedQuery = parsed.data;
    } catch {
      /* ignore */
    }
    if (!parsedQuery) {
      await saveHealth(row.id, "invalid", "图表查询定义损坏");
      checked++;
      invalidated++;
      changed = true;
      continue;
    }
    const sqls = [parsedQuery.sqlTemplate];
    for (const f of parsedQuery.filters) {
      if (f.kind === "enum" && !Array.isArray(f.options)) sqls.push(f.options.sql);
    }
    if (!chartTouches(sqls, affected)) continue;

    const owner = await loadOwner(row.userId);
    if (!owner) {
      await saveHealth(row.id, "invalid", "图表所有者已不存在或已停用");
      checked++;
      invalidated++;
      changed = true;
      continue;
    }

    const parsedChart = chartSpecSchema.safeParse(parseJson<unknown>(row.chartJson, {}));
    if (!parsedChart.success) {
      await saveHealth(row.id, "invalid", "图表规格损坏");
      checked++;
      invalidated++;
      changed = true;
      continue;
    }

    try {
      await validateDefinition({
        user: owner,
        datasourceId: params.datasourceId,
        query: parsedQuery,
        chart: parsedChart.data,
      });
      await saveHealth(row.id, "ok");
    } catch (e) {
      await saveHealth(row.id, "invalid", (e as Error)?.message ?? "图表现已无法执行");
      invalidated++;
    }
    checked++;
    changed = true;
  }

  if (changed) clearChartDataCache();
  return { checked, invalidated };
}
