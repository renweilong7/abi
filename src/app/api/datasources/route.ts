import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { datasources, datasourceGrants, objects, columns, semanticTables, metrics } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { requirePermission, requireUser, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { datasourceInput } from "@/server/validation";
import { encrypt, decrypt } from "@/server/crypto";
import { openDriver } from "@/server/connectors";
import { invalidateDatasource } from "@/server/connectors/pool";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import { loadFieldTags } from "@/server/govern/field-assets";
import { domainsByObject } from "@/server/tools/access-scope";

export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "source:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const list = await db.select().from(datasources);
    const grants = await db.select().from(datasourceGrants);
    const userRoleIds = new Set(user.roleIds);

    // 树层级：库(Schema) → 表，附带每张表的元数据配置状态
    const allObjects = await db.select().from(objects).where(eq(objects.missing, 0));
    const cols = await db
      .select({ objectId: columns.objectId, name: columns.name, classification: columns.classification, tags: columns.tags })
      .from(columns);
    const colInfo = new Map<string, { n: number; sensitive: number }>();
    for (const c of cols) {
      const cur = colInfo.get(c.objectId) ?? { n: 0, sensitive: 0 };
      cur.n++;
      if (c.classification !== "none") cur.sensitive++;
      colInfo.set(c.objectId, cur);
    }
    // 业务域由列标签单向推导（与 browse_catalog / search_assets 同口径），不再有 objects.domain
    const tagList = await loadFieldTags();
    const tagMap = new Map(tagList.map((t) => [t.key, t]));
    const domainsByTable = domainsByObject(
      (await db.select({ objectId: columns.objectId, enabled: columns.enabled, tags: columns.tags }).from(columns)),
      tagMap,
    );

    const sem = await db.select().from(semanticTables);
    const metricRows = await db.select().from(metrics);
    const metricBySem = new Map<string, number>();
    for (const m of metricRows) if (m.semanticTableId) metricBySem.set(m.semanticTableId, (metricBySem.get(m.semanticTableId) ?? 0) + 1);

    type TreeNode = { id: string; name: string; configured: boolean; columns: number; sensitive: number; metrics: number; inSemantic: boolean; domain: string };
    const treeByDs = new Map<string, { schema: string; tables: TreeNode[] }[]>();
    for (const o of allObjects) {
      const arr = treeByDs.get(o.datasourceId) ?? [];
      let lib = arr.find((x) => x.schema === o.schemaName);
      if (!lib) {
        lib = { schema: o.schemaName, tables: [] };
        arr.push(lib);
        treeByDs.set(o.datasourceId, arr);
      }
      const st = sem.find((x) => x.objectId === o.id);
      lib.tables.push({
        id: o.id,
        name: o.name,
        configured: Boolean(o.displayName || o.description || o.timeDimension || o.certified),
        columns: colInfo.get(o.id)?.n ?? 0,
        sensitive: colInfo.get(o.id)?.sensitive ?? 0,
        metrics: st ? metricBySem.get(st.id) ?? 0 : 0,
        inSemantic: Boolean(st),
        /** 推导出的首个业务域；空串 = 未分类 */
        domain: (domainsByTable.get(o.id) ?? [])[0] ?? "",
      });
    }
    for (const arr of treeByDs.values()) {
      arr.sort((a, b) => a.schema.localeCompare(b.schema));
      for (const lib of arr) lib.tables.sort((a, b) => a.name.localeCompare(b.name));
    }

    return Response.json(
      list.map((d) => {
        const cfg = parseJson<Record<string, unknown>>(d.config, {});
        const allowed = user.isAdmin
          ? true
          : grants.some(
              (g) =>
                g.datasourceId === d.id &&
                g.effect === "allow" &&
                ((g.subjectType === "user" && g.subjectId === user.id) ||
                  (g.subjectType === "role" && userRoleIds.has(g.subjectId))),
            );
        return {
          id: d.id,
          name: d.name,
          type: d.type,
          description: d.description,
          status: d.status,
          statusMessage: d.statusMessage,
          lastTestedAt: d.lastTestedAt,
          lastScanAt: d.lastScanAt,
          host: String(cfg.host ?? ""),
          port: Number(cfg.port ?? 0),
          database: String(cfg.database ?? ""),
          username: String(cfg.username ?? ""),
          ssl: Boolean(cfg.ssl),
          defaultSchema: String(cfg.defaultSchema ?? ""),
          defaultScopeId: d.defaultScopeId,
          createdAt: d.createdAt,
          allowed,
          tree: treeByDs.get(d.id) ?? [],
        };
      }),
    );
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("source:write");
    const input = datasourceInput.parse(await json(req));
    const id = newId("ds");
    const target = {
      host: input.type === "sqlite" ? input.host || input.database : input.host,
      port: input.port || (input.type === "clickhouse" ? 8123 : input.type === "mysql" ? 3306 : input.type === "postgresql" ? 5432 : 0),
      database: input.database,
      username: input.username,
      password: encrypt(input.password),
      ssl: input.ssl,
      defaultSchema: input.defaultSchema,
    };
    // 先测试连通性再保存，给出明确错误
    const test = await openDriver(input.type, { ...target, password: input.password })
      .then(async (d) => {
        const r = await d.test();
        d.close();
        return r;
      })
      .catch((e) => ({ ok: false, message: (e as Error).message, latencyMs: 0 }));
    await db.insert(datasources).values({
      id,
      name: input.name,
      type: input.type,
      description: input.description,
      config: toJson(target),
      status: test.ok ? "ok" : "error",
      statusMessage: test.message,
      lastTestedAt: nowSeconds(),
      defaultScopeId: input.defaultScopeId,
      createdBy: user.id,
      createdAt: nowSeconds(),
    });
    await logAudit({ userId: user.id, actorName: user.name, action: "datasource.create", targetType: "datasource", targetId: id, detail: input.name });
    if (!test.ok) return Response.json({ id, warning: `数据源已保存，但连接测试失败：${test.message}` }, { status: 201 });
    return Response.json({ id, version: (test as { version?: string }).version }, { status: 201 });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("source:write");
    const body = await json<{ id: string; password?: string; test?: boolean } & Record<string, unknown>>(req);
    if (!body.id) return fail(400, "缺少 id");
    const [ds] = await db.select().from(datasources).where(eq(datasources.id, body.id)).limit(1);
    if (!ds) return fail(404, "数据源不存在");

    if (body.test) {
      const cfg = parseJson<Record<string, unknown>>(ds.config, {});
      const password = body.password !== undefined && body.password !== "" ? String(body.password) : decrypt(String(cfg.password ?? ""));
      const driver = await openDriver(ds.type as never, {
        host: String(cfg.host ?? ""),
        port: Number(cfg.port ?? 0),
        database: String(cfg.database ?? ""),
        username: String(cfg.username ?? ""),
        password,
        ssl: Boolean(cfg.ssl),
      });
      const r = await driver.test();
      driver.close();
      await db
        .update(datasources)
        .set({ status: r.ok ? "ok" : "error", statusMessage: r.message, lastTestedAt: nowSeconds() })
        .where(eq(datasources.id, ds.id));
      return Response.json(r);
    }

    const input = datasourceInput.partial().parse(body);
    const prev = parseJson<Record<string, unknown>>(ds.config, {});
    const nextConfig = {
      ...prev,
      ...(input.host !== undefined ? { host: input.host } : {}),
      ...(input.port !== undefined ? { port: input.port } : {}),
      ...(input.database !== undefined ? { database: input.database } : {}),
      ...(input.username !== undefined ? { username: input.username } : {}),
      ...(input.ssl !== undefined ? { ssl: input.ssl } : {}),
      ...(input.defaultSchema !== undefined ? { defaultSchema: input.defaultSchema } : {}),
      ...(input.password ? { password: encrypt(input.password) } : {}),
    };
    await db
      .update(datasources)
      .set({
        name: input.name ?? ds.name,
        description: input.description ?? ds.description,
        config: toJson(nextConfig),
        defaultScopeId: input.defaultScopeId === undefined ? ds.defaultScopeId : input.defaultScopeId,
      })
      .where(eq(datasources.id, ds.id));
    invalidateDatasource(ds.id);
    await logAudit({ userId: user.id, actorName: user.name, action: "datasource.update", targetType: "datasource", targetId: ds.id, detail: ds.name });
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("source:write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    invalidateDatasource(id);
    await db.delete(datasourceGrants).where(eq(datasourceGrants.datasourceId, id));
    await db.delete(datasources).where(eq(datasources.id, id));
    await logAudit({ userId: user.id, actorName: user.name, action: "datasource.delete", targetType: "datasource", targetId: id });
    return Response.json({ ok: true });
  });
}

