import { NextRequest } from "next/server";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import {
  assignTablesToDomain,
  createDomain,
  deleteDomain,
  loadDomainOverview,
  setDatasourceDefaultDomain,
  updateDomain,
} from "@/server/govern/domains";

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
 * **本文件只是协议层**：校验入参、取当前用户、把 `GovernError` 交给 `handle()` 转成响应。
 * 写逻辑（重名 key、实体清洗、删域的连带清理、审计）在 `server/govern/domains.ts`，
 * 因为 AI 提案执行必须与表单走同一套（见 docs/ai-governance-design.md §5.1）。
 *
 * 为什么域是表级单值：一张表同时落在多个域里时，「这个域有哪些表」答不出来，
 * 域地图里同一张表还会被数多次。历史上域由字段标签的 domain 并集推导，就是这个毛病
 * （且 8/9 的标签 domain 恰好等于自己的名字，纯冗余）。
 */

export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");

    const overview = await loadDomainOverview(true);
    return Response.json({
      domains: overview.domains,
      unclassifiedTableCount: overview.unclassifiedTableCount,
      totalTableCount: overview.totalTableCount,
      /** 数据源级默认域：库里没单独指定的表跟随它 */
      datasourceDefaults: overview.datasourceDefaults.map((d) => ({
        datasourceId: d.datasourceId,
        datasourceName: d.datasourceName,
        domainId: d.defaultDomainId,
      })),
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
      const row = await createDomain(
        {
          name: body.name ?? "",
          key: body.key,
          description: body.description,
          coreEntities: Array.isArray(body.coreEntities) ? (body.coreEntities as string[]) : [],
          enabled: body.enabled,
        },
        user,
      );
      return Response.json({ id: row.id }, { status: 201 });
    }

    if (body.action === "update") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      await updateDomain(
        body.id,
        {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.coreEntities !== undefined ? { coreEntities: Array.isArray(body.coreEntities) ? (body.coreEntities as string[]) : [] } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        },
        user,
      );
      return Response.json({ ok: true });
    }

    if (body.action === "delete") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const { unassigned } = await deleteDomain(body.id, user);
      return Response.json({ ok: true, unassigned });
    }

    /**
     * 给**数据源**设默认域：库里没单独指定域的表自动跟随。
     * 这是「继承」而不是「批量赋值」，详见 `server/govern/domains.ts`。
     */
    if (body.action === "set_datasource_default") {
      const user = await requirePermission("catalog:write");
      if (!body.datasourceId) return fail(400, "缺少 datasourceId");
      await setDatasourceDefaultDomain(body.datasourceId, body.domainId ?? "", user);
      return Response.json({ ok: true });
    }

    if (body.action === "assign" || body.action === "assign_bulk") {
      const user = await requirePermission("catalog:write");
      const ids = body.action === "assign" ? (body.objectId ? [body.objectId] : []) : (body.objectIds ?? []);
      if (ids.length === 0) return fail(400, "缺少 objectId / objectIds");
      const { changed } = await assignTablesToDomain(body.domainId ?? "", ids, user);
      // count 仍按「本次提交的表数」返回：老调用方用它显示「已归入 N 张表」
      return Response.json({ ok: true, count: ids.length, changed: changed.length });
    }

    return fail(400, "未知操作");
  });
}
