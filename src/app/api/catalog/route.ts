import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { objects, datasources } from "@/server/db/schema";
import { and, eq, like, or, inArray } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { cleanWords, loadFieldTags, MAX_ALIASES, MAX_KEYWORDS, tableDomains } from "@/server/govern/field-assets";
import { parseJson, toJson } from "@/lib/utils";

/** 数据目录列表：支持按数据源 / 关键字 / 业务域 / 认证状态过滤，并遵守数据授权
 *
 * 业务域说明：按 `domain` 过滤时，匹配的是**由字段标签推导出的业务域并集**（列 → 表单向），
 * 不再读取 objects.domain（该字段已关闭写入口，仅保留历史值）。
 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限查看数据目录");
    const sp = new URL(req.url).searchParams;
    const datasourceId = sp.get("datasourceId");
    const q = (sp.get("q") ?? "").trim();
    const domain = sp.get("domain") ?? "";
    const certified = sp.get("certified");
    const limit = Math.min(Number(sp.get("limit") ?? 200), 500);

    const dsList = await db.select().from(datasources);
    const clauses = [eq(objects.missing, 0)];
    if (datasourceId) clauses.push(eq(objects.datasourceId, datasourceId));
    if (certified === "1") clauses.push(eq(objects.certified, 1));
    if (q) {
      clauses.push(
        or(
          like(objects.name, `%${q}%`),
          like(objects.displayName, `%${q}%`),
          like(objects.comment, `%${q}%`),
          like(objects.description, `%${q}%`),
        )!,
      );
    }
    const rows = await db.select().from(objects).where(and(...clauses)).limit(limit);
    const ids = rows.map((r) => r.id);
    const colRows = await loadColumnsOfObjects(ids);
    const colCount = new Map<string, number>();
    for (const c of colRows) colCount.set(c.objectId, (colCount.get(c.objectId) ?? 0) + 1);

    // 业务域改为**由字段标签单向推导**（列 → 表），不再读 objects.domain
    const tagList = await loadFieldTags();
    const tagMap = new Map(tagList.map((t) => [t.key, t]));
    const tagsByObject = new Map<string, { enabled: boolean; tags: string[] }[]>();
    for (const c of colRows) {
      const list = tagsByObject.get(c.objectId) ?? [];
      list.push({ enabled: c.enabled === 1, tags: parseJson<string[]>(c.tags, []) });
      tagsByObject.set(c.objectId, list);
    }
    const deriveDomains = (objectId: string) => tableDomains(tagsByObject.get(objectId) ?? [], tagMap);

    // 授权过滤
    const plans = new Map<string, Awaited<ReturnType<typeof accessPlanFor>>>();
    for (const d of dsList) {
      plans.set(d.id, await accessPlanFor(user, d.id, { datasourceDefaultScopeId: d.defaultScopeId }));
    }
    const dsName = new Map(dsList.map((d) => [d.id, d.name]));
    const dsType = new Map(dsList.map((d) => [d.id, d.type]));

    const withDomains = rows.map((r) => ({ r, domains: deriveDomains(r.id) }));
    const filtered = domain ? withDomains.filter((x) => x.domains.includes(domain)) : withDomains;

    const visible = filtered.filter((x) => {
      const plan = plans.get(x.r.datasourceId);
      return plan ? tableAllowed(plan, `${x.r.schemaName}.${x.r.name}`, x.r.name) : false;
    });

    return Response.json({
      total: rows.length,
      visible: visible.length,
      // 可选业务域 = 全量派生并集（用于筛选下拉）
      domains: Array.from(new Set(withDomains.flatMap((x) => x.domains))).sort(),
      items: visible.map(({ r, domains }) => ({
        id: r.id,
        datasourceId: r.datasourceId,
        datasourceName: dsName.get(r.datasourceId) ?? "",
        sourceType: dsType.get(r.datasourceId) ?? "",
        schema: r.schemaName,
        name: r.name,
        kind: r.kind,
        displayName: r.displayName,
        comment: r.comment,
        domain: domains[0] ?? "",
        domains,
        certified: r.certified === 1,
        rowCount: r.rowCount,
        sizeBytes: r.sizeBytes,
        columnCount: colCount.get(r.id) ?? 0,
        popularity: r.popularity,
        lastSyncedAt: r.lastSyncedAt,
      })),
    });
  });
}

/** 维护表的业务信息（中文名、描述、敏感级别、是否认证）
 *
 * 业务域（domain）**已关闭写入口**：业务域改为由字段标签（columns.tags）单向推导得出，
 * 表级只读。历史 domain 值保留在库里仅供只读展示，不再接受写入。
 */
export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("catalog:write");
    const body = await json<{
      id: string;
      displayName?: string;
      description?: string;
      certified?: boolean;
      owner?: string;
      /** 表级别名：这张表的其他叫法（保义），JSON string[] */
      aliases?: string[];
      /** 表级关键词：检索线索（不保义），JSON string[] */
      keywords?: string[];
    }>(req);
    if (!body.id) return fail(400, "缺少 id");
    await db
      .update(objects)
      .set({
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.certified !== undefined ? { certified: body.certified ? 1 : 0 } : {}),
        ...(body.owner !== undefined ? { owner: body.owner } : {}),
        ...(body.aliases !== undefined ? { aliases: toJson(cleanWords(body.aliases, MAX_ALIASES)) } : {}),
        ...(body.keywords !== undefined ? { keywords: toJson(cleanWords(body.keywords, MAX_KEYWORDS)) } : {}),
      })
      .where(eq(objects.id, body.id));
    return Response.json({ ok: true, by: user.name });
  });
}

/** 批量自动补全业务域 —— 已停用
 *
 * 业务域只能来自字段标签，列标签只能人工赋（不做任何回填、不自动生成）。
 * 本接口保留路由以返回明确提示，避免旧调用方静默失效。
 */
export async function PUT() {
  return handle(async () => {
    await requirePermission("catalog:write");
    return fail(
      410,
      "业务域的自动推断已停用：业务域现在由字段标签单向推导。请在表详情里为字段标注标签，或前往「标签管理」维护词表。",
    );
  });
}
