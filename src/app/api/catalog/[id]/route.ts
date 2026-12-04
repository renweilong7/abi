import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { objects, columns, datasources, metrics, semanticTables, qualityRules, qualityResults } from "@/server/db/schema";
import { and, desc, eq, inArray } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { parseJson } from "@/lib/utils";
import { getDriver } from "@/server/connectors/pool";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { applyRowRules } from "@/server/policy/scope";
import { loadDefaultFilters, normalizeDefaultFilter } from "@/server/govern/default-filter";
import { checkPredicates, conditionTreeSql, groupSize, parseConditionTree, type PredicateGroup } from "@/server/govern/predicate";
import { logAudit } from "@/server/audit";
import { classifyColumn, guessColumnRole, guessSemanticType } from "@/server/govern/profile";
import { GRAIN_NOTE_MAX_LEN, formatGrainKeys, parseGrainKeys, serializeGrainKeys, validateGrainKeys } from "@/server/govern/grain";
import { domainSummaryFor } from "@/server/govern/field-assets";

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

    const cols = await db.select().from(columns).where(eq(columns.objectId, id)).orderBy(columns.position);
    const metricRows = await db.select().from(metrics);
    const semTables = await db.select().from(semanticTables).where(eq(semanticTables.objectId, id));
    const semIds = new Set(semTables.map((s) => s.id));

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
        /** 业务域：由列标签单向推导（与 browse_catalog / 元数据页同口径） */
        domains: (await domainSummaryFor(obj.id)).domains,
        owner: obj.owner,
        sensitivity: obj.sensitivity,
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
      // 表级治理配置（时间维度与语义模型开关存放在语义层表上）
      semanticConfig: semTables.length
        ? { id: semTables[0].id, enabled: semTables[0].enabled === 1, timeDimension: obj.timeDimension }
        : null,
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
        inSemanticLayer: semTables.length > 0,
        /** 表级默认筛选：条件树（AND / OR / NOT + 括号），下游使用这张表时必须带上 */
        defaultFilter: normalizeDefaultFilter(obj.defaultFilter),
        defaultFilterSql: groupSize(normalizeDefaultFilter(obj.defaultFilter))
          ? conditionTreeSql(normalizeDefaultFilter(obj.defaultFilter), "", true, ds.type as "clickhouse" | "mysql" | "postgres" | "sqlite")
          : "",
      },
      // 本表的质量规则 + 最近一次结果
      quality: await db
        .select()
        .from(qualityRules)
        .where(eq(qualityRules.datasourceId, ds.id))
        .then(async (all) => {
            const mine = all.filter((r) => r.tableName === obj.name && (!r.schemaName || r.schemaName === obj.schemaName || r.schemaName === "main"));
            const results = mine.length
              ? await db.select().from(qualityResults).where(inArray(qualityResults.ruleId, mine.map((m) => m.id))).orderBy(desc(qualityResults.runAt))
              : [];
            const latest = new Map<string, (typeof results)[number]>();
            for (const r of results) if (!latest.has(r.ruleId)) latest.set(r.ruleId, r);
            return mine.map((r) => ({
              id: r.id,
              name: r.name,
              columnName: r.columnName,
              dimension: r.dimension,
              type: r.type,
              threshold: r.threshold,
              expression: r.expression,
              severity: r.severity,
              enabled: r.enabled === 1,
              schedule: r.schedule,
              lastResult: latest.get(r.id)
                ? {
                    status: latest.get(r.id)!.status,
                    metricValue: latest.get(r.id)!.metricValue,
                    message: latest.get(r.id)!.message,
                    runAt: latest.get(r.id)!.runAt,
                  }
                : null,
            }));
          }),
      metrics: metricRows
        .filter((m) => m.semanticTableId && semIds.has(m.semanticTableId))
        .map((m) => ({ id: m.id, code: m.code, name: m.name, agg: m.agg, metricColumn: m.metricColumn, status: m.status, unit: m.unit })),
      inSemanticLayer: semTables.length > 0,
      sample,
      policy: {
        unrestricted: user.isAdmin || can(user, "catalog:write"),
        scopes: plan.scope.scopes.map((s) => ({ name: s.name, rows: s.rowRules.length, cols: s.columnRules.length })),
      },
    });
  });
}

/** 维护字段的业务信息 */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requirePermission("catalog:write");
    const { id } = await ctx.params;
    const body = await json<{
      timeDimension?: string;
      /** 业务粒度键：选哪些列唯一定位一行（传 [] 表示清除） */
      grain?: unknown;
      /** 粒度补充说明（一句话；传 "" 表示清除） */
      grainNote?: string;
      /** 表级默认筛选：Predicate[]（传 [] 表示清除） */
      /** 条件树 `{ items: [...] }`（旧数组形态也接受，等于全部 AND） */
      defaultFilter?: unknown;
      columnId?: string;
      displayName?: string;
      comment?: string;
      semanticType?: string;
      role?: string;
      enabled?: boolean;
      classification?: string;
    }>(req);
    /**
     * 表级默认筛选：下游使用这张表时必须带上的条件。
     *
     * 只接受「列 op 字面量」的结构化条件（不接受自由 SQL），写前校验：
     *   - 字段必须存在且**未停用**（停用列不会进入任何下游）
     *   - 操作符、值的个数与形态必须合法
     * 传空数组表示清除。
     */
    if (body.defaultFilter !== undefined) {
      // PATCH 入口已经 requirePermission("catalog:write")，这里只取当前用户用于审计
      const session = await requireUser();
      const [obj] = await db.select().from(objects).where(eq(objects.id, id)).limit(1);
      if (!obj) return fail(404, "表不存在");
      const cols = await db.select().from(columns).where(and(eq(columns.objectId, id), eq(columns.enabled, 1)));
      // 解析 + 归一：接受条件树 { items: [...] } 或旧数组形态；操作符统一成大写字面量
      const tree = parseConditionTree(body.defaultFilter);
      const err = checkPredicates(tree, new Set(cols.map((c) => c.name)));
      if (err) return fail(400, err);
      // 按字段类型标注 numeric：数值/日期列原样渲染，其余一律加引号（年份、邮编不能变数字）
      const typeOf = new Map(cols.map((c) => [c.name, c.dataType]));
      tagNumeric(tree, typeOf);
      await db.update(objects).set({ defaultFilter: JSON.stringify(tree) }).where(eq(objects.id, id));
      await logAudit({
        userId: session.id,
        actorName: session.name,
        action: "table.default_filter.update",
        targetType: "table",
        targetId: obj.id,
        detail: `${obj.schemaName}.${obj.name} → ${groupSize(tree) ? JSON.stringify(tree) : "（清除）"}`,
      });
      // 回传归一后的树：前端拿它作为「已保存」的基准，避免两边结构不一致
      return Response.json({ ok: true, defaultFilter: tree });
    }

    // 表级：时间维度字段直接配置在表上，不依赖是否纳入语义模型
    if (body.timeDimension !== undefined) {
      if (body.timeDimension) {
        const cols = await db.select().from(columns).where(eq(columns.objectId, id));
        if (!cols.some((c) => c.name === body.timeDimension)) return fail(400, "时间维度必须是本表字段");
      }
      await db.update(objects).set({ timeDimension: body.timeDimension || "" }).where(eq(objects.id, id));
      return Response.json({ ok: true });
    }

    /**
     * 业务粒度：「这张表的一行代表什么」，用**哪几列的组合**唯一定位一行 + 一句补充说明。
     *
     * 粒度键只下发给模型做口径判断，**不进入 SQL 改写**，所以校验比默认筛选宽松：
     *   - 必须至少选一列，字段必须存在且**启用**（停用列不进任何下游，选它当粒度键没意义）
     *   - 不许重复；顺序保留用户勾选顺序（复合键的列序在展示与提示词里保持一致）
     * 传 [] 表示清除。写成功回传归一后的结构，前端拿它作为「已保存」的基准。
     */
    if (body.grain !== undefined || body.grainNote !== undefined) {
      const session = await requireUser();
      const [obj] = await db.select().from(objects).where(eq(objects.id, id)).limit(1);
      if (!obj) return fail(404, "表不存在");

      const patch: { grain?: string; grainNote?: string } = {};
      let nextKeys = parseGrainKeys(obj.grain);
      if (body.grain !== undefined) {
        const empty = Array.isArray(body.grain) && body.grain.length === 0;
        if (empty) nextKeys = [];
        else {
          const cols = await db.select().from(columns).where(and(eq(columns.objectId, id), eq(columns.enabled, 1)));
          const { keys, err } = validateGrainKeys(body.grain, new Set(cols.map((c) => c.name)));
          if (err) return fail(400, err);
          nextKeys = keys;
        }
        patch.grain = serializeGrainKeys(nextKeys);
      }
      if (body.grainNote !== undefined) {
        if (typeof body.grainNote !== "string") return fail(400, "粒度说明必须是文本");
        patch.grainNote = body.grainNote.trim().slice(0, GRAIN_NOTE_MAX_LEN);
      }
      await db.update(objects).set(patch).where(eq(objects.id, id));
      const grainNote = patch.grainNote ?? obj.grainNote;
      const desc = `${formatGrainKeys(nextKeys) || "（清除）"}${grainNote ? ` · ${grainNote}` : ""}`;
      await logAudit({
        userId: session.id,
        actorName: session.name,
        action: "table.grain.update",
        targetType: "table",
        targetId: obj.id,
        detail: `${obj.schemaName}.${obj.name} → ${desc}`,
      });
      return Response.json({ ok: true, grain: nextKeys, grainNote });
    }

    if (!body.columnId) return fail(400, "缺少 columnId");
    const [col] = await db.select().from(columns).where(eq(columns.id, body.columnId)).limit(1);
    if (!col || col.objectId !== id) return fail(404, "字段不存在");
    await db
      .update(columns)
      .set({
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.semanticType !== undefined ? { semanticType: body.semanticType } : {}),
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
        ...(body.classification !== undefined ? { classification: body.classification } : {}),
      })
      .where(eq(columns.id, body.columnId));
    return Response.json({ ok: true });
  });
}

/** 对全部字段重新推断语义类型与敏感级别（批量，用于扫描后一键补全） */
export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    await requirePermission("catalog:write");
    const { id } = await ctx.params;
    const cols = await db.select().from(columns).where(eq(columns.objectId, id));
    for (const c of cols) {
      const cls = classifyColumn(c.name, c.comment);
      const st = guessSemanticType(c.name, c.dataType, c.isPk === 1);
      await db
        .update(columns)
        .set({
          semanticType: st,
          role: c.role === "none" ? guessColumnRole(st) : c.role,
          classification: c.classification === "none" ? cls.classification : c.classification,
        })
        .where(eq(columns.id, c.id));
    }
    return Response.json({ updated: cols.length });
  });
}

/**
 * 给条件树里的叶子打上 `numeric` 标记：
 * 数值/日期类型的列按原样渲染（`amount >= 100`），其余按字符串渲染（`year >= '2024'`）。
 * 递归处理分组，写库前统一在这里做，读路径不必关心字段类型。
 */
function tagNumeric(group: PredicateGroup, typeOf: Map<string, string>): void {
  for (const item of group.items) {
    if ("items" in item) {
      tagNumeric(item, typeOf);
      continue;
    }
    item.numeric = isNumericType(typeOf.get(item.column) ?? "");
  }
}

/** 判断字段类型是否应走数值/日期比较（文本、编码类字段一律加引号） */
function isNumericType(dataType: string): boolean {
  const t = dataType.toLowerCase();
  return /^(u?int|int|bigint|smallint|tinyint|mediumint|float|double|decimal|numeric|number|real|money)/.test(t);
}
