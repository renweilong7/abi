import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { qualityRules, qualityResults, datasources } from "@/server/db/schema";
import { eq, desc, inArray } from "drizzle-orm";
import { requirePermission, can, requireUser } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { qualityRuleInput } from "@/server/validation";
import { newId, nowSeconds } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import { runRule } from "@/server/govern/quality";

export const maxDuration = 300;

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "quality:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const dsId = new URL(req.url).searchParams.get("datasourceId");
    const rules = await db
      .select()
      .from(qualityRules)
      .where(dsId ? eq(qualityRules.datasourceId, dsId) : undefined);
    const ruleIds = rules.map((r) => r.id);
    const results = ruleIds.length
      ? await db.select().from(qualityResults).where(inArray(qualityResults.ruleId, ruleIds)).orderBy(desc(qualityResults.runAt))
      : [];
    const ds = await db.select().from(datasources);
    const dsName = new Map(ds.map((d) => [d.id, d.name]));
    const latest = new Map<string, (typeof results)[number]>();
    for (const r of results) if (!latest.has(r.ruleId)) latest.set(r.ruleId, r);

    const items = rules.map((r) => ({
      ...r,
      enabled: r.enabled === 1,
      datasourceName: dsName.get(r.datasourceId) ?? "",
      lastResult: latest.get(r.id)
        ? {
            status: latest.get(r.id)!.status,
            metricValue: latest.get(r.id)!.metricValue,
            message: latest.get(r.id)!.message,
            runAt: latest.get(r.id)!.runAt,
            durationMs: latest.get(r.id)!.durationMs,
          }
        : null,
    }));

    const byDimension: Record<string, { total: number; pass: number; fail: number; noRun: number }> = {};
    for (const it of items) {
      const d = (byDimension[it.dimension] ??= { total: 0, pass: 0, fail: 0, noRun: 0 });
      d.total++;
      if (!it.lastResult) d.noRun++;
      else if (it.lastResult.status === "pass") d.pass++;
      else d.fail++;
    }
    const scored = items.filter((i) => i.lastResult);
    return Response.json({
      items,
      summary: {
        total: items.length,
        enabled: items.filter((i) => i.enabled).length,
        pass: scored.filter((i) => i.lastResult!.status === "pass").length,
        fail: scored.filter((i) => i.lastResult!.status !== "pass").length,
        notRun: items.length - scored.length,
        byDimension,
      },
      history: results.slice(0, 200),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("quality:write");
    const body = await json<{ action?: string; id?: string; runAll?: boolean; datasourceId?: string } & Record<string, unknown>>(req);

    if (body.action === "run") {
      const ids = body.runAll
        ? (await db.select().from(qualityRules).where(body.datasourceId ? eq(qualityRules.datasourceId, body.datasourceId) : undefined))
            .filter((r) => r.enabled === 1)
            .map((r) => r.id)
        : body.id
          ? [body.id]
          : [];
      if (ids.length === 0) return fail(400, "没有可执行的规则");
      const rules = await db.select().from(qualityRules).where(inArray(qualityRules.id, ids));
      const out: unknown[] = [];
      for (const r of rules) {
        const res = await runRule(r);
        out.push({ ruleId: r.id, ...res });
      }
      await logAudit({ userId: user.id, actorName: user.name, action: "quality.run", targetType: "quality", detail: `${out.length} 条规则` });
      return Response.json({ results: out });
    }

    const input = qualityRuleInput.parse(body);
    const id = newId("qr");
    await db.insert(qualityRules).values({
      id,
      name: input.name,
      datasourceId: input.datasourceId,
      schemaName: input.schemaName,
      tableName: input.tableName,
      columnName: input.columnName,
      dimension: input.dimension,
      type: input.type,
      threshold: input.threshold,
      expression: input.expression,
      severity: input.severity,
      enabled: input.enabled ? 1 : 0,
      schedule: input.schedule,
      owner: input.owner || user.name,
      createdAt: nowSeconds(),
    });
    await logAudit({ userId: user.id, actorName: user.name, action: "quality.create", targetType: "quality", targetId: id, detail: input.name });
    return Response.json({ id }, { status: 201 });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    await requirePermission("quality:write");
    const body = await json<{ id: string } & Record<string, unknown>>(req);
    if (!body.id) return fail(400, "缺少 id");
    const input = qualityRuleInput.partial().parse(body);
    await db
      .update(qualityRules)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.dimension !== undefined ? { dimension: input.dimension } : {}),
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.threshold !== undefined ? { threshold: input.threshold } : {}),
        ...(input.expression !== undefined ? { expression: input.expression } : {}),
        ...(input.severity !== undefined ? { severity: input.severity } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled ? 1 : 0 } : {}),
        ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
        ...(input.columnName !== undefined ? { columnName: input.columnName } : {}),
      })
      .where(eq(qualityRules.id, body.id));
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    await requirePermission("quality:write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    await db.delete(qualityResults).where(eq(qualityResults.ruleId, id));
    await db.delete(qualityRules).where(eq(qualityRules.id, id));
    return Response.json({ ok: true });
  });
}
