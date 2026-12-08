import { redirect, notFound } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { loadAllDerivedFields } from "@/server/fields/store";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { and, desc, eq, inArray } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { parseJson } from "@/lib/utils";
import { loadFieldTags, domainOfMany, loadDomains } from "@/server/govern/field-assets";
import { normalizeDefaultFilter } from "@/server/govern/default-filter";
import { parseGrainKeys } from "@/server/govern/grain";
import { FieldsConfig } from "./config-client";

export const dynamic = "force-dynamic";

/**
 * 元数据配置（左树右表单）
 *
 * 这是**取代**原「表详情 → 字段与治理信息」页的唯一配置入口：
 *   左：数据源全量「表 + 字段」两层树（不折叠）+ 配置进度
 *   右：选中表 / 字段的全部治理配置
 *
 * 覆盖原表详情页的所有配置项：
 *   表级：中文名、描述、敏感级别、负责人、认证、时间维度、问数召回、关联关系、关联指标、关联术语、样例数据
 *   字段级：中文名、注释、语义类型、业务角色、敏感分类、启用开关、别名、关键词、标签
 *   列表：质量规则（增删改执行）、同义词（增删）
 *
 * 业务域为**单向推导**（列标签 domain 并集），表级只读；objects.domain 仅作历史值展示。
 */
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ datasourceId: string }>;
  searchParams: Promise<{ table?: string; column?: string }>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "source:read") && !can(user, "catalog:read") && !can(user, "catalog:write")) redirect("/");

  const { datasourceId: dsId } = await params;
  const { table: focusTableId, column: focusColumnId } = await searchParams;
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, dsId)).limit(1);
  if (!ds) notFound();

  const plan = await accessPlanFor(user, dsId, { datasourceDefaultScopeId: ds.defaultScopeId });
  const seeAll = user.isAdmin || can(user, "catalog:write");

  const allObjects = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, dsId), eq(objects.missing, 0)))
    .orderBy(objects.schemaName, objects.name);
  const visible = allObjects.filter((o) => seeAll || tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));
  const visibleIds = visible.map((o) => o.id);

  const cols = await loadColumnsOfObjects(visibleIds);

  const tagList = await loadFieldTags();
  const tagMap = new Map(tagList.map((t) => [t.key, t]));

  /** 表级业务域：一次读完，避免逐表 N+1 */
  const domainMap = await domainOfMany(visibleIds);
  /** 可选的域列表（给「表归属域」下拉用） */
  const allDomains = await loadDomains();

  const colsByObject = new Map<string, typeof cols>();
  for (const c of cols) {
    const arr = colsByObject.get(c.objectId) ?? [];
    arr.push(c);
    colsByObject.set(c.objectId, arr);
  }

  /**
   * 每张表涉及的指标（派生字段）。指标不挂表，归属由**输入的字段**反推；
   * 跨表指标会在涉及的每张表上都出现。
   */
  const derivedAll = await loadAllDerivedFields();
  const nativeObjOf = new Map(cols.map((c) => [c.id, c.objectId]));
  const metricByObject = new Map<string, typeof derivedAll>();
  for (const f of derivedAll) {
    if (!f.enabled || f.derived?.status === "deprecated") continue;
    const seen = new Set<string>();
    for (const inp of f.derived?.inputs ?? []) {
      // 输入是字段 id（fld_xxx），换回列 id 再查所属表
      const oid = nativeObjOf.get(inp.fieldId.replace(/^fld_/, ""));
      if (!oid || seen.has(oid)) continue;
      seen.add(oid);
      const arr = metricByObject.get(oid) ?? [];
      arr.push(f);
      metricByObject.set(oid, arr);
    }
  }

  const dsName = ds.name;
  const cfg = parseJson<Record<string, unknown>>(ds.config, {});

  return (
    <FieldsConfig
      canWrite={can(user, "catalog:write")}
      canAsk={can(user, "ask:use")}
      canSyncFk={can(user, "scan:run")}
      datasource={{ id: ds.id, name: dsName, type: ds.type, schema: String(cfg.database ?? "").trim() }}
      tagOptions={tagList}
      domainOptions={allDomains.map((d) => ({ id: d.id, name: d.name }))}
      datasourceDefaultDomain={(() => {
        const dd = allDomains.find((x) => x.id === ds.defaultDomainId);
        return dd ? { id: dd.id, name: dd.name } : null;
      })()}
      focus={{ tableId: focusTableId, columnId: focusColumnId }}
      tableScopes={plan.scope.scopes.map((s) => s.name)}
      scopeUnrestricted={seeAll}
      tables={visible.map((o) => {
        const objCols = colsByObject.get(o.id) ?? [];
        /** 表级业务域：objects.domainId 直接指定（一张表至多一个） */
        const domSelf = domainMap.get(o.id);
        const domains = domSelf ? [domSelf.name] : [];
        return {
          id: o.id,
          schema: o.schemaName,
          name: o.name,
          kind: o.kind,
          displayName: o.displayName,
          comment: o.comment,
          description: o.description,
          owner: o.owner,
            certified: o.certified === 1,
          rowCount: o.rowCount,
          sizeBytes: o.sizeBytes,
          lastSyncedAt: o.lastSyncedAt,
          timeDimension: o.timeDimension,
          // 业务粒度键：用哪几列唯一定位一行（随问数上下文下发）
          grain: parseGrainKeys(o.grain),
          grainNote: o.grainNote,
          // 表级默认筛选：下游使用这张表时必须带上的条件
          defaultFilter: normalizeDefaultFilter(o.defaultFilter),
          domainId: o.domainId,
          domains,
          inSemanticLayer: o.enabled === 1,
          showColumnsCount: 0,
          columns: objCols.map((c) => ({
            id: c.id,
            name: c.name,
            dataType: c.dataType,
            semanticType: c.semanticType,
            role: c.role,
            enabled: c.enabled === 1,
            comment: c.comment,
            displayName: c.displayName,
            classification: c.classification,
            isPk: c.isPk === 1,
            isNullable: c.isNullable === 1,
            stats: parseJson<Record<string, unknown>>(c.stats, {}),
            aliases: parseJson<string[]>(c.aliases, []),
            keywords: parseJson<string[]>(c.keywords, []),
            tags: parseJson<string[]>(c.tags, []),
          })),
          metrics: (metricByObject.get(o.id) ?? []).map((m) => ({
            id: m.id,
            code: m.derived?.code ?? "",
            name: m.displayName || m.key,
            dataType: m.dataType,
            status: m.derived?.status ?? "draft",
            unit: m.derived?.unit ?? "",
          })),
          aliases: parseJson<string[]>(o.aliases, []),
          keywords: parseJson<string[]>(o.keywords, []),
        };
      })}
    />
  );
}
