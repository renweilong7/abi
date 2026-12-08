import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { datasources, domains, objects } from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { newId, nowSeconds, toJson, parseJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";

/**
 * 业务域管理
 *
 *   GET  /api/domains                             全部域 + 每个域下的表数
 *   POST /api/domains { action: "create",  name, key?, description?, coreEntities? }
 *   POST /api/domains { action: "update",  id, name?, description?, coreEntities?, enabled? }
 *   POST /api/domains { action: "delete",  id }
 *   POST /api/domains { action: "assign",  objectId, domainId }   把一张表归到某个域（domainId 空串 = 取消归类）
 *   POST /api/domains { action: "assign_bulk", objectIds, domainId }
 *   POST /api/domains { action: "set_datasource_default", datasourceId, domainId }  给库设默认域
 *
 * 为什么域是表级单值：一张表同时落在多个域里时，「这个域有哪些表」答不出来，
 * 域地图里同一张表还会被数多次。历史上域由字段标签的 domain 并集推导，就是这个毛病
 * （且 8/9 的标签 domain 恰好等于自己的名字，纯冗余）。
 */

const MAX_CORE_ENTITIES = 12;
const MAX_NAME = 40;
const MAX_DESC = 500;

/** key 只允许小写字母、数字、下划线：它会出现在工具输出里，给模型和 API 引用 */
function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
}

/** 清洗核心实体：去空、去重、限长 */
function cleanCoreEntities(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const s = String(raw ?? "").trim().slice(0, 40);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= MAX_CORE_ENTITIES) break;
  }
  return out;
}

export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");

    const [domList, objs, dsList] = await Promise.all([
      db.select().from(domains).orderBy(domains.sortOrder, domains.name),
      db
        .select({ objectId: objects.id, domainId: objects.domainId, datasourceId: objects.datasourceId })
        .from(objects),
      db.select({ id: datasources.id, name: datasources.name, defaultDomainId: datasources.defaultDomainId }).from(datasources),
    ]);
    const dsDefault = new Map(dsList.map((d) => [d.id, d.defaultDomainId]));

    /** 每个域下的表数：口径是「已归到该域的全部表」（不过滤召回，管理页要看全貌） */
    /**
     * 计数按**生效域**算：表自己的 domainId 优先，否则跟随所属数据源的默认域。
     * 与 `domainByObject` 同一口径——管理页看到的数字必须和域地图一致。
     */
    const countByDomain = new Map<string, number>();
    let unclassified = 0;
    for (const o of objs) {
      const effective = o.domainId || dsDefault.get(o.datasourceId) || "";
      if (!effective) {
        unclassified++;
        continue;
      }
      countByDomain.set(effective, (countByDomain.get(effective) ?? 0) + 1);
    }

    return Response.json({
      domains: domList.map((d) => ({
        id: d.id,
        key: d.key,
        name: d.name,
        description: d.description,
        coreEntities: parseJson<string[]>(d.coreEntities, []),
        enabled: d.enabled === 1,
        sortOrder: d.sortOrder,
        tableCount: countByDomain.get(d.id) ?? 0,
      })),
      unclassifiedTableCount: unclassified,
      totalTableCount: objs.length,
      /** 数据源级默认域：库里没单独指定的表跟随它 */
      datasourceDefaults: dsList.map((d) => ({ datasourceId: d.id, datasourceName: d.name, domainId: d.defaultDomainId })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await json<{
      action: "create" | "update" | "delete" | "assign" | "assign_bulk" | "set_datasource_default";
      datasourceId?: string;
      id?: string;
      objectId?: string;
      objectIds?: string[];
      domainId?: string;
      key?: string;
      name?: string;
      description?: string;
      coreEntities?: unknown;
      enabled?: boolean;
    }>(req);

    if (body.action === "create") {
      const user = await requirePermission("catalog:write");
      const name = (body.name ?? "").trim().slice(0, MAX_NAME);
      if (!name) return fail(400, "缺少域名");

      const key = normalizeKey(body.key ?? "") || `dom_${newId("x").slice(0, 8)}`;
      const [dup] = await db.select().from(domains).where(eq(domains.key, key)).limit(1);
      if (dup) return fail(400, `域标识已存在：${key}`);

      const id = newId("dom");
      const max = await db.select().from(domains);
      await db.insert(domains).values({
        id,
        key,
        name,
        description: (body.description ?? "").trim().slice(0, MAX_DESC),
        coreEntities: toJson(cleanCoreEntities(body.coreEntities)),
        enabled: body.enabled === false ? 0 : 1,
        sortOrder: max.length,
        createdAt: nowSeconds(),
        updatedAt: nowSeconds(),
      });
      await logAudit({ userId: user.id, actorName: user.name, action: "domain.create", targetType: "domain", targetId: id, detail: `${key} ${name}` });
      return Response.json({ id }, { status: 201 });
    }

    if (body.action === "update") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(domains).where(eq(domains.id, body.id)).limit(1);
      if (!cur) return fail(404, "域不存在");

      const patch: Record<string, unknown> = { updatedAt: nowSeconds() };
      if (body.name !== undefined) {
        const name = body.name.trim().slice(0, MAX_NAME);
        if (!name) return fail(400, "域名不能为空");
        patch.name = name;
      }
      if (body.description !== undefined) patch.description = body.description.trim().slice(0, MAX_DESC);
      if (body.coreEntities !== undefined) patch.coreEntities = toJson(cleanCoreEntities(body.coreEntities));
      if (body.enabled !== undefined) patch.enabled = body.enabled ? 1 : 0;
      await db.update(domains).set(patch).where(eq(domains.id, body.id));
      await logAudit({ userId: user.id, actorName: user.name, action: "domain.update", targetType: "domain", targetId: body.id, detail: cur.name });
      return Response.json({ ok: true });
    }

    if (body.action === "delete") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(domains).where(eq(domains.id, body.id)).limit(1);
      if (!cur) return fail(404, "域不存在");
      /**
       * 删域的同时把表的归属**清空**（变成未归类），而不是让 domainId 悬空。
       * 悬空的话，那些表既不在任何域里、又指向一个不存在的 id，
       * 域地图统计和「未归类」计数都会失真。
       */
      const affected = await db.select({ id: objects.id }).from(objects).where(eq(objects.domainId, body.id));
      if (affected.length > 0) {
        await db.update(objects).set({ domainId: "" }).where(inArray(objects.id, affected.map((o) => o.id)));
      }
      await db.delete(domains).where(eq(domains.id, body.id));
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "domain.delete",
        targetType: "domain",
        targetId: body.id,
        detail: `${cur.name}（${affected.length} 张表转为未归类）`,
      });
      return Response.json({ ok: true, unassigned: affected.length });
    }

    /**
     * 给**数据源**设默认域：库里没单独指定域的表自动跟随。
     *
     * 这是「继承」而不是「批量赋值」：只改数据源上这一个字段，
     * 不改任何表的 domainId。所以：
     *   - 之后新扫描进来的表自动归入（批量赋值做不到）
     *   - 改库的域时，所有跟随的表一起变
     *   - 单独指定过域的表不受影响（显式覆盖优先）
     */
    if (body.action === "set_datasource_default") {
      const user = await requirePermission("catalog:write");
      if (!body.datasourceId) return fail(400, "缺少 datasourceId");
      const domainId = (body.domainId ?? "").trim();
      if (domainId) {
        const [d] = await db.select().from(domains).where(eq(domains.id, domainId)).limit(1);
        if (!d) return fail(404, "域不存在");
      }
      const [ds] = await db.select().from(datasources).where(eq(datasources.id, body.datasourceId)).limit(1);
      if (!ds) return fail(404, "数据源不存在");

      await db.update(datasources).set({ defaultDomainId: domainId }).where(eq(datasources.id, body.datasourceId));
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "domain.datasource_default",
        targetType: "datasource",
        targetId: body.datasourceId,
        detail: `${ds.name} → ${domainId || "无默认域"}`,
      });
      return Response.json({ ok: true });
    }

    if (body.action === "assign" || body.action === "assign_bulk") {
      const user = await requirePermission("catalog:write");
      const ids = body.action === "assign" ? (body.objectId ? [body.objectId] : []) : (body.objectIds ?? []);
      if (ids.length === 0) return fail(400, "缺少 objectId / objectIds");

      const domainId = (body.domainId ?? "").trim();
      if (domainId) {
        const [d] = await db.select().from(domains).where(eq(domains.id, domainId)).limit(1);
        if (!d) return fail(404, "域不存在");
      }
      await db.update(objects).set({ domainId }).where(inArray(objects.id, ids));
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "domain.assign",
        targetType: "table",
        targetId: ids[0] ?? "",
        detail: `${ids.length} 张表 → ${domainId || "未归类"}`,
      });
      return Response.json({ ok: true, count: ids.length });
    }

    return fail(400, "未知操作");
  });
}
