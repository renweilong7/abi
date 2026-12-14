/**
 * 字段标签词表的写服务
 *
 * 从 `/api/field-assets` 抽出来：AI 提案的 apply/revert 必须与表单走同一套校验、
 * 归一与审计，并且要能注入事务句柄（见 `audit-meta.ts` 的契约）。
 *
 * 边界：标签只能人工维护；这里只做「词表本身」的增改删，
 * 字段打标走 `catalog-write.ts` 的 `updateColumns`（或提案的 column.set_tags）。
 */
import { eq, like } from "drizzle-orm";
import { db } from "@/server/db";
import { fields as fieldsTable, fieldTags } from "@/server/db/schema";
import { logAudit } from "@/server/audit";
import { newId, nowSeconds, parseJson } from "@/lib/utils";
import type { SessionUser } from "@/server/auth";
import { auditDetail, GovernError, type AuditMeta, type DbHandle } from "./audit-meta";

/** AI 单次删除标签允许影响的最大字段数（超过请人工在标签页处理） */
export const MAX_TAG_DELETE_FIELDS = 200;

export type TagInput = {
  key?: string;
  name: string;
  description?: string;
};

export type TagRow = typeof fieldTags.$inferSelect;

function tagName(input: string): string {
  const name = input.trim();
  if (!name) throw new GovernError(400, "缺少标签名");
  return name.slice(0, 40);
}

/** 新建标签：key 缺省为 `tag:名称`；重名 key 直接拒绝 */
export async function createTag(
  input: TagInput,
  actor: SessionUser,
  meta?: AuditMeta,
  opts: { handle?: DbHandle; skipDuplicateCheck?: boolean; sortOrder?: number } = {},
): Promise<TagRow> {
  const handle = opts.handle ?? db;
  const name = tagName(input.name);
  const key = (input.key ?? "").trim() || `tag:${name}`;

  if (!opts.skipDuplicateCheck) {
    const [dup] = await handle.select().from(fieldTags).where(eq(fieldTags.key, key)).limit(1);
    if (dup) throw new GovernError(400, `标签 key 已存在：${key}`);
  }

  const sortOrder = opts.sortOrder ?? (await handle.select({ id: fieldTags.id }).from(fieldTags)).length;
  const row: TagRow = {
    id: newId("ftag"),
    key,
    name,
    description: (input.description ?? "").trim().slice(0, 500),
    enabled: 1,
    sortOrder,
    createdAt: nowSeconds(),
  };
  await handle.insert(fieldTags).values(row);
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "tag.create",
      targetType: "tag",
      targetId: row.id,
      detail: auditDetail(`${key} ${name}`, meta),
    },
    handle,
  );
  return row;
}

/** 修改标签：key 是列引用锚点，禁止修改 */
export async function updateTag(
  id: string,
  patch: { name?: string; description?: string; enabled?: boolean },
  actor: SessionUser,
  meta?: AuditMeta,
  opts: { handle?: DbHandle; current?: TagRow } = {},
): Promise<TagRow> {
  const handle = opts.handle ?? db;
  const cur = opts.current ?? (await handle.select().from(fieldTags).where(eq(fieldTags.id, id)).limit(1))[0];
  if (!cur) throw new GovernError(404, "标签不存在");

  const set: Partial<typeof fieldTags.$inferInsert> = {};
  if (patch.name !== undefined) set.name = tagName(patch.name);
  if (patch.description !== undefined) set.description = patch.description.trim().slice(0, 500);
  if (patch.enabled !== undefined) set.enabled = patch.enabled ? 1 : 0;
  if (Object.keys(set).length === 0) return cur;

  await handle.update(fieldTags).set(set).where(eq(fieldTags.id, id));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "tag.update",
      targetType: "tag",
      targetId: id,
      detail: auditDetail(`${cur.key} ${Object.keys(set).join("、")}`, meta),
    },
    handle,
  );
  return { ...cur, ...set } as TagRow;
}

/** 删除标签行（不处理字段引用；调用方负责确认未被字段使用） */
export async function deleteTagRow(
  id: string,
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
  current?: TagRow,
): Promise<TagRow> {
  const cur = current ?? (await handle.select().from(fieldTags).where(eq(fieldTags.id, id)).limit(1))[0];
  if (!cur) throw new GovernError(404, "标签不存在");
  await handle.delete(fieldTags).where(eq(fieldTags.id, id));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "tag.delete",
      targetType: "tag",
      targetId: id,
      detail: auditDetail(cur.key, meta),
    },
    handle,
  );
  return cur;
}

/** 一个标签当前被哪些字段使用（撤销「新建标签」前必须确认它仍未被使用） */
export async function loadTagUsage(tagKey: string, handle: DbHandle = db): Promise<{ fieldId: string; objectId: string | null }[]> {
  const rows = await handle.select().from(fieldsTable).where(like(fieldsTable.tags, `%"${tagKey}"%`));
  return rows
    .filter((r) => parseJson<string[]>(r.tags, []).includes(tagKey))
    .map((r) => ({ fieldId: r.id, objectId: r.objectId }));
}


/* ------------------------------------------------------------------ 删除 / 恢复（P0.5） */

export type TagDeleteField = { fieldId: string; tagsBefore: string[]; tagsAfter: string[] };
export type TagDeleteDoc = {
  tag: {
    key: string;
    name: string;
    description: string;
    enabled: boolean;
    sortOrder: number;
  };
  /** 删除前每个受影响字段的 tags；恢复时逐字段写回 */
  fields: TagDeleteField[];
};

/**
 * 事务内可调用的「只写」删除：
 *   - 把 tagKey 从每个受影响字段的 tags 里摘掉；
 *   - 删除词表行；
 *   - 写审计。
 *
 * `doc.fields` 由 expand 阶段预读（事务内不读）。
 */
export async function deleteTagWithFields(
  tagId: string,
  tagKey: string,
  fields: TagDeleteField[],
  actor: SessionUser,
  meta?: AuditMeta,
  handle: DbHandle = db,
): Promise<void> {
  for (const f of fields) {
    await handle.update(fieldsTable).set({ tags: JSON.stringify(f.tagsAfter) }).where(eq(fieldsTable.id, f.fieldId));
  }
  await handle.delete(fieldTags).where(eq(fieldTags.id, tagId));
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "tag.delete",
      targetType: "tag",
      targetId: tagId,
      detail: auditDetail(`${tagKey}（清理 ${fields.length} 个字段）`, meta),
    },
    handle,
  );
}

/**
 * 事务内可调用的「只写」恢复：重建词表行 + 把每个字段的 tags 写回。
 *
 * key 冲突由调用方在事务外预检（`collectRevertContext`），这里不再读库。
 */
export async function restoreTagDoc(doc: TagDeleteDoc, actor: SessionUser, meta?: AuditMeta, handle: DbHandle = db): Promise<string> {
  const id = newId("ftag");
  await handle.insert(fieldTags).values({
    id,
    key: doc.tag.key,
    name: doc.tag.name,
    description: doc.tag.description,
    enabled: doc.tag.enabled ? 1 : 0,
    sortOrder: doc.tag.sortOrder,
    createdAt: nowSeconds(),
  });
  for (const f of doc.fields) {
    await handle.update(fieldsTable).set({ tags: JSON.stringify(f.tagsBefore) }).where(eq(fieldsTable.id, f.fieldId));
  }
  await logAudit(
    {
      userId: actor.id,
      actorName: actor.name,
      action: "tag.delete",
      targetType: "tag",
      targetId: id,
      detail: auditDetail(`${doc.tag.key}（恢复 ${doc.fields.length} 个字段）`, meta),
    },
    handle,
  );
  return id;
}
