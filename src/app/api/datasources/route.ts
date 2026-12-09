import { NextRequest } from "next/server";
import { loadAllColumns } from "@/server/fields/read";
import { db } from "@/server/db";
import { datasources, datasourceGrants, objects, semanticRelations, fields, nativeFields, businessDefinitionInputs } from "@/server/db/schema";
import { definitionsCountByObject } from "@/server/fields/store";
import { eq, inArray } from "drizzle-orm";
import { requirePermission, requireUser, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { datasourceInput } from "@/server/validation";
import { encrypt, decrypt } from "@/server/crypto";
import { openDriver } from "@/server/connectors";
import { invalidateDatasource } from "@/server/connectors/pool";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import { loadFieldTags } from "@/server/govern/field-assets";
import { domainByObject } from "@/server/govern/field-assets";

export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "source:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const list = await db.select().from(datasources);
    const grants = await db.select().from(datasourceGrants);
    const userRoleIds = new Set(user.roleIds);

    // 树层级：库(Schema) → 表，附带每张表的元数据配置状态
    const allObjects = await db.select().from(objects).where(eq(objects.missing, 0));
    const cols = await loadAllColumns();
    const colInfo = new Map<string, { n: number; sensitive: number }>();
    for (const c of cols) {
      const cur = colInfo.get(c.objectId) ?? { n: 0, sensitive: 0 };
      cur.n++;
      if (c.classification !== "none") cur.sensitive++;
      colInfo.set(c.objectId, cur);
    }
    /** 表级业务域：`objects.domainId` 直接指定（与 browse_catalog / search_assets 同口径） */
    const domainsByTable = await domainByObject(allObjects.map((o) => o.id));

    /** 每张表被多少条业务口径引用（按口径的输入绑定反推，跨表口径各计一次） */
    const definitionByObject = await definitionsCountByObject();

    /** `metrics` 字段名保留给前端，值是「引用本表的业务口径数」 */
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
      lib.tables.push({
        id: o.id,
        name: o.name,
        configured: Boolean(o.displayName || o.description || o.timeDimension || o.certified),
        columns: colInfo.get(o.id)?.n ?? 0,
        sensitive: colInfo.get(o.id)?.sensitive ?? 0,
        metrics: definitionByObject.get(o.id) ?? 0,
        inSemantic: o.enabled === 1,
        /** 推导出的首个业务域；空串 = 未分类 */
        domain: domainsByTable.get(o.id)?.name ?? "",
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

    /**
     * 级联删除该数据源在平台内的**全部**痕迹。
     *
     * 为什么必须显式做：SQLite 里这些表之间**没有外键约束**（全部是应用层约定），
     * 只删 `datasources` 那一行不会带走任何东西，于是留下：
     *   objects 18 张表（含中文名等治理数据）、fields 对应字段、
     *   semantic_relations 关联（「纳入问数」开关现在在 objects.enabled 上，随 objects 一起删）。
     * 这些表此后**任何工具都访问不到**（连不上源库、也不可检索），是纯死数据；
     * 而删除确认框写的是「已扫描的表与授权会一并移除」——之前只有授权真的被删了。
     *
     * 顺序：先删依附于表的记录（关联 / 字段），最后删表本身。
     * 口令与源库数据**不受影响**：这里只清平台内的目录与治理记录。
     */
    const ownedTables = await db.select({ id: objects.id }).from(objects).where(eq(objects.datasourceId, id));
    const tableIds = ownedTables.map((o) => o.id);

    if (tableIds.length > 0) {
      // ① 关联关系：两端任意一端在本数据源上
      await db
        .delete(semanticRelations)
        .where(inArray(semanticRelations.leftTableId, tableIds));
      await db
        .delete(semanticRelations)
        .where(inArray(semanticRelations.rightTableId, tableIds));
      // ② 「纳入问数」开关随表一起删（objects.enabled 与 objects 同生共死，无需单独清理）
      // ③ 字段实体：被业务口径引用的**保留并停用**（与 deleteNativeFieldOfColumn 同口径），
      //    否则口径的输入绑定会悬空——这里只停用不删，治理页才能把它显示成「待重新选择字段」
      const ownedFields = await db.select({ id: fields.id }).from(fields).where(inArray(fields.objectId, tableIds));
      if (ownedFields.length > 0) {
        const fieldIds = ownedFields.map((f) => f.id);
        const referenced = await fieldsReferencedByDefinitions(fieldIds);
        const keep = fieldIds.filter((fid) => referenced.has(fid));
        const removable = fieldIds.filter((fid) => !referenced.has(fid));
        if (keep.length) await db.update(fields).set({ enabled: 0 }).where(inArray(fields.id, keep));
        if (removable.length) {
          await db.delete(nativeFields).where(inArray(nativeFields.fieldId, removable));
          await db.delete(fields).where(inArray(fields.id, removable));
        }
      }
      // ④ 表本身
      await db.delete(objects).where(eq(objects.datasourceId, id));
    }

    await db.delete(datasourceGrants).where(eq(datasourceGrants.datasourceId, id));
    await db.delete(datasources).where(eq(datasources.id, id));
    await logAudit({
      userId: user.id,
      actorName: user.name,
      action: "datasource.delete",
      targetType: "datasource",
      targetId: id,
      detail: `清除 ${tableIds.length} 张表及其关联 / 语义记录`,
    });
    return Response.json({ ok: true, tablesRemoved: tableIds.length });
  });
}

/**
 * 哪些字段正被业务口径引用（输入绑定以 `fieldId` 为权威）。
 *
 * 只查传入的这批字段，不做全表扫：删数据源可能是几千个字段，
 * 但真正需要判断的是「在这批里、哪些还被口径绑着」。
 */
async function fieldsReferencedByDefinitions(fieldIds: string[]): Promise<Set<string>> {
  if (fieldIds.length === 0) return new Set();
  const rows = await db
    .select({ fieldId: businessDefinitionInputs.fieldId })
    .from(businessDefinitionInputs)
    .where(inArray(businessDefinitionInputs.fieldId, fieldIds));
  return new Set(rows.map((r) => r.fieldId));
}
