/** 标签 action：create / update / delete */
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { fieldTags } from "@/server/db/schema";
import { parseJson } from "@/lib/utils";
import { GovernError } from "@/server/govern/audit-meta";
import { loadFieldsByIds, loadTablesByIds } from "@/server/govern/catalog-write";
import {
  createTag,
  deleteTagRow,
  deleteTagWithFields,
  loadTagUsage,
  MAX_TAG_DELETE_FIELDS,
  restoreTagDoc,
  updateTag,
} from "@/server/govern/tags";
import type { PatchValue } from "@/server/govern/proposal-types";
import type { ApplyTargetFn, ExpandFn, RevertFn, ReadSnapshotFn } from "./context";
import { RevertConflictError } from "./context";
import { diff, loadDatasourceNames, sameValue } from "./shared";

export const expandTagOp: ExpandFn = async (opIndex, op) => {
  if (op.op === "tag.create") {
    const key = (op.key ?? "").trim() || `tag:${op.name.trim()}`;
    const [dup] = await db.select().from(fieldTags).where(eq(fieldTags.key, key)).limit(1);
    if (dup) throw new GovernError(400, `标签 key 已存在：${key}`);
    const after: Record<string, PatchValue> = {
      key,
      name: op.name.trim(),
      description: (op.description ?? "").trim(),
      enabled: true,
    };
    const before = { key: "", name: "", description: "", enabled: true };
    return {
      op: {
        opIndex,
        op: op.op,
        label: `新建标签「${after.name}」`,
        target: {
          targetId: "",
          entityType: "tag",
          label: String(after.name),
          before,
          after,
          diffs: diff(before, after),
        },
        items: [],
        skippedAlreadyMatched: 0,
      },
    };
  }

  if (op.op === "tag.update") {
    const [cur] = await db.select().from(fieldTags).where(eq(fieldTags.id, op.tagId)).limit(1);
    if (!cur) throw new GovernError(404, `标签不存在：${op.tagId}`);
    const before: Record<string, PatchValue> = {
      name: cur.name,
      description: cur.description,
      enabled: cur.enabled === 1,
    };
    const after: Record<string, PatchValue> = { ...before };
    if (op.name !== undefined) after.name = op.name.trim();
    if (op.description !== undefined) after.description = op.description.trim();
    if (op.enabled !== undefined) after.enabled = op.enabled;
    const diffs = diff(before, after);
    return {
      op: {
        opIndex,
        op: op.op,
        label: diffs.length > 0 ? `修改标签「${cur.name}」` : `标签「${cur.name}」（无变化）`,
        target: { targetId: cur.id, entityType: "tag", label: cur.name, before, after, diffs },
        items: [],
        skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
      },
    };
  }

  if (op.op === "tag.delete") {
    const [cur] = await db.select().from(fieldTags).where(eq(fieldTags.id, op.tagId)).limit(1);
    if (!cur) throw new GovernError(404, `标签不存在：${op.tagId}`);
    if (op.confirm.trim() !== cur.name.trim()) {
      throw new GovernError(400, `确认串不匹配：要删除的是「${cur.name}」，confirm 必须与名称完全一致`);
    }
    const usage = await loadTagUsage(cur.key);
    const fieldRows = await loadFieldsByIds(usage.map((u) => u.fieldId));
    const tableRows = await loadTablesByIds([...new Set([...fieldRows.values()].map((f) => f.objectId ?? "").filter(Boolean))]);
    const dsNames = await loadDatasourceNames([...tableRows.values()].map((t) => t.datasourceId));
    const fieldsDoc: { fieldId: string; tagsBefore: string[]; tagsAfter: string[] }[] = [];
    const items: string[] = [];
    for (const u of usage) {
      const f = fieldRows.get(u.fieldId);
      if (!f) continue;
      const tagsBefore = parseJson<string[]>(f.tags, []);
      const tagsAfter = tagsBefore.filter((k) => k !== cur.key);
      fieldsDoc.push({ fieldId: f.id, tagsBefore, tagsAfter });
      const table = f.objectId ? tableRows.get(f.objectId) : undefined;
      items.push([dsNames.get(table?.datasourceId ?? ""), table ? `${table.schemaName}.${table.name}` : "", f.key].filter(Boolean).join("."));
    }
    if (fieldsDoc.length > MAX_TAG_DELETE_FIELDS) {
      throw new GovernError(
        400,
        `标签「${cur.name}」被 ${fieldsDoc.length} 个字段使用，超过 AI 删除上限 ${MAX_TAG_DELETE_FIELDS}；请到「标签管理」页人工处理`,
      );
    }
    const before: Record<string, PatchValue> = {
      key: cur.key,
      name: cur.name,
      description: cur.description,
      enabled: cur.enabled === 1,
    };
    const deleteDoc = {
      tag: { key: cur.key, name: cur.name, description: cur.description, enabled: cur.enabled === 1, sortOrder: cur.sortOrder },
      fields: fieldsDoc,
    };
    return {
      op: {
        opIndex,
        op: op.op,
        label: `删除标签「${cur.name}」`,
        target: {
          targetId: cur.id,
          entityType: "tag",
          label: cur.name,
          before,
          after: { ...before, name: null },
          diffs: [{ field: "__delete", before: cur.name, after: null }],
        },
        items: [],
        skippedAlreadyMatched: 0,
        detail: {
          note: `删除后将从 ${fieldsDoc.length} 个字段上移除该标签`,
          items: items.slice(0, 20),
          deleteDoc,
        },
      },
    };
  }

  throw new GovernError(400, `不支持的标签操作：${(op as { op: string }).op}`);
};

export const applyTagTarget: ApplyTargetFn = async (op, override, ctx, snapshots, tx, user, proposalId) => {
  const after = { ...(op.target?.after ?? {}), ...(override ?? {}) } as Record<string, PatchValue>;
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "tag.create") {
    const created = await createTag(
      {
        key: after.key === undefined ? undefined : String(after.key),
        name: String(after.name ?? ""),
        description: String(after.description ?? ""),
      },
      user,
      auditMeta,
      { handle: tx, skipDuplicateCheck: true, sortOrder: ctx.tagCount },
    );
    snapshots.push({ entityType: "tag", entityId: created.id, column: "__created", before: null, after: created.key });
    return 1;
  }

  if (op.op === "tag.update") {
    const cur = ctx.tags.get(op.target!.targetId);
    if (!cur) throw new GovernError(404, "标签已不存在（可能在生成提案后被删除）");
    const patch: { name?: string; description?: string; enabled?: boolean } = {};
    if (after.name !== undefined && after.name !== op.target!.before.name) patch.name = String(after.name);
    if (after.description !== undefined && after.description !== op.target!.before.description) patch.description = String(after.description);
    if (after.enabled !== undefined && after.enabled !== op.target!.before.enabled) patch.enabled = Boolean(after.enabled);
    if (Object.keys(patch).length === 0) return 0;

    for (const key of ["name", "description", "enabled"] as const) {
      if (patch[key] === undefined) continue;
      snapshots.push({
        entityType: "tag",
        entityId: cur.id,
        column: key,
        before: op.target!.before[key] ?? null,
        after: patch[key] as PatchValue,
      });
    }
    await updateTag(cur.id, patch, user, auditMeta, { handle: tx, current: cur });
    return 1;
  }

  if (op.op === "tag.delete") {
    const cur = ctx.tags.get(op.target!.targetId);
    if (!cur) throw new GovernError(404, "标签已不存在（可能在生成提案后被删除）");
    const doc = op.detail?.deleteDoc as {
      tag: { key: string; name: string };
      fields: { fieldId: string; tagsBefore: string[]; tagsAfter: string[] }[];
    } | undefined;
    if (!doc) throw new GovernError(500, "提案缺少标签删除快照");
    if (cur.name.trim() !== doc.tag.name.trim()) {
      throw new GovernError(409, `标签名称在提案生成后已被修改（当前「${cur.name}」），请重新生成删除提案`);
    }
    await deleteTagWithFields(cur.id, cur.key, doc.fields, user, auditMeta, tx);
    snapshots.push({
      entityType: "tag",
      entityId: cur.id,
      column: "__deleted",
      before: JSON.stringify(doc),
      after: null,
    });
    return 1;
  }

  return 0;
};

export const revertTag: RevertFn = async (s, ctx, tx, user, auditMeta) => {
  if (s.entityType !== "tag") return undefined;

  if (s.column === "__deleted") {
    const doc = JSON.parse(String(s.before ?? "{}")) as {
      tag: { key: string; name: string; description: string; enabled: boolean; sortOrder: number };
      fields: { fieldId: string; tagsBefore: string[]; tagsAfter: string[] }[];
    };
    const current = ctx.tagDeleteCurrent.get(s.entityId) ?? new Map<string, string[]>();
    const changed = doc.fields.filter((f) => {
      const now = current.get(f.fieldId);
      return now === undefined || !sameValue(now, f.tagsAfter);
    });
    if (changed.length > 0) {
      throw new RevertConflictError(
        changed.slice(0, 5).map((f) => ({ item: `field:${f.fieldId}.tags`, expected: f.tagsAfter, current: current.get(f.fieldId) ?? null })),
      );
    }
    await restoreTagDoc(doc, user, auditMeta, tx);
    return 1;
  }

  if (s.column === "__created") {
    const used = ctx.tagUsage.get(s.entityId) ?? 0;
    if (used > 0) {
      throw new RevertConflictError([{ item: `tag:${s.entityId}`, expected: null, current: `${used} 个字段仍在使用` }]);
    }
    await deleteTagRow(s.entityId, user, auditMeta, tx, ctx.tags.get(s.entityId));
    return 1;
  }

  const cur = ctx.tags.get(s.entityId);
  if (!cur) throw new GovernError(404, "标签已不存在，无法撤销");
  await updateTag(s.entityId, { [s.column]: s.before } as never, user, auditMeta, { handle: tx, current: cur });
  return 1;
};

export const readTagSnapshot: ReadSnapshotFn = async (s) => {
  if (s.entityType !== "tag") return undefined;
  const [row] = await db.select().from(fieldTags).where(eq(fieldTags.id, s.entityId)).limit(1);
  if (!row) return null;
  const raw = (row as unknown as Record<string, unknown>)[s.column];
  if (s.column === "enabled") return raw === 1;
  return raw as PatchValue;
};

export const tagExpanders: Record<string, ExpandFn> = {
  "tag.create": expandTagOp,
  "tag.update": expandTagOp,
  "tag.delete": expandTagOp,
};
export const tagTargetAppliers: Record<string, ApplyTargetFn> = {
  "tag.create": applyTagTarget,
  "tag.update": applyTagTarget,
  "tag.delete": applyTagTarget,
};
export const tagReverts: RevertFn[] = [revertTag];
export const tagReaders: ReadSnapshotFn[] = [readTagSnapshot];
