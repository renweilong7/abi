import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { fields, fieldTags } from "@/server/db/schema";
import { loadAllColumns } from "@/server/fields/read";
import { fieldIdOfColumn } from "@/server/fields/sync";
import { and, eq } from "drizzle-orm";
import { requireUser, requirePermission, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { newId, nowSeconds, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import { aliasConflicts, cleanWords, keywordSpread, loadFieldTags, loadTableFieldAssets, MAX_ALIASES, MAX_KEYWORDS, validateTags } from "@/server/govern/field-assets";

/**
 * 字段召回资产（别名 / 关键词 / 标签）与标签词表管理
 *
 *   GET  /api/field-assets?objectId=obj_xxx        字段资产 + 派生业务域 + 词表
 *   POST /api/field-assets   { action: "update_column", ... }      更新单个字段的 别名/关键词/标签
 *   POST /api/field-assets   { action: "batch_tags", ... }         列 → 列：给多个字段批量赋同一组标签
 *   POST /api/field-assets   { action: "create_tag", ... }         新增标签
 *   POST /api/field-assets   { action: "update_tag", ... }         修改标签
 *   POST /api/field-assets   { action: "delete_tag", id }          删除标签（同时从所有列移除）
 *
 * 硬约束：表级业务域只由列标签**单向推导**（列 → 表），任何写操作都不反向改列。
 * 表级不存业务域（历史字段 objects.domain 已删除），见 db/migrate.ts 的 dropObjectsDomain。
 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const objectId = new URL(req.url).searchParams.get("objectId");
    const tags = await loadFieldTags(true);
    if (!objectId) return Response.json({ tags });

    const cols = await loadTableFieldAssets(objectId);
    const tagMap = new Map(tags.filter((t) => t.enabled).map((t) => [t.key, t]));
    const { tableDomains } = await import("@/server/govern/field-assets");
    return Response.json({
      tags,
      columns: cols,
      domains: tableDomains(cols, tagMap),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const body = await json<{
      action: "update_column" | "batch_tags" | "create_tag" | "update_tag" | "delete_tag";
      objectId?: string;
      columnId?: string;
      columnIds?: string[];
      aliases?: string[];
      keywords?: string[];
      tags?: string[];
      id?: string;
      key?: string;
      name?: string;
      domain?: string;
      description?: string;
      enabled?: boolean;
    }>(req);

    /* -------------------------------------------------- 字段资产：单字段 */
    if (body.action === "update_column") {
      const user = await requirePermission("catalog:write");
      if (!body.objectId || !body.columnId) return fail(400, "缺少 objectId / columnId");
      const siblings = await loadTableFieldAssets(body.objectId);
      if (!siblings.some((c) => c.id === body.columnId)) return fail(404, "字段不属于该表");

      const patch: Record<string, string> = {};
      const warnings: string[] = [];

      if (body.aliases !== undefined) {
        const aliases = cleanWords(body.aliases, MAX_ALIASES);
        // 别名保义且同表唯一：与其它字段的字段名/别名撞车即为歧义，直接拒绝
        const conflicts = aliasConflicts(siblings, aliases, body.columnId);
        if (conflicts.length) {
          return fail(400, `别名有歧义，已挂在其它字段上：${conflicts.join("、")}。若只是相关而非等价，请改填关键词。`);
        }
        if (aliases.length >= MAX_ALIASES) warnings.push(`别名已达上限 ${MAX_ALIASES} 个`);
        patch.aliases = toJson(aliases);
      }

      if (body.keywords !== undefined) {
        const keywords = cleanWords(body.keywords, MAX_KEYWORDS);
        // 关键词不保义，可以重叠；但若与别名重复，说明应该填在别名里
        const aliasSet = new Set((patch.aliases ? JSON.parse(patch.aliases) : siblings.find((s) => s.id === body.columnId)?.aliases ?? []).map((x: string) => x.toLowerCase()));
        const dup = keywords.filter((k) => aliasSet.has(k.toLowerCase()));
        if (dup.length) warnings.push(`关键词「${dup.join("、")}」与别名重复，建议只保留在别名里`);
        for (const k of keywords) {
          if (keywordSpread(siblings, k) >= 0.5) warnings.push(`关键词「${k}」在本表过半字段上出现，区分度过低，对召回帮助有限`);
        }
        if (keywords.length >= MAX_KEYWORDS) warnings.push(`关键词已达上限 ${MAX_KEYWORDS} 个`);
        patch.keywords = toJson(keywords);
      }

      if (body.tags !== undefined) {
        const list = await loadFieldTags();
        const { keys, rejected } = validateTags(body.tags, new Map(list.map((t) => [t.key, t])));
        if (rejected.length) return fail(400, `标签不在词表中或已停用：${rejected.join("、")}`);
        patch.tags = toJson(keys);
      }

      if (Object.keys(patch).length === 0) return fail(400, "没有需要更新的属性");
      // 治理属性写 `fields`（唯一权威源）；入参仍是列 id（前端与权限规则都以它为准）
      await db.update(fields).set(patch).where(eq(fields.id, fieldIdOfColumn(body.columnId)));
      const [col] = await db.select().from(fields).where(eq(fields.id, fieldIdOfColumn(body.columnId))).limit(1);
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "column.assets.update",
        targetType: "column",
        targetId: body.columnId,
        detail: `${body.objectId}/${col?.key ?? ""} ${Object.keys(patch).join(",")}`,
      });
      return Response.json({ ok: true, warnings });
    }

    /* -------------------------------------------------- 字段资产：列 → 列 批量 */
    if (body.action === "batch_tags") {
      const user = await requirePermission("catalog:write");
      if (!body.objectId || !Array.isArray(body.columnIds) || body.columnIds.length === 0) return fail(400, "缺少 objectId / columnIds");
      if (!body.tags) return fail(400, "缺少 tags");
      // 这是「列 → 列」的人工批量赋值，与表级派生无关，不违反单向约束
      const siblings = await loadTableFieldAssets(body.objectId);
      const mine = new Set(siblings.map((c) => c.id));
      const ids = body.columnIds.filter((id) => mine.has(id));
      if (ids.length === 0) return fail(404, "所选字段不属于该表");

      const list = await loadFieldTags();
      const { keys, rejected } = validateTags(body.tags, new Map(list.map((t) => [t.key, t])));
      if (rejected.length) return fail(400, `标签不在词表中或已停用：${rejected.join("、")}`);

      const mode = (body as { mode?: "append" | "replace" }).mode ?? "append";
      for (const id of ids) {
        const cur = siblings.find((s) => s.id === id)!;
        const next = mode === "replace" ? keys : Array.from(new Set([...cur.tags, ...keys]));
        await db.update(fields).set({ tags: toJson(next) }).where(eq(fields.id, fieldIdOfColumn(id)));
      }
      await logAudit({
        userId: user.id,
        actorName: user.name,
        action: "column.tags.batch",
        targetType: "table",
        targetId: body.objectId,
        detail: `${ids.length} 个字段 · ${mode} · ${keys.join(",")}`,
      });
      return Response.json({ ok: true, updated: ids.length });
    }

    /* -------------------------------------------------- 标签词表 */
    if (body.action === "create_tag") {
      const user = await requirePermission("catalog:write");
      const name = (body.name ?? "").trim();
      if (!name) return fail(400, "缺少标签名");
      const domain = (body.domain ?? "").trim() || name;
      const key = (body.key ?? "").trim() || `tag:${name}`;
      const [dup] = await db.select().from(fieldTags).where(eq(fieldTags.key, key)).limit(1);
      if (dup) return fail(400, `标签 key 已存在：${key}`);
      const id = newId("ftag");
      const maxSort = await db.select().from(fieldTags);
      await db.insert(fieldTags).values({
        id,
        key,
        name,
        domain,
        description: (body.description ?? "").trim(),
        enabled: 1,
        sortOrder: maxSort.length,
        createdAt: nowSeconds(),
      });
      await logAudit({ userId: user.id, actorName: user.name, action: "tag.create", targetType: "tag", targetId: id, detail: `${key} ${name}/${domain}` });
      return Response.json({ id }, { status: 201 });
    }

    if (body.action === "update_tag") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(fieldTags).where(eq(fieldTags.id, body.id)).limit(1);
      if (!cur) return fail(404, "标签不存在");
      // key 是列引用锚点，禁止修改；改名只动 name / domain / description / enabled
      await db
        .update(fieldTags)
        .set({
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.domain !== undefined ? { domain: body.domain.trim() } : {}),
          ...(body.description !== undefined ? { description: body.description.trim() } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
        })
        .where(eq(fieldTags.id, body.id));
      await logAudit({ userId: user.id, actorName: user.name, action: "tag.update", targetType: "tag", targetId: body.id, detail: cur.key });
      return Response.json({ ok: true });
    }

    if (body.action === "delete_tag") {
      const user = await requirePermission("catalog:write");
      if (!body.id) return fail(400, "缺少 id");
      const [cur] = await db.select().from(fieldTags).where(eq(fieldTags.id, body.id)).limit(1);
      if (!cur) return fail(404, "标签不存在");
      // 删除词表项后，必须把该 key 从所有字段的 tags 里摘掉，避免悬挂引用
      const affected = await loadAllColumns();
      let touched = 0;
      for (const c of affected) {
        const arr = JSON.parse(c.tags || "[]") as string[];
        if (!arr.includes(cur.key)) continue;
        await db
          .update(fields)
          .set({ tags: toJson(arr.filter((k) => k !== cur.key)) })
          .where(eq(fields.id, fieldIdOfColumn(c.id)));
        touched++;
      }
      await db.delete(fieldTags).where(eq(fieldTags.id, body.id));
      await logAudit({ userId: user.id, actorName: user.name, action: "tag.delete", targetType: "tag", targetId: body.id, detail: `${cur.key}（清理 ${touched} 个字段）` });
      return Response.json({ ok: true, cleaned: touched });
    }

    return fail(400, "未知操作");
  });
}

/** 词表批量排序（可选，拖拽排序时用） */
export async function PATCH(req: NextRequest) {
  return handle(async () => {
    await requirePermission("catalog:write");
    const body = await json<{ order: { id: string; sortOrder: number }[] }>(req);
    if (!Array.isArray(body.order)) return fail(400, "缺少 order");
    for (const o of body.order) await db.update(fieldTags).set({ sortOrder: o.sortOrder }).where(eq(fieldTags.id, o.id));
    return Response.json({ ok: true });
  });
}
