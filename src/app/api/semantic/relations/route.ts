import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { semanticRelations, objects, datasources } from "@/server/db/schema";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { and, eq, or, inArray } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { newId, nowSeconds, parseJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import { dismissForeignKey, syncForeignKeys } from "@/server/govern/relations";
import { parseCols, serializeCols, validatePairs, sameEdge, formatCols } from "@/server/govern/relation-cols";
import {
  parseConditions,
  serializeConditions,
  validateConditions,
  type RelationCondition,
} from "@/server/govern/relation-conditions";
import { getDriver } from "@/server/connectors/pool";

/**
 * 表间关联关系（JOIN 路径）
 *
 *   GET    ?tableId=xxx              某张表相关的全部关系（两端都返回）
 *          ?datasourceId=xxx         整个数据源的关系
 *          ?onboardable=1&datasourceId=xxx  可纳入问数、但尚未纳入的表（供提示）
 *   POST   { action: "create" | "update" | "delete" | "toggle" | "discover" | "sync_fk" }
 *
 * 约定：左表是「多」端。同一条关系在两端的表详情里都会出现，但只有左表可编辑。
 */
type RelBody = {
  action: "create" | "update" | "delete" | "toggle" | "discover" | "sync_fk"
    /** 声明一条关联为「维度退化」——必须由用户显式操作，不存在任何隐式来源 */
    | "declare_lookup"
    /** 撤销维度退化声明（关联关系本身保留） */
    | "revoke_lookup";
  id?: string;
  leftTableId?: string;
  /** 按下标配对的列数组，支持复合键 */
  leftColumns?: string[];
  rightTableId?: string;
  rightColumns?: string[];
  /** 关联附加条件（写进 ON） */
  conditions?: RelationCondition[];
  joinType?: "left" | "inner";
  cardinality?: "many_to_one" | "one_to_one" | "one_to_many" | "many_to_many";
  /** declare_lookup：自动带出的展示列（必须是右表上真实存在且启用的列） */
  displayColumns?: string[];
  enabled?: boolean;
  description?: string;
  datasourceId?: string;
  /** discover：要发现的表；declare_lookup：当前正在操作的是哪张表（用于方向校验） */
  tableId?: string;
};

const CARDINALITY = new Set(["many_to_one", "one_to_one", "one_to_many", "many_to_many"]);

/** 组装一条关系在对端显示的描述 */
function shape(r: typeof semanticRelations.$inferSelect) {
  return {
    id: r.id,
    leftDatasourceId: r.leftDatasourceId,
    leftTableId: r.leftTableId,
    leftColumns: parseCols(r.leftColumn),
    rightDatasourceId: r.rightDatasourceId,
    rightTableId: r.rightTableId,
    rightColumns: parseCols(r.rightColumn),
    joinType: r.joinType,
    cardinality: r.cardinality,
    enabled: r.enabled === 1,
    source: r.source,
    constraintName: r.constraintName,
    conditions: parseConditions(r.conditions),
    /** 维度退化：role=lookup 表示已被显式声明（引擎据此自动展开） */
    role: r.role === "lookup" ? "lookup" : "join",
    displayColumns: parseJson<string[]>(r.displayColumns, []),
    description: r.description.startsWith("dismissed:") ? "" : r.description,
    createdBy: r.createdBy,
    updatedAt: r.updatedAt,
  };
}

/** 审计与日志里用的可读描述：表.列(+表.列) → 表.列 */
function edgeLabel(r: typeof semanticRelations.$inferSelect): string {
  return `${formatCols(parseCols(r.leftColumn))} → ${formatCols(parseCols(r.rightColumn))}`;
}

export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const sp = new URL(req.url).searchParams;
    const tableId = sp.get("tableId");
    const datasourceId = sp.get("datasourceId");

    if (!tableId && !datasourceId) return fail(400, "缺少 tableId 或 datasourceId");

    /**
     * 按库查时用「任一端命中」：边是对称的，跨库关系挂在两个库上，
     * 只按 `leftDatasourceId` 过滤会让从右库看进来的人看不到它。
     */
    const where = tableId
      ? or(eq(semanticRelations.leftTableId, tableId), eq(semanticRelations.rightTableId, tableId))
      : or(
          eq(semanticRelations.leftDatasourceId, datasourceId!),
          eq(semanticRelations.rightDatasourceId, datasourceId!),
        );
    const rows = await db.select().from(semanticRelations).where(where);

    // 补齐相关表的展示信息
    const ids = Array.from(new Set(rows.flatMap((r) => [r.leftTableId, r.rightTableId])));
    const objs = ids.length
      ? await db
          .select()
          .from(objects)
          .where(inArray(objects.id, ids))
      : [];

    /**
     * 每张表都要带上**它自己所属的数据源**。
     *
     * 关联关系自 `a2f6714` 起可以跨库（两端各记一个 datasourceId），
     * 于是「对端表」不在当前页面这个库里 —— 端上的链接必须用对端的库 id 才能跳过去。
     * 这里若不返回，前端只能拿到 `undefined`，拼出 `/metadata/undefined?table=...` 直接 404。
     */
    const dsIds = Array.from(new Set(objs.map((o) => o.datasourceId)));
    const dsRows = dsIds.length
      ? await db.select({ id: datasources.id, name: datasources.name }).from(datasources).where(inArray(datasources.id, dsIds))
      : [];
    const dsName = new Map(dsRows.map((d) => [d.id, d.name]));

    return Response.json({
      relations: rows.map(shape),
      tables: objs.map((o) => ({
        id: o.id,
        datasourceId: o.datasourceId,
        datasourceName: dsName.get(o.datasourceId) ?? "",
        name: o.name,
        displayName: o.displayName,
        schema: o.schemaName,
        comment: o.comment || o.description,
        missing: o.missing === 1,
      })),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await json<RelBody>(req);

    /* --------------------------------------------------------------- 创建 */
    if (body.action === "create") {
      const user = await requirePermission("catalog:write");
      const { leftTableId, rightTableId } = body;
      const leftCols = (body.leftColumns ?? []).map((c) => String(c));
      const rightCols = (body.rightColumns ?? []).map((c) => String(c));
      const pairError = validatePairs(leftCols, rightCols);
      if (!leftTableId || !rightTableId || pairError) {
        return fail(400, pairError ?? "请完整选择两端表与字段");
      }
      if (leftTableId === rightTableId) return fail(400, "两端不能是同一张表");

      const pair = await db
        .select()
        .from(objects)
        .where(inArray(objects.id, [leftTableId, rightTableId]));
      const left = pair.find((o) => o.id === leftTableId);
      const right = pair.find((o) => o.id === rightTableId);
      if (!left || !right) return fail(404, "表不存在");
      /**
       * 跨库关联现在是**允许**的，但语义与同库不同：
       *
       *   同库：物理 JOIN 成立，`checkJoins` 在执行前就能校验。
       *   跨库：物理 JOIN 不成立（PG 连不到 MySQL），只能「分别查询 + 工作区合并」。
       *         这条关系声明的是「关联键是治理事实」，避免模型自己猜——
       *         `order_no` 连 `order_id` 这类错误会得到看起来合理、实际错的结果。
       *         校验发生在工作区合并那一步（见 govern/join-check.ts 的 resolve）。
       */
      const crossDatasource = left.datasourceId !== right.datasourceId;
      /**
       * 跨库关系的**基数必须由人明确选**（不能沿用默认 many_to_one 蒙混过去）。
       *
       * 同库关系的基数错了，执行期 JOIN 仍会真实发生，行数被放大往往能被使用者察觉；
       * 跨库关系错了不会有任何物理约束兜着——两张结果表在工作区合并，
       * 1:N 当成 1:1 就是静默翻倍。所以这里要求显式传 cardinality。
       */
      if (crossDatasource && !body.cardinality) {
        return fail(
          400,
          "跨库关联必须显式指定基数（many_to_one / one_to_one / one_to_many / many_to_many）：" +
            "跨库合并没有物理约束兜底，基数错了结果会静默翻倍",
        );
      }

      // 每一列都必须真实存在于对应表
      const colRows = await loadColumnsOfObjects([leftTableId, rightTableId]);
      const leftNames = new Set(colRows.filter((c) => c.objectId === leftTableId).map((c) => c.name));
      const rightNames = new Set(colRows.filter((c) => c.objectId === rightTableId).map((c) => c.name));
      const missingLeft = leftCols.filter((c) => !leftNames.has(c));
      const missingRight = rightCols.filter((c) => !rightNames.has(c));
      if (missingLeft.length) return fail(400, `${left.name} 中没有字段：${missingLeft.join("、")}`);
      if (missingRight.length) return fail(400, `${right.name} 中没有字段：${missingRight.join("、")}`);

      // 去重（含反向）：按「表 + 列数组」逐位比较，复合键也才有唯一解
      const siblings = await db
        .select()
        .from(semanticRelations)
        .where(
          or(
            and(eq(semanticRelations.leftTableId, leftTableId), eq(semanticRelations.rightTableId, rightTableId)),
            and(eq(semanticRelations.leftTableId, rightTableId), eq(semanticRelations.rightTableId, leftTableId)),
          ),
        );
      const dup = siblings.find((r) =>
        sameEdge(
          { leftTableId, leftCols, rightTableId, rightCols },
          {
            leftTableId: r.leftTableId,
            leftCols: parseCols(r.leftColumn),
            rightTableId: r.rightTableId,
            rightCols: parseCols(r.rightColumn),
          },
        ),
      );
      // 附加条件：列必须真实存在，操作符/值形态必须合法
      const conditions = Array.isArray(body.conditions) ? body.conditions : [];
      const condError = validateConditions(conditions, { LEFT: leftNames, RIGHT: rightNames });
      if (condError) return fail(400, condError);

      const leftLabel = `${left.name}.${formatCols(leftCols)}`;
      const rightLabel = `${right.name}.${formatCols(rightCols)}`;
      if (dup) {
        // 已存在但被停用的，视为重新启用
        if (dup.enabled === 0) {
          await db
            .update(semanticRelations)
            .set({ enabled: 1, updatedAt: nowSeconds(), description: body.description ?? dup.description })
            .where(eq(semanticRelations.id, dup.id));
          return Response.json({ id: dup.id, reactivated: true });
        }
        return fail(409, `${rightLabel} 与 ${leftLabel} 之间已经配置过关联关系`);
      }

      const id = newId("rel");
      await db.insert(semanticRelations).values({
        id,
        leftDatasourceId: left.datasourceId,
        leftTableId,
        leftColumn: serializeCols(leftCols),
        rightDatasourceId: right.datasourceId,
        rightTableId,
        rightColumn: serializeCols(rightCols),
        joinType: body.joinType === "inner" ? "inner" : "left",
        cardinality: body.cardinality && CARDINALITY.has(body.cardinality) ? body.cardinality : "many_to_one",
        // 关联关系本身永远是纯连接；维度退化是**独立**的声明（见 declare_lookup / revoke_lookup）
        role: "join",
        enabled: 1,
        source: "manual",
        constraintName: "",
        conditions: serializeConditions(conditions),
        description: body.description ?? "",
        createdBy: user.name,
        createdAt: nowSeconds(),
        updatedAt: nowSeconds(),
      });
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "relation.create",
        targetType: "table",
        targetId: leftTableId,
        detail: `${leftLabel} → ${rightLabel}`,
      });
      return Response.json({ id }, { status: 201 });
    }

    /* ----------------------------------------------------- 维度退化：声明 */
    /**
     * 把一条已有的关联关系**显式声明**为维度退化。
     *
     * 为什么是独立操作而不是 create 的一个选项：
     *   退化会让引擎在用户没声明的情况下**自动改变执行的 SQL**（多 JOIN 一张表、
     *   多带出列）。这是一种强承诺，必须由治理人员有意识地做出，
     *   不能混在「建关联」里被顺手勾上。
     */
    if (body.action === "declare_lookup") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(semanticRelations).where(eq(semanticRelations.id, body.id)).limit(1);
      if (!cur) return fail(404, "关联关系不存在");
      if (cur.enabled === 0) return fail(400, "请先启用这条关联关系，再声明维度退化");

      /**
       * 只允许从「多」端表发起声明。
       *
       * 退化永远是「多端表.连接列 → 一端表」，displayColumns 取自**右表**（多端表）。
       * 若从一端的表详情页发起，前端会把「一」端当成多端、取另一侧的列去存，
       * 引擎随后按右表(一端)的列集合校验必然失败，整条问数直接报 column_not_found。
       * 前端已隐藏入口，这里再兜一道，防止直接调 API 写坏配置。
       */
      if (body.tableId && cur.leftTableId !== body.tableId) {
        return fail(
          400,
          "只能在「多」端表上声明维度退化。请到关联左侧那张表的详情页操作。",
        );
      }

      // 方向必须「多→一」，否则 JOIN 会放大行数、影响聚合结果
      if (cur.cardinality !== "many_to_one" && cur.cardinality !== "one_to_one") {
        return fail(
          400,
          `只有「多→一 / 一对一」方向的关联才能声明为维度退化（当前是 ${cur.cardinality}）。` +
            `请先调整方向，否则查询行数会被放大。`,
        );
      }

      const displayColumns = Array.from(new Set(body.displayColumns ?? [])).map((c) => String(c).trim()).filter(Boolean);
      if (displayColumns.length === 0) return fail(400, "请至少选择一个要自动带出的展示列");

      // 展示列必须真实存在**且已启用**（引擎会把它们直接拼进宽表）
      const rightCols = await loadColumnsOfObjects([cur.rightTableId]);
      const enabled = new Set(rightCols.filter((c) => c.enabled === 1).map((c) => c.name));
      const missing = displayColumns.filter((c) => !enabled.has(c));
      if (missing.length) return fail(400, `右表没有这些可用列：${missing.join("、")}`);

      await db
        .update(semanticRelations)
        .set({ role: "lookup", displayColumns: JSON.stringify(displayColumns), updatedAt: nowSeconds() })
        .where(eq(semanticRelations.id, cur.id));
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "relation.declare_lookup",
        targetType: "relation",
        targetId: cur.id,
        detail: `${edgeLabel(cur)} 带出 ${displayColumns.join("、")}`,
      });
      return Response.json({ ok: true, id: cur.id, displayColumns });
    }

    /* ----------------------------------------------------- 维度退化：撤销 */
    if (body.action === "revoke_lookup") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(semanticRelations).where(eq(semanticRelations.id, body.id)).limit(1);
      if (!cur) return fail(404, "关联关系不存在");
      // 只撤声明，关联关系本身保留
      await db
        .update(semanticRelations)
        .set({ role: "join", displayColumns: "[]", updatedAt: nowSeconds() })
        .where(eq(semanticRelations.id, cur.id));
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "relation.revoke_lookup",
        targetType: "relation",
        targetId: cur.id,
        detail: edgeLabel(cur),
      });
      return Response.json({ ok: true, id: cur.id });
    }

    /* --------------------------------------------------------------- 更新 */
    if (body.action === "update") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(semanticRelations).where(eq(semanticRelations.id, body.id)).limit(1);
      if (!cur) return fail(404, "关联关系不存在");
      if (cur.source === "foreign_key") return fail(400, "源库外键同步来的关系不可编辑，可以先停用再人工新建一条");
      const patch: Partial<typeof semanticRelations.$inferInsert> = { updatedAt: nowSeconds() };
      if (body.joinType) patch.joinType = body.joinType === "inner" ? "inner" : "left";
      if (body.cardinality && CARDINALITY.has(body.cardinality)) patch.cardinality = body.cardinality;
      if (body.description !== undefined) patch.description = body.description;
      if (body.conditions !== undefined) {
        // 条件里引用的列必须真实存在于两端
        const colRows = await loadColumnsOfObjects([cur.leftTableId, cur.rightTableId]);
        const condError = validateConditions(body.conditions, {
          LEFT: new Set(colRows.filter((c) => c.objectId === cur.leftTableId).map((c) => c.name)),
          RIGHT: new Set(colRows.filter((c) => c.objectId === cur.rightTableId).map((c) => c.name)),
        });
        if (condError) return fail(400, condError);
        patch.conditions = serializeConditions(body.conditions);
      }
      await db.update(semanticRelations).set(patch).where(eq(semanticRelations.id, body.id));
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "relation.update",
        targetType: "relation",
        targetId: body.id,
        detail: edgeLabel(cur),
      });
      return Response.json({ ok: true });
    }

    /* --------------------------------------------------------------- 启停 */
    if (body.action === "toggle") {
      const user = await requirePermission("catalog:write");
      if (!body.id || typeof body.enabled !== "boolean") return fail(400, "参数不完整");
      const [cur] = await db.select().from(semanticRelations).where(eq(semanticRelations.id, body.id)).limit(1);
      if (!cur) return fail(404, "关联关系不存在");
      await db
        .update(semanticRelations)
        .set({ enabled: body.enabled ? 1 : 0, updatedAt: nowSeconds() })
        .where(eq(semanticRelations.id, body.id));
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: body.enabled ? "relation.enable" : "relation.disable",
        targetType: "relation",
        targetId: body.id,
        detail: edgeLabel(cur),
      });
      return Response.json({ ok: true, enabled: body.enabled });
    }

    /* --------------------------------------------------------------- 删除 */
    if (body.action === "delete") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(semanticRelations).where(eq(semanticRelations.id, body.id)).limit(1);
      if (!cur) return fail(404, "关联关系不存在");
      await dismissForeignKey(cur.leftDatasourceId, body.id);
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "relation.delete",
        targetType: "relation",
        targetId: body.id,
        detail: edgeLabel(cur),
      });
      return Response.json({ ok: true });
    }

    /* --------------------------------------------------- 按命名推荐候选关联 */
    if (body.action === "discover") {
      const user = await requirePermission("catalog:write");
      if (!body.tableId) return fail(400, "缺少 tableId");
      const [obj] = await db.select().from(objects).where(eq(objects.id, body.tableId)).limit(1);
      if (!obj) return fail(404, "表不存在");

      const [mine, peers, existing] = await Promise.all([
        loadColumnsOfObjects([obj.id]),
        db.select().from(objects).where(and(eq(objects.datasourceId, obj.datasourceId), eq(objects.missing, 0))),
        db.select().from(semanticRelations).where(
          or(eq(semanticRelations.leftTableId, obj.id), eq(semanticRelations.rightTableId, obj.id)),
        ),
      ]);
      const peerIds = peers.filter((p) => p.id !== obj.id).map((p) => p.id);
      const peerCols = await loadColumnsOfObjects(peerIds);
      /** 纳入问数的表（objects.enabled，默认 1）：只有它们能作为关联关系端点 */
      const recallOn = new Set(peers.filter((p) => p.enabled === 1).map((p) => p.id));
      const taken = new Set(
        existing.flatMap((r) => [
          ...parseCols(r.leftColumn).map((c) => `${r.leftTableId}.${c}`),
          ...parseCols(r.rightColumn).map((c) => `${r.rightTableId}.${c}`),
        ]),
      );
      const peerById = new Map(peers.map((p) => [p.id, p]));

      const suggestions: {
        leftTableId: string;
        leftColumns: string[];
        rightTableId: string;
        rightColumns: string[];
        rightTableName: string;
        rightDisplayName: string;
        reason: string;
        rightInRecall: boolean;
      }[] = [];

      /**
       * 命名规则：本表 `xxx_id` → 对端 `<xxx>` 表的主键 / `id` 字段
       * 例：fact_orders.customer_id → dim_customer.id
       */
      for (const c of mine) {
        if (taken.has(`${obj.id}.${c.name}`)) continue;
        const m = /^(?:.*_)?([a-z0-9]+?)_id$/i.exec(c.name);
        if (!m) continue;
        const entity = m[1].toLowerCase();
        // 指标 / 度量的数值列不参与
        if (c.semanticType === "measure") continue;
        for (const p of peers) {
          if (p.id === obj.id) continue;
          const pName = p.name.toLowerCase();
          const singular = pName.replace(/^(dim|fact|ods|dwd|dws|ads)_/, "").replace(/s$/, "");
          if (!(pName === entity || pName === `${entity}s` || singular === entity || pName.endsWith(`_${entity}`) || pName.endsWith(`_${entity}s`))) continue;
          const target = peerCols.find(
            (pc) => pc.objectId === p.id && (pc.isPk === 1 || pc.name.toLowerCase() === `${entity}_id` || pc.name.toLowerCase() === "id"),
          );
          if (!target) continue;
          if (taken.has(`${p.id}.${target.name}`)) continue;
          // 同一目标列只推荐一次
          if (suggestions.some((s) => s.rightTableId === p.id && s.rightColumns.includes(target.name))) continue;
          suggestions.push({
            leftTableId: obj.id,
            leftColumns: [c.name],
            rightTableId: p.id,
            rightColumns: [target.name],
            rightTableName: p.name,
            rightDisplayName: p.displayName || p.name,
            reason: `${obj.name}.${c.name} ↔ ${p.name}.${target.name}（按命名推断）`,
            rightInRecall: recallOn.has(p.id),
          });
        }
      }

      // 本轮没有推荐结果时，顺带提示对端表尚未纳入问数的情况
      const peerNotOnboarded = Array.from(new Set(suggestions.filter((s) => !s.rightInRecall).map((s) => peerById.get(s.rightTableId)?.name ?? ""))).filter(Boolean);

      return Response.json({ suggestions, peerNotOnboarded });
    }

    /* ------------------------------------------------ 手动触发一次外键同步 */
    if (body.action === "sync_fk") {
      const user = await requirePermission("scan:run");
      if (!body.datasourceId) return fail(400, "缺少 datasourceId");
      const src = await getDriver(body.datasourceId);
      const tables = await src.driver.introspect({});
      const ids = new Map(
        (await db.select().from(objects).where(eq(objects.datasourceId, body.datasourceId))).map((o) => [
          `${o.schemaName}.${o.name}`,
          o.id,
        ]),
      );
      const r = await syncForeignKeys(body.datasourceId, tables, ids, { actor: user.name });
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "relation.sync_fk",
        targetType: "datasource",
        targetId: body.datasourceId,
        detail: `同步外键：新增 ${r.created}，停用 ${r.disabled}`,
      });
      return Response.json(r);
    }

    return fail(400, "未知操作");
  });
}
