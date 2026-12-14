/** 业务口径 action：create / update / set_status / delete */
import { eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { datasources, fields, nativeFields, objects } from "@/server/db/schema";
import { GovernError } from "@/server/govern/audit-meta";
import {
  applyDefinitionCreate,
  applyDefinitionDocument,
  applyDefinitionPatch,
  applyDefinitionUpdate,
  deleteDefinitionDocument,
  documentFromDraft,
  loadDefinitionDocument,
  restoreDefinitionDocument,
  validateDraft,
  type DefinitionDocument,
  type DefinitionDraft,
} from "@/server/govern/business-definitions";
import type { PatchValue, RawProposalOp } from "@/server/govern/proposal-types";
import type { ApplyTargetFn, ExpandFn, RevertFn, ReadSnapshotFn } from "./context";
import { diff, sameValue } from "./shared";

/* ------------------------------------------------------------------ 工具 */

function definitionDraftFromOp(op: Extract<RawProposalOp, { op: "definition.create" | "definition.update" }>): DefinitionDraft {
  return {
    key: op.key,
    name: op.name,
    definition: op.definition,
    aliases: op.aliases,
    keywords: op.keywords,
    tags: op.tags,
    enabled: op.enabled,
    status: op.status,
    version: op.version,
    effectiveFrom: op.effectiveFrom,
    owner: op.owner,
    inputs: op.inputs,
  };
}

/** 输入绑定里 fieldId → 「数据源.表.字段」，给审批人看 */
async function inputLabels(fieldIds: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(fieldIds.filter(Boolean))];
  const out = new Map<string, string>();
  if (uniq.length === 0) return out;
  const rows = await db
    .select({ id: fields.id, fieldName: nativeFields.name, tableName: objects.name, datasourceName: datasources.name })
    .from(fields)
    .leftJoin(nativeFields, eq(nativeFields.fieldId, fields.id))
    .leftJoin(objects, eq(objects.id, fields.objectId))
    .leftJoin(datasources, eq(datasources.id, objects.datasourceId))
    .where(inArray(fields.id, uniq));
  for (const r of rows) {
    out.set(r.id, [r.datasourceName, r.tableName, r.fieldName].filter(Boolean).join("."));
  }
  return out;
}

/** 卡片 / diff 用的文档视图：输入绑定压成 `alias → 库.表.字段` */
function bindingList(doc: DefinitionDocument, labels: Map<string, string>) {
  return doc.inputs.map((i) => ({
    alias: i.alias,
    path: labels.get(i.fieldId) ?? i.fieldId,
    resolved: labels.has(i.fieldId),
  }));
}

function definitionDocView(doc: DefinitionDocument, labels: Map<string, string>): Record<string, PatchValue> {
  return {
    key: doc.key,
    name: doc.name,
    definition: doc.definition,
    aliases: doc.aliases,
    keywords: doc.keywords,
    tags: doc.tags,
    enabled: doc.enabled,
    status: doc.status,
    version: doc.version,
    effectiveFrom: doc.effectiveFrom,
    owner: doc.owner,
    inputs: doc.inputs.map((i) => `${i.alias} → ${labels.get(i.fieldId) ?? i.fieldId}`),
  };
}

/* ------------------------------------------------------------------ expand */

export const expandDefinitionOp: ExpandFn = async (opIndex, op) => {
  if (op.op === "definition.create") {
    const v = await validateDraft(definitionDraftFromOp(op));
    const afterDoc = documentFromDraft(v);
    const labels = await inputLabels(v.inputs.map((i) => i.fieldId));
    const after = definitionDocView(afterDoc, labels);
    const before: Record<string, PatchValue> = {
      key: "",
      name: "",
      definition: "",
      aliases: [],
      keywords: [],
      tags: [],
      enabled: true,
      status: "draft",
      version: "",
      effectiveFrom: 0,
      owner: "",
      inputs: [],
    };
    return {
      op: {
        opIndex,
        op: op.op,
        label: `新建业务口径「${v.name}」`,
        target: { targetId: "", entityType: "definition", label: v.name, before, after, diffs: diff(before, after) },
        items: [],
        skippedAlreadyMatched: 0,
        detail: {
          draft: v,
          definitionText: v.definition,
          beforeDefinitionText: "",
          inputBindings: bindingList(afterDoc, labels),
        },
      },
    };
  }

  if (op.op === "definition.update") {
    const beforeDoc = await loadDefinitionDocument(op.definitionId);
    if (!beforeDoc) throw new GovernError(404, `业务口径不存在：${op.definitionId}`);
    const v = await validateDraft(definitionDraftFromOp(op), op.definitionId);
    const afterDoc = documentFromDraft(v);
    const labels = await inputLabels([...beforeDoc.inputs, ...v.inputs].map((i) => i.fieldId));
    const before = definitionDocView(beforeDoc, labels);
    const after = definitionDocView(afterDoc, labels);
    const diffs = diff(before, after);
    return {
      op: {
        opIndex,
        op: op.op,
        label: diffs.length > 0 ? `修改业务口径「${beforeDoc.name}」` : `业务口径「${beforeDoc.name}」（无变化）`,
        target: { targetId: op.definitionId, entityType: "definition", label: beforeDoc.name, before, after, diffs },
        items: [],
        skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        detail: {
          draft: v,
          beforeDocument: JSON.stringify(beforeDoc),
          afterDocument: JSON.stringify(afterDoc),
          definitionText: v.definition,
          beforeDefinitionText: beforeDoc.definition,
          inputBindings: bindingList(afterDoc, labels),
        },
      },
    };
  }

  if (op.op === "definition.set_status") {
    const doc = await loadDefinitionDocument(op.definitionId);
    if (!doc) throw new GovernError(404, `业务口径不存在：${op.definitionId}`);
    const before: Record<string, PatchValue> = {
      enabled: doc.enabled,
      status: doc.status,
      reviewNeeded: doc.reviewNeeded,
    };
    const after: Record<string, PatchValue> = { ...before };
    if (op.enabled !== undefined) after.enabled = op.enabled;
    if (op.status !== undefined) after.status = op.status;
    if (op.reviewNeeded !== undefined) after.reviewNeeded = op.reviewNeeded;
    const diffs = diff(before, after);
    return {
      op: {
        opIndex,
        op: op.op,
        label: diffs.length > 0 ? `业务口径「${doc.name}」状态变更` : `业务口径「${doc.name}」（无变化）`,
        target: { targetId: op.definitionId, entityType: "definition", label: doc.name, before, after, diffs },
        items: [],
        skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
      },
    };
  }

  if (op.op === "definition.delete") {
    const doc = await loadDefinitionDocument(op.definitionId);
    if (!doc) throw new GovernError(404, `业务口径不存在：${op.definitionId}`);
    if (op.confirm.trim() !== doc.name.trim()) {
      throw new GovernError(400, `确认串不匹配：要删除的是「${doc.name}」，confirm 必须与名称完全一致`);
    }
    const labels = await inputLabels(doc.inputs.map((i) => i.fieldId));
    const before = definitionDocView(doc, labels);
    return {
      op: {
        opIndex,
        op: op.op,
        label: `删除业务口径「${doc.name}」`,
        target: {
          targetId: op.definitionId,
          entityType: "definition",
          label: doc.name,
          before,
          after: { ...before, name: null },
          diffs: [{ field: "__delete", before: doc.name, after: null }],
        },
        items: [],
        skippedAlreadyMatched: 0,
        detail: {
          note: `删除后 ${doc.inputs.length} 条输入绑定会一并删除`,
          items: doc.inputs.map((i) => `${i.alias} → ${labels.get(i.fieldId) ?? i.fieldId}`).slice(0, 20),
          deleteDoc: doc,
          definitionText: doc.definition,
          beforeDefinitionText: "",
          inputBindings: bindingList(doc, labels),
        },
      },
    };
  }

  throw new GovernError(400, `不支持的业务口径操作：${(op as { op: string }).op}`);
};

/* ------------------------------------------------------------------ apply */

export const applyDefinitionTarget: ApplyTargetFn = async (op, override, ctx, snapshots, tx, user, proposalId) => {
  const after = { ...(op.target?.after ?? {}), ...(override ?? {}) } as Record<string, PatchValue>;
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "definition.create") {
    const draft = op.detail?.draft as DefinitionDraft | undefined;
    if (!draft) throw new GovernError(500, "提案缺少业务口径草稿");
    const createdId = await applyDefinitionCreate(draft, { actor: user, meta: auditMeta, handle: tx });
    snapshots.push({ entityType: "definition", entityId: createdId, column: "__created", before: null, after: draft.key });
    return 1;
  }

  if (op.op === "definition.update") {
    const draft = op.detail?.draft as DefinitionDraft | undefined;
    const beforeDocument = op.detail?.beforeDocument;
    const afterDocument = op.detail?.afterDocument;
    if (!draft || typeof beforeDocument !== "string" || typeof afterDocument !== "string") {
      throw new GovernError(500, "提案缺少业务口径文档快照");
    }
    await applyDefinitionUpdate(op.target!.targetId, draft, { actor: user, meta: auditMeta, handle: tx });
    snapshots.push({
      entityType: "definition",
      entityId: op.target!.targetId,
      column: "__document",
      before: beforeDocument,
      after: afterDocument,
    });
    return 1;
  }

  if (op.op === "definition.set_status") {
    const id = op.target!.targetId;
    const patch: { enabled?: boolean; status?: "draft" | "certified" | "deprecated"; reviewNeeded?: boolean } = {};
    for (const key of ["enabled", "status", "reviewNeeded"] as const) {
      const b = op.target!.before[key];
      const a = after[key];
      if (a === undefined) continue;
      if (sameValue(b, a)) continue;
      (patch as Record<string, unknown>)[key] = a;
      snapshots.push({ entityType: "definition", entityId: id, column: key, before: b ?? null, after: a });
    }
    if (Object.keys(patch).length === 0) return 0;
    await applyDefinitionPatch(id, patch, { actor: user, meta: auditMeta, handle: tx });
    return 1;
  }

  if (op.op === "definition.delete") {
    const doc = op.detail?.deleteDoc as DefinitionDocument | undefined;
    if (!doc) throw new GovernError(500, "提案缺少业务口径删除快照");
    const cur = ctx.definitions.get(op.target!.targetId);
    if (!cur) throw new GovernError(404, "业务口径已不存在（可能在生成提案后被删除）");
    if (cur.name.trim() !== doc.name.trim()) {
      throw new GovernError(409, `业务口径名称在提案生成后已被修改（当前「${cur.name}」），请重新生成删除提案`);
    }
    await deleteDefinitionDocument(op.target!.targetId, { actor: user, meta: auditMeta, handle: tx });
    snapshots.push({
      entityType: "definition",
      entityId: op.target!.targetId,
      column: "__deleted",
      before: JSON.stringify(doc),
      after: null,
    });
    return 1;
  }

  return 0;
};

/* ------------------------------------------------------------------ revert / snapshot */

export const revertDefinition: RevertFn = async (s, _ctx, tx, user, auditMeta) => {
  if (s.entityType !== "definition") return undefined;

  if (s.column === "__deleted") {
    const doc = JSON.parse(String(s.before ?? "{}")) as DefinitionDocument;
    await restoreDefinitionDocument(doc, { actor: user, meta: auditMeta, handle: tx });
    return 1;
  }
  if (s.column === "__created") {
    await deleteDefinitionDocument(s.entityId, { actor: user, meta: auditMeta, handle: tx });
    return 1;
  }
  if (s.column === "__document") {
    const doc = JSON.parse(String(s.before ?? "{}")) as DefinitionDocument;
    await applyDefinitionDocument(s.entityId, doc, { actor: user, meta: auditMeta, handle: tx });
    return 1;
  }
  await applyDefinitionPatch(s.entityId, { [s.column]: s.before } as never, { actor: user, meta: auditMeta, handle: tx });
  return 1;
};

export const readDefinitionSnapshot: ReadSnapshotFn = async (s) => {
  if (s.entityType !== "definition") return undefined;
  const doc = await loadDefinitionDocument(s.entityId);
  if (!doc) return null;
  if (s.column === "__document") return JSON.stringify(doc);
  const raw = (doc as unknown as Record<string, unknown>)[s.column];
  if (s.column === "enabled" || s.column === "reviewNeeded") return raw === true;
  return raw as PatchValue;
};

export const definitionExpanders: Record<string, ExpandFn> = {
  "definition.create": expandDefinitionOp,
  "definition.update": expandDefinitionOp,
  "definition.set_status": expandDefinitionOp,
  "definition.delete": expandDefinitionOp,
};
export const definitionTargetAppliers: Record<string, ApplyTargetFn> = {
  "definition.create": applyDefinitionTarget,
  "definition.update": applyDefinitionTarget,
  "definition.set_status": applyDefinitionTarget,
  "definition.delete": applyDefinitionTarget,
};
export const definitionReverts: RevertFn[] = [revertDefinition];
export const definitionReaders: ReadSnapshotFn[] = [readDefinitionSnapshot];
