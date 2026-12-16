import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { objects, datasources } from "@/server/db/schema";
import { and, eq, like, or } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { domainByObject, loadDomains } from "@/server/govern/field-assets";
import { updateTablePatch } from "@/server/govern/catalog-write";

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

    /**
     * 表级业务域：`objects.domainId` 直接指定（一张表至多一个）。
     */
    const domOf = await domainByObject(rows.map((r) => r.id));
    const deriveDomains = (objectId: string) => {
      const d = domOf.get(objectId);
      return d ? [d.name] : [];
    };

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
      /** 可选业务域：全部启用的域（用于筛选下拉；不再从表上取并集，避免只列出「有表的域」导致漏选） */
      domains: (await loadDomains()).map((d) => d.name),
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

/** 维护表的业务信息（中文名、描述、认证、负责人、别名、关键词）
 *
 * 写逻辑在 `server/govern/catalog-write.ts`：AI 提案执行走同一个函数，
 * 校验、归一（别名 / 关键词上限）与 `logAudit` 只有一份。
 *
 * 业务域（domain）**不在这里**：表级归属由 `objects.domainId` 表达、走 `/api/domains` 的
 * `assign` 动作，改域与改元数据信息分开审计。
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
    await updateTablePatch(
      body.id,
      {
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.certified !== undefined ? { certified: body.certified } : {}),
        ...(body.owner !== undefined ? { owner: body.owner } : {}),
        ...(body.aliases !== undefined ? { aliases: body.aliases } : {}),
        ...(body.keywords !== undefined ? { keywords: body.keywords } : {}),
      },
      user,
    );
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
