import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { metrics, semanticTables, objects, columns, datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { requirePermission, can, requireUser } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { metricInput } from "@/server/validation";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import { suggestMetric } from "@/server/govern/profile";

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "metric:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const rows = await db.select().from(metrics);
    const sem = await db.select().from(semanticTables);
    const objs = await db.select().from(objects);
    const ds = await db.select().from(datasources);
    const objById = new Map(objs.map((o) => [o.id, o]));
    const dsById = new Map(ds.map((d) => [d.id, d]));
    const semById = new Map(sem.map((s) => [s.id, s]));
    const suggest = new URL(req.url).searchParams.get("suggest") === "1";

    let suggestions: unknown[] = [];
    if (suggest) {
      const used = new Set(rows.map((r) => `${r.semanticTableId}:${r.metricColumn}`));
      const cols = await db.select().from(columns);
      for (const s of sem) {
        const obj = objById.get(s.objectId);
        if (!obj) continue;
        for (const c of cols.filter((x) => x.objectId === obj.id)) {
          if (used.has(`${s.id}:${c.name}`)) continue;
          const sg = suggestMetric({ objectName: obj.name, columnName: c.name, dataType: c.dataType, comment: c.comment });
          if (!sg) continue;
          suggestions.push({
            name: `${obj.displayName || obj.name}${c.displayName || c.name}`,
            semanticTableId: s.id,
            metricColumn: c.name,
            tableName: obj.name,
            agg: sg.agg,
            format: sg.format,
            unit: sg.unit,
          });
        }
      }
    }

    return Response.json({
      items: rows
        .map((m) => {
          const s = m.semanticTableId ? semById.get(m.semanticTableId) : undefined;
          const o = s ? objById.get(s.objectId) : undefined;
          return {
            id: m.id,
            code: m.code,
            name: m.name,
            synonyms: parseJson<string[]>(m.synonyms, []),
            description: m.description,
            folder: m.folder,
            agg: m.agg,
            expression: m.expression,
            format: m.format,
            unit: m.unit,
            semanticTableId: m.semanticTableId,
            metricColumn: m.metricColumn,
            extraFilter: m.extraFilter,
            owner: m.owner,
            status: m.status,
            tableName: o?.name ?? "",
            datasourceName: o ? dsById.get(o.datasourceId)?.name ?? "" : "",
          };
        })
        .sort((a, b) => (a.folder + a.name).localeCompare(b.folder + b.name, "zh")),
      suggestions,
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const input = metricInput.parse(await json(req));
    const id = newId("met");
    try {
      await db.insert(metrics).values({
        id,
        code: input.code,
        name: input.name,
        synonyms: toJson(input.synonyms),
        description: input.description,
        folder: input.folder,
        agg: input.agg,
        expression: input.expression,
        format: input.format,
        unit: input.unit,
        semanticTableId: input.semanticTableId,
        metricColumn: input.metricColumn,
        extraFilter: input.extraFilter,
        owner: input.owner || user.name,
        status: input.status,
        createdAt: nowSeconds(),
      });
    } catch {
      return fail(409, `指标编码「${input.code}」已存在`);
    }
    await logAudit({ userId: user.id, actorName: user.name, action: "metric.create", targetType: "metric", targetId: id, detail: input.name });
    return Response.json({ id }, { status: 201 });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const body = await json<{ id: string } & Record<string, unknown>>(req);
    if (!body.id) return fail(400, "缺少 id");
    const input = metricInput.partial().parse(body);
    await db
      .update(metrics)
      .set({
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.synonyms !== undefined ? { synonyms: toJson(input.synonyms) } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.folder !== undefined ? { folder: input.folder } : {}),
        ...(input.agg !== undefined ? { agg: input.agg } : {}),
        ...(input.expression !== undefined ? { expression: input.expression } : {}),
        ...(input.format !== undefined ? { format: input.format } : {}),
        ...(input.unit !== undefined ? { unit: input.unit } : {}),
        ...(input.semanticTableId !== undefined ? { semanticTableId: input.semanticTableId } : {}),
        ...(input.metricColumn !== undefined ? { metricColumn: input.metricColumn } : {}),
        ...(input.extraFilter !== undefined ? { extraFilter: input.extraFilter } : {}),
        ...(input.owner !== undefined ? { owner: input.owner } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      })
      .where(eq(metrics.id, body.id));
    await logAudit({ userId: user.id, actorName: user.name, action: "metric.update", targetType: "metric", targetId: body.id });
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("metric:write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    await db.delete(metrics).where(eq(metrics.id, id));
    await logAudit({ userId: user.id, actorName: user.name, action: "metric.delete", targetType: "metric", targetId: id });
    return Response.json({ ok: true });
  });
}
