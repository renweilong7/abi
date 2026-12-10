import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { objects, datasources } from "@/server/db/schema";
import { loadRecallableDefinitions } from "@/server/govern/business-definitions";
import { eq } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { parseJson } from "@/lib/utils";
import { getDriver } from "@/server/connectors/pool";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { applyRowRules } from "@/server/policy/scope";
import { loadDefaultFilters, normalizeDefaultFilter } from "@/server/govern/default-filter";
import { conditionTreeSql, groupSize } from "@/server/govern/predicate";
import { parseGrainKeys } from "@/server/govern/grain";
import { domainOf } from "@/server/govern/field-assets";
import { loadColumnsOfObjects } from "@/server/fields/read";
import {
  getFieldByColumnId,
  reclassifyColumns,
  setDefaultFilter,
  setGrain,
  setTableDomain,
  setTimeDimension,
  updateColumns,
} from "@/server/govern/catalog-write";

/** 表详情 + 字段 + 关联治理资产 + 样例数据 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const { id } = await ctx.params;
    const [obj] = await db.select().from(objects).where(eq(objects.id, id)).limit(1);
    if (!obj) return fail(404, "表不存在");
    const [ds] = await db.select().from(datasources).where(eq(datasources.id, obj.datasourceId)).limit(1);
    if (!ds) return fail(404, "数据源不存在");

    const plan = await accessPlanFor(user, ds.id, { datasourceDefaultScopeId: ds.defaultScopeId });
    const allowed = user.isAdmin || can(user, "catalog:write") || tableAllowed(plan, `${obj.schemaName}.${obj.name}`, obj.name);
    if (!allowed) return fail(403, "该表不在你的数据授权范围内");

    const cols = await loadColumnsOfObjects([id]);
    /**
     * 该表涉及的业务口径：口径不挂表，归属由**输入绑定反推**——
     * 只要有一条输入绑定指向本表的字段，就算这张表被这条口径引用。
     * `ResolvedInput.objectId` 是服务端现场解析出来的，直接按它匹配，
     * 不必再去做列 id ↔ 字段 id 的手工映射（字段被删 / 不是原生字段时它为空或不等于本表 id，
     * 那种绑定本来也不该算作「本表涉及的口径」）。
     */
    const recallableDefs = await loadRecallableDefinitions();

    /** 表级业务域：一张表至多一个，未归类为空数组 */
    const domSelf = await domainOf(id);
    const domainList = domSelf ? [domSelf.name] : [];

    const maskRules = plan.scope.scopes.flatMap((s) => s.columnRules.filter((r) => r.datasourceId === ds.id));

    // 样例数据（受限：默认 20 行，走行级过滤 + 列级遮蔽）
    let sample: { columns: { name: string; type: string }[]; rows: Record<string, unknown>[]; error?: string } = { columns: [], rows: [] };
    const sp = new URL(req.url).searchParams;
    if (sp.get("sample") === "1") {
      try {
        const src = await getDriver(ds.id);
        const q = src.dialect;
        const table = q === "sqlite" ? `"${obj.name}"` : `${q === "mysql" ? "`" + obj.schemaName + "`" : '"' + obj.schemaName + '"'}.${q === "mysql" ? "`" + obj.name + "`" : '"' + obj.name + '"'}`;
        // 预览同样走「行级过滤 + 列级遮蔽」，且只查询可见字段
        const denied = new Set(
          plan.scope.scopes
            .flatMap((sc) => sc.columnRules)
            .filter((r) => r.datasourceId === ds.id && r.action === "deny" && (r.table === "*" || r.table === obj.name))
            .map((r) => r.column.toLowerCase()),
        );
        const selectable = cols.filter((c) => c.enabled === 1 && !denied.has(c.name.toLowerCase())).slice(0, 40);
        if (selectable.length === 0) {
          sample.error = "该表的字段均受数据范围保护，无法预览";
        } else {
          const selectList = selectable
            .map((c) => (src.dialect === "mysql" ? `\`${c.name}\`` : `"${c.name}"`))
            .join(", ");
          const base = `SELECT ${selectList} FROM ${table} LIMIT 20`;
          /**
           * 预览同样带**表级默认筛选**：治理人员在配置时看到的样例，
           * 应当与「问数/下游使用这张表时」看到的数据口径一致。
           */
          const df = await loadDefaultFilters(ds.id, src.dialect);
          const rw = applyRowRules(src.dialect, base, plan.scope, ds.id, { defaultFilters: df.byKey });
          if (rw.blocked.length > 0) {
            sample.error = `字段 ${rw.blocked.join("、")} 受保护，无法预览`;
          } else {
            const r = await src.driver.execute(rw.sql, { timeoutMs: 20_000, maxRows: 20 });
            sample = { columns: r.columns, rows: r.rows.slice(0, 20) };
          }
        }
      } catch (e) {
        sample.error = (e as Error).message;
      }
    }

    return Response.json({
      object: {
        id: obj.id,
        datasourceId: obj.datasourceId,
        datasourceName: ds.name,
        sourceType: ds.type,
        schema: obj.schemaName,
        name: obj.name,
        kind: obj.kind,
        displayName: obj.displayName,
        comment: obj.comment,
        description: obj.description,
        /** 业务域：`objects.domainId` 直接指定（与 browse_catalog / search_assets 同口径） */
        domains: domainList,
        owner: obj.owner,
        certified: obj.certified === 1,
        rowCount: obj.rowCount,
        sizeBytes: obj.sizeBytes,
        lastSyncedAt: obj.lastSyncedAt,
        popularity: obj.popularity,
      },
      columns: cols.map((c) => {
        const rule = maskRules.find((r) => r.column.toLowerCase() === c.name.toLowerCase());
        return {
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
          policy: rule ? rule.action : null,
        };
      }),
      /**
       * 表级治理配置：时间维度与「纳入问数」开关都在 `objects` 上（语义层表已删除）。
       *
       * 保留这个字段名是为了不打断已有前端；`enabled` 现在是 `objects.enabled`，
       * **默认 true**（默认召回、显式排除），所以它不再可能为 `null`。
       */
      semanticConfig: { id: obj.id, enabled: obj.enabled === 1, timeDimension: obj.timeDimension },
      tableConfig: {
        timeDimension: obj.timeDimension,
        /**
         * 业务粒度键：用哪几列的组合唯一定位一行。
         * 顺带把配置时的字段可用性带出来，前端据此标出「已停用 / 已不存在」的旧键，
         * 而不是让用户看到一个空选择框却不知道为什么。
         */
        grain: parseGrainKeys(obj.grain),
        grainNote: obj.grainNote,
        grainAvailability: parseGrainKeys(obj.grain).map((name) => {
          const c = cols.find((x) => x.name === name);
          return { name, enabled: c ? c.enabled === 1 : false, exists: Boolean(c) };
        }),
        inSemanticLayer: obj.enabled === 1,
        /** 表级默认筛选：条件树（AND / OR / NOT + 括号），下游使用这张表时必须带上 */
        defaultFilter: normalizeDefaultFilter(obj.defaultFilter),
        defaultFilterSql: groupSize(normalizeDefaultFilter(obj.defaultFilter))
          ? conditionTreeSql(normalizeDefaultFilter(obj.defaultFilter), "", true, ds.type as "clickhouse" | "mysql" | "postgres" | "sqlite")
          : "",
      },
      /**
       * 引用本表的业务口径。字段名仍是 `metrics`（前端契约不变），值是业务口径。
       *
       * `definitionSummary` 只给一段摘要：表详情侧栏用它说明「这条口径跟这张表什么关系」，
       * 完整定义最长 8000 字，塞进表详情没有意义，要看全文去业务口径页。
       */
      metrics: recallableDefs
        .filter((d) => d.inputs.some((i) => i.objectId === id))
        .map((d) => ({
          id: d.id,
          name: d.name,
          key: d.key,
          status: d.status,
          definitionSummary: summarize(d.definition),
          /** 本表是哪几个变量的来源（空 = 经由关联输入间接涉及） */
          inputAliases: d.inputs.filter((i) => i.objectId === id && i.resolved).map((i) => i.alias),
        })),
      inSemanticLayer: obj.enabled === 1,
      sample,
      policy: {
        unrestricted: user.isAdmin || can(user, "catalog:write"),
        scopes: plan.scope.scopes.map((s) => ({ name: s.name, rows: s.rowRules.length, cols: s.columnRules.length })),
      },
    });
  });
}

/**
 * 维护表的治理属性
 *
 * 写逻辑全部收口在 `server/govern/catalog-write.ts`（AI 提案执行走同一套，见
 * docs/ai-governance-design.md §5.1）。本函数只负责**判断入参说的是哪一种属性**
 * 并按原顺序分发 —— 入参契约（`defaultFilter` / `domainId` / `timeDimension` /
 * `grain` / 列属性）与历史保持一致，前端零改动：
 *
 *   defaultFilter → 表级默认筛选（条件树）
 *   domainId      → 表的业务域归属
 *   timeDimension → 时间维度字段
 *   grain         → 业务粒度键
 *   columnId      → 字段属性（含是否纳入问数、中文名、注释、语义、角色、敏感级）
 */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requirePermission("catalog:write");
    const { id } = await ctx.params;
    const body = await json<{
      /** 所属业务域（传 "" 表示取消归类） */
      domainId?: string;
      timeDimension?: string;
      /** 业务粒度键：选哪些列唯一定位一行（传 [] 表示清除） */
      grain?: unknown;
      /** 粒度补充说明（一句话；传 "" 表示清除） */
      grainNote?: string;
      /** 表级默认筛选：条件树 `{ items: [...] }`（旧数组形态也接受，等于全部 AND） */
      defaultFilter?: unknown;
      columnId?: string;
      displayName?: string;
      comment?: string;
      semanticType?: string;
      role?: string;
      enabled?: boolean;
      classification?: string;
    }>(req);

    // 表级默认筛选：只接受「列 op 字面量」的结构化条件，字段必须存在且未停用。
    // 回传归一后的树：前端拿它作为「已保存」的基准，避免两边结构不一致。
    if (body.defaultFilter !== undefined) {
      const r = await setDefaultFilter(id, body.defaultFilter, user);
      return Response.json({ ok: true, defaultFilter: r.after });
    }

    if (body.domainId !== undefined) {
      await setTableDomain(id, body.domainId, user);
      return Response.json({ ok: true });
    }

    if (body.timeDimension !== undefined) {
      await setTimeDimension(id, body.timeDimension, user);
      return Response.json({ ok: true });
    }

    if (body.grain !== undefined || body.grainNote !== undefined) {
      const r = await setGrain(
        id,
        {
          ...(body.grain !== undefined ? { grain: body.grain } : {}),
          ...(body.grainNote !== undefined ? { grainNote: body.grainNote } : {}),
        },
        user,
      );
      return Response.json({ ok: true, grain: parseGrainKeys(r.after.grain), grainNote: r.after.grainNote });
    }

    if (!body.columnId) return fail(400, "缺少 columnId");
    /**
     * 入参是列 id（前端与 `columnRules` 都以它为准），写入的是 `fields`（唯一权威源）。
     * 先确认这列确实属于本表：`/api/catalog/[id]` 的路径参数就是表 id，不能借此改别的表。
     */
    const field = await getFieldByColumnId(body.columnId);
    if (!field || field.objectId !== id) return fail(404, "字段不存在");
    await updateColumns(
      [body.columnId],
      {
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.semanticType !== undefined ? { semanticType: body.semanticType } : {}),
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.classification !== undefined ? { classification: body.classification } : {}),
      },
      user,
    );
    return Response.json({ ok: true });
  });
}

/** 对全部字段重新推断语义类型与敏感级别（批量，用于扫描后一键补全） */
export async function PUT(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requirePermission("catalog:write");
    const { id } = await ctx.params;
    const r = await reclassifyColumns(id, user);
    return Response.json({ updated: r.updated });
  });
}

/**
 * 定义摘要：把多行定义压成一行短文本。
 *
 * 只截断、不改写——删改措辞就等于替业务重新定义口径了。
 */
const DEFINITION_SUMMARY_MAX = 120;
function summarize(definition: string): string {
  const flat = definition.replace(/\s+/g, " ").trim();
  return flat.length > DEFINITION_SUMMARY_MAX ? `${flat.slice(0, DEFINITION_SUMMARY_MAX)}…` : flat;
}
