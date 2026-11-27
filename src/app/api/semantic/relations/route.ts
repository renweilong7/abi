import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { semanticRelations, objects, semanticTables, columns } from "@/server/db/schema";
import { and, eq, or, inArray } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { newId, nowSeconds } from "@/lib/utils";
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
  action: "create" | "update" | "delete" | "toggle" | "discover" | "sync_fk";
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
  /** join=纯连接；lookup=维度退化（引擎自动展开，带出 displayColumns） */
  role?: "join" | "lookup";
  /** lookup 时自动带出的展示列（右表上的列名） */
  displayColumns?: string[];
  enabled?: boolean;
  description?: string;
  datasourceId?: string;
  /** discover：要发现的表 */
  tableId?: string;
};

const CARDINALITY = new Set(["many_to_one", "one_to_one", "one_to_many", "many_to_many"]);

/** 组装一条关系在对端显示的描述 */
function shape(r: typeof semanticRelations.$inferSelect) {
  return {
    id: r.id,
    datasourceId: r.datasourceId,
    leftTableId: r.leftTableId,
    leftColumns: parseCols(r.leftColumn),
    rightTableId: r.rightTableId,
    rightColumns: parseCols(r.rightColumn),
    joinType: r.joinType,
    cardinality: r.cardinality,
    enabled: r.enabled === 1,
    source: r.source,
    constraintName: r.constraintName,
    conditions: parseConditions(r.conditions),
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

    const where = tableId
      ? or(eq(semanticRelations.leftTableId, tableId), eq(semanticRelations.rightTableId, tableId))
      : eq(semanticRelations.datasourceId, datasourceId!);
    const rows = await db.select().from(semanticRelations).where(where);

    // 补齐相关表的展示信息
    const ids = Array.from(new Set(rows.flatMap((r) => [r.leftTableId, r.rightTableId])));
    const objs = ids.length
      ? await db
          .select()
          .from(objects)
          .where(inArray(objects.id, ids))
      : [];

    return Response.json({
      relations: rows.map(shape),
      tables: objs.map((o) => ({
        id: o.id,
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
      // 关联关系只支持同一数据源内（问数上下文按数据源构建）
      if (left.datasourceId !== right.datasourceId) return fail(400, "暂不支持跨数据源关联，请在同一数据源内配置");

      // 每一列都必须真实存在于对应表
      const colRows = await db
        .select()
        .from(columns)
        .where(inArray(columns.objectId, [leftTableId, rightTableId]));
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
          and(
            eq(semanticRelations.datasourceId, left.datasourceId),
            or(
              and(eq(semanticRelations.leftTableId, leftTableId), eq(semanticRelations.rightTableId, rightTableId)),
              and(eq(semanticRelations.leftTableId, rightTableId), eq(semanticRelations.rightTableId, leftTableId)),
            ),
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

      /**
       * 维度退化的配置校验（设计文档 §6.3）：
       * 展示列若直接拼进宽表，必须是右表上真实存在的列。
       */
      const role = body.role === "lookup" ? "lookup" : "join";
      const displayColumns = role === "lookup" ? Array.from(new Set(body.displayColumns ?? [])).filter(Boolean) : [];
      if (role === "lookup") {
        if (displayColumns.length === 0) return fail(400, "维度退化需要至少指定一个展示列");
        const rightCols = await db.select({ name: columns.name }).from(columns).where(eq(columns.objectId, rightTableId));
        const have = new Set(rightCols.map((c) => c.name));
        const missing = displayColumns.filter((c) => !have.has(c));
        if (missing.length) return fail(400, `右表没有这些列：${missing.join("、")}`);
      }
      const id = newId("rel");
      await db.insert(semanticRelations).values({
        id,
        datasourceId: left.datasourceId,
        leftTableId,
        leftColumn: serializeCols(leftCols),
        rightTableId,
        rightColumn: serializeCols(rightCols),
        joinType: body.joinType === "inner" ? "inner" : "left",
        // lookup 强制「多→一」：方向反了会放大行数、影响聚合结果
        cardinality:
          role === "lookup"
            ? "many_to_one"
            : body.cardinality && CARDINALITY.has(body.cardinality)
              ? body.cardinality
              : "many_to_one",
        role,
        displayColumns: JSON.stringify(displayColumns),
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
        const colRows = await db
          .select()
          .from(columns)
          .where(inArray(columns.objectId, [cur.leftTableId, cur.rightTableId]));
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
      await dismissForeignKey(cur.datasourceId, body.id);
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

      const [mine, peers, semTables, existing] = await Promise.all([
        db.select().from(columns).where(eq(columns.objectId, obj.id)),
        db.select().from(objects).where(and(eq(objects.datasourceId, obj.datasourceId), eq(objects.missing, 0))),
        db.select().from(semanticTables).where(eq(semanticTables.datasourceId, obj.datasourceId)),
        db.select().from(semanticRelations).where(
          or(eq(semanticRelations.leftTableId, obj.id), eq(semanticRelations.rightTableId, obj.id)),
        ),
      ]);
      const peerIds = peers.filter((p) => p.id !== obj.id).map((p) => p.id);
      const peerCols = peerIds.length
        ? await db.select().from(columns).where(inArray(columns.objectId, peerIds))
        : [];
      const recallOn = new Set(semTables.filter((s) => s.enabled === 1).map((s) => s.objectId));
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
