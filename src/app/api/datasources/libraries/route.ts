import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { requirePermission, requireUser, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { getDriver } from "@/server/connectors/pool";
import { scanDatasource } from "@/server/govern/scan";
import { parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";

export const maxDuration = 300;

/**
 * 数据源下的「库 / Schema」管理。
 *   GET  ?id=ds_xxx           列出源端可用库，并标注哪些已纳管
 *   POST { id, library }      纳管一个库（扫描该库的表结构入库）
 *   DELETE ?id=ds&library=xx  移除纳管（只删平台目录，不动源库）
 */

/** 查询源端有哪些库 / Schema */
async function listRemoteLibraries(datasourceId: string): Promise<{ library: string; tables?: number }[]> {
  const src = await getDriver(datasourceId);
  if (src.type === "clickhouse") {
    const r = await src.driver.execute(
      `SELECT database AS name, count() AS tables FROM system.tables WHERE is_temporary = 0 GROUP BY database ORDER BY database`,
      { timeoutMs: 30_000 },
    );
    return r.rows.map((x) => ({ library: String(x.name), tables: Number(x.tables ?? 0) }));
  }
  if (src.type === "mysql") {
    const r = await src.driver.execute(
      `SELECT TABLE_SCHEMA AS name, COUNT(*) AS tables FROM information_schema.TABLES
       WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')
       GROUP BY TABLE_SCHEMA ORDER BY TABLE_SCHEMA`,
      { timeoutMs: 30_000 },
    );
    return r.rows.map((x) => ({ library: String(x.name), tables: Number(x.tables ?? 0) }));
  }
  if (src.type === "postgresql") {
    const r = await src.driver.execute(
      `SELECT n.nspname AS name, COUNT(c.oid) AS tables
         FROM pg_namespace n LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r','v','m')
        WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
        GROUP BY n.nspname ORDER BY n.nspname`,
      { timeoutMs: 30_000 },
    );
    return r.rows.map((x) => ({ library: String(x.name), tables: Number(x.tables ?? 0) }));
  }
  // SQLite：固定单库
  return [{ library: "main" }];
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "source:read") && !can(user, "catalog:read")) return fail(403, "没有权限");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    const [ds] = await db.select().from(datasources).where(eq(datasources.id, id)).limit(1);
    if (!ds) return fail(404, "数据源不存在");

    let remote: { library: string; tables?: number }[] = [];
    let error = "";
    try {
      remote = await listRemoteLibraries(id);
    } catch (e) {
      error = (e as Error).message;
    }

    // 已纳管：平台目录里出现过的库
    const managed = await db
      .select({ schema: objects.schemaName })
      .from(objects)
      .where(and(eq(objects.datasourceId, id), eq(objects.missing, 0)));
    const managedSet = new Set(managed.map((m) => m.schema));
    const cfg = parseJson<{ libraries?: string[] }>(ds.config, {});
    const configured = new Set(cfg.libraries ?? []);

    const merged = new Map<string, { library: string; tables?: number; managed: boolean; enabled: boolean }>();
    for (const r of remote) merged.set(r.library, { ...r, managed: managedSet.has(r.library), enabled: configured.has(r.library) || managedSet.has(r.library) });
    for (const lib of managedSet) if (!merged.has(lib)) merged.set(lib, { library: lib, managed: true, enabled: true });

    return Response.json({
      libraries: Array.from(merged.values()).sort((a, b) => a.library.localeCompare(b.library)),
      error,
      type: ds.type,
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("scan:run");
    const body = await json<{ id?: string; library?: string }>(req);
    if (!body.id || !body.library) return fail(400, "缺少 id 或 library");
    const [ds] = await db.select().from(datasources).where(eq(datasources.id, body.id)).limit(1);
    if (!ds) return fail(404, "数据源不存在");

    // 记录纳管的库
    const cfg = parseJson<Record<string, unknown> & { libraries?: string[] }>(ds.config, {});
    const libs = new Set(cfg.libraries ?? []);
    libs.add(body.library);
    await db.update(datasources).set({ config: toJson({ ...cfg, libraries: Array.from(libs) }) }).where(eq(datasources.id, ds.id));

    // 只扫描该库
    const summary = await scanDatasource(ds.id, { library: body.library, profile: false });
    await logAudit({
      userId: user.id,
      actorName: user.name,
      action: "datasource.add_library",
      targetType: "datasource",
      targetId: ds.id,
      detail: `${body.library}（${summary.tablesFound} 张表）`,
    });
    return Response.json({ ...summary, library: body.library });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("source:write");
    const sp = new URL(req.url).searchParams;
    const id = sp.get("id");
    const library = sp.get("library");
    if (!id || !library) return fail(400, "缺少 id 或 library");

    // 只移除平台目录（不动源库）
    const rows = await db
      .select({ id: objects.id })
      .from(objects)
      .where(and(eq(objects.datasourceId, id), eq(objects.schemaName, library)));
    if (rows.length > 0) {
      /**
       * 级联删字段：原生字段实体在 `fields` + `native_fields`。
       * 派生字段不归属单张表（`objectId` 为 null），不受影响。
       * 仍被某个派生字段引用的原生字段保留（标记停用），避免指标输入悬空——
       * 与扫描删列的 `deleteNativeFieldOfColumn` 同口径。
       */
      const { fields, nativeFields, derivedFields, semanticRelations, semanticTables } = await import("@/server/db/schema");
      const { inArray } = await import("drizzle-orm");
      /**
       * 先清依附于这些表的记录，再删字段与表本身（与 `/api/datasources` DELETE 同口径）。
       * 之前只删了字段和表，关联关系与「纳入问数」记录会留下指向不存在表的悬挂引用。
       */
      const tableIds = rows.map((r) => r.id);
      await db.delete(semanticRelations).where(inArray(semanticRelations.leftTableId, tableIds));
      await db.delete(semanticRelations).where(inArray(semanticRelations.rightTableId, tableIds));
      await db.delete(semanticTables).where(inArray(semanticTables.objectId, tableIds));
      const derivedRows = await db.select({ inputs: derivedFields.inputs }).from(derivedFields);
      const referenced = new Set<string>();
      for (const d of derivedRows) {
        for (const inp of parseJson<{ fieldId?: string }[]>(d.inputs, [])) {
          if (inp.fieldId) referenced.add(inp.fieldId);
        }
      }
      for (const r of rows) {
        const owned = await db.select({ id: fields.id }).from(fields).where(eq(fields.objectId, r.id));
        if (owned.length > 0) {
          const ids = owned.map((f) => f.id);
          const removable = ids.filter((fid) => !referenced.has(fid));
          const keep = ids.filter((fid) => referenced.has(fid));
          if (keep.length) await db.update(fields).set({ enabled: 0 }).where(inArray(fields.id, keep));
          if (removable.length) {
            await db.delete(nativeFields).where(inArray(nativeFields.fieldId, removable));
            await db.delete(fields).where(inArray(fields.id, removable));
          }
        }
        await db.delete(objects).where(eq(objects.id, r.id));
      }
    }
    const [ds] = await db.select().from(datasources).where(eq(datasources.id, id)).limit(1);
    if (ds) {
      const cfg = parseJson<Record<string, unknown> & { libraries?: string[] }>(ds.config, {});
      await db
        .update(datasources)
        .set({ config: toJson({ ...cfg, libraries: (cfg.libraries ?? []).filter((x) => x !== library) }) })
        .where(eq(datasources.id, id));
    }
    await logAudit({ userId: user.id, actorName: user.name, action: "datasource.remove_library", targetType: "datasource", targetId: id, detail: library });
    return Response.json({ ok: true, removed: rows.length });
  });
}
