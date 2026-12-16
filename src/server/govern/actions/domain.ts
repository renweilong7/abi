/**
 * 业务域 action：create / update / assign_tables / set_datasource_default / delete
 *
 * expand 只读；apply 只写（行由 proposals.ts 在事务外预读）；revert 按快照恢复。
 */
import { eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { parseJson } from "@/lib/utils";
import { GovernError } from "@/server/govern/audit-meta";
import {
  assignTablesToDomain,
  createDomain,
  deleteDomain,
  getDomain,
  setDatasourceDefaultDomain,
  updateDomain,
} from "@/server/govern/domains";
import type { PatchValue, ProposalItem, RawProposalOp } from "@/server/govern/proposal-types";
import type { ApplyItemsFn, ApplyTargetFn, ExpandFn, RevertFn, ReadSnapshotFn } from "./context";
import { assertDomain, beforeOf, cleanEntities, diff, loadDatasourceNames, objectIdOfItem, restoreValue } from "./shared";

/* ------------------------------------------------------------------ expand */

const domainColumn = (field: string): string => ({ name: "name", description: "description", coreEntities: "core_entities", enabled: "enabled" })[field] ?? field;
const domainFieldOfColumn = (column: string): string =>
  Object.entries({ name: "name", description: "description", coreEntities: "core_entities", enabled: "enabled" }).find(([, v]) => v === column)?.[0] ?? column;

/**
 * 域文本的软性检查：不阻止提交，只在预览里提醒。
 * 域说明的价值全在边界上（「做什么 /【不含】什么」）。
 */
function domainTextWarnings(after: Record<string, PatchValue>): string[] {
  const w: string[] = [];
  const desc = String(after.description ?? "");
  if (!desc.trim()) w.push("域说明为空：模型只能看到一个域名，建议写清做什么与【不含】什么");
  else if (!desc.includes("不含")) w.push("域说明里没有【不含】边界：相邻域的数据容易被误算进来");
  if ((after.coreEntities as string[]).length === 0) w.push("没有核心实体：「这个域在谈什么」缺少抓手");
  return w;
}

export const expandDomainOp: ExpandFn = async (opIndex, op) => {
  switch (op.op) {
    case "domain.create": {
      const after: Record<string, PatchValue> = {
        key: (op.key ?? "").trim(),
        name: op.name,
        description: op.description ?? "",
        coreEntities: op.coreEntities ?? [],
        enabled: op.enabled !== false,
      };
      const before = { key: "", name: "", description: "", coreEntities: [], enabled: true };
      return {
        op: {
          opIndex,
          op: op.op,
          label: `新建业务域「${op.name}」`,
          target: {
            targetId: "",
            before,
            after,
            diffs: diff(beforeOf(before, after), after),
          },
          items: [],
          skippedAlreadyMatched: 0,
        },
        warnings: domainTextWarnings(after),
      };
    }

    case "domain.update": {
      const cur = await getDomain(op.domainId);
      if (!cur) throw new GovernError(404, `业务域不存在：${op.domainId}`);
      const before: Record<string, PatchValue> = {
        name: cur.name,
        description: cur.description,
        coreEntities: parseJson<string[]>(cur.coreEntities, []),
        enabled: cur.enabled === 1,
      };
      const after: Record<string, PatchValue> = { ...before };
      if (op.name !== undefined) after.name = op.name.trim();
      if (op.description !== undefined) after.description = op.description.trim();
      if (op.coreEntities !== undefined) after.coreEntities = cleanEntities(op.coreEntities);
      if (op.enabled !== undefined) after.enabled = op.enabled;
      const diffs = diff(before, after);
      return {
        op: {
          opIndex,
          op: op.op,
          label: diffs.length > 0 ? `完善业务域「${cur.name}」` : `业务域「${cur.name}」（无变化）`,
          target: { targetId: cur.id, before, after, diffs },
          items: [],
          skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        },
      };
    }

    case "domain.set_datasource_default": {
      const [ds] = await db.select().from(datasources).where(eq(datasources.id, op.datasourceId)).limit(1);
      if (!ds) throw new GovernError(404, `数据源不存在：${op.datasourceId}`);
      const next = (op.domainId ?? "").trim();
      if (next) await assertDomain(next);
      const before: Record<string, PatchValue> = { defaultDomainId: ds.defaultDomainId };
      const after: Record<string, PatchValue> = { defaultDomainId: next };
      const diffs = diff(before, after);
      const dom = next ? await getDomain(next) : null;
      return {
        op: {
          opIndex,
          op: op.op,
          label: `${ds.name} 的默认业务域 → ${dom?.name ?? "无默认域"}`,
          target: { targetId: ds.id, before, after, diffs },
          items: [],
          skippedAlreadyMatched: diffs.length === 0 ? 1 : 0,
        },
      };
    }

    case "domain.assign_tables": {
      const next = (op.domainId ?? "").trim();
      if (next) await assertDomain(next);
      const dom = next ? await getDomain(next) : null;
      const ids = [...new Set(op.objectIds)];
      const rows = await db
        .select({ id: objects.id, domainId: objects.domainId, schemaName: objects.schemaName, name: objects.name, datasourceId: objects.datasourceId })
        .from(objects)
        .where(inArray(objects.id, ids));
      const missing = ids.filter((id) => !rows.some((r) => r.id === id));
      if (missing.length > 0) throw new GovernError(404, `表不存在：${missing.slice(0, 5).join("、")}`);
      const dsNames = await loadDatasourceNames(rows.map((r) => r.datasourceId));

      const items: ProposalItem[] = [];
      let matched = 0;
      for (const r of rows) {
        if (r.domainId === next) {
          matched++;
          continue;
        }
        items.push({
          itemId: `${opIndex}:${r.id}`,
          tableName: r.name,
          schemaName: r.schemaName,
          datasourceName: dsNames.get(r.datasourceId),
          diffs: [{ field: "domainId", before: r.domainId, after: next }],
        });
      }
      return {
        op: {
          opIndex,
          op: op.op,
          label: `${items.length} 张表归入业务域「${dom?.name ?? "未归类"}」`,
          items,
          skippedAlreadyMatched: matched,
        },
      };
    }

    case "domain.delete": {
      const cur = await getDomain(op.domainId);
      if (!cur) throw new GovernError(404, `业务域不存在：${op.domainId}`);
      if (op.confirm.trim() !== cur.name.trim()) {
        throw new GovernError(400, `确认串不匹配：要删除的是「${cur.name}」，confirm 必须与名称完全一致`);
      }
      const explicit = await db
        .select({ id: objects.id, schemaName: objects.schemaName, name: objects.name })
        .from(objects)
        .where(eq(objects.domainId, cur.id));
      const defaults = await db
        .select({ id: datasources.id, name: datasources.name })
        .from(datasources)
        .where(eq(datasources.defaultDomainId, cur.id));
      const before: Record<string, PatchValue> = {
        key: cur.key,
        name: cur.name,
        description: cur.description,
        coreEntities: parseJson<string[]>(cur.coreEntities, []),
        enabled: cur.enabled === 1,
      };
      const deleteDoc = {
        domain: {
          key: cur.key,
          name: cur.name,
          description: cur.description,
          coreEntities: parseJson<string[]>(cur.coreEntities, []),
          enabled: cur.enabled === 1,
          sortOrder: cur.sortOrder,
        },
        explicitTableIds: explicit.map((t) => t.id),
        defaultDatasourceIds: defaults.map((d) => d.id),
      };
      return {
        op: {
          opIndex,
          op: op.op,
          label: `删除业务域「${cur.name}」`,
          target: {
            targetId: cur.id,
            entityType: "domain",
            label: cur.name,
            before,
            after: { ...before, name: null },
            diffs: [{ field: "__delete", before: cur.name, after: null }],
          },
          items: [],
          skippedAlreadyMatched: 0,
          detail: {
            note:
              `删除后 ${explicit.length} 张显式归属的表将转为「未归类」` +
              (defaults.length ? `；${defaults.length} 个数据源的默认域将被清空` : ""),
            items: explicit.slice(0, 20).map((t) => `${t.schemaName}.${t.name}`),
            deleteDoc,
          },
        },
      };
    }
  }
  throw new GovernError(400, `不支持的域操作：${(op as RawProposalOp).op}`);
};

/* ------------------------------------------------------------------ apply */

export const applyDomainTarget: ApplyTargetFn = async (op, override, ctx, snapshots, tx, user, proposalId) => {
  const after = { ...(op.target?.after ?? {}), ...(override ?? {}) } as Record<string, PatchValue>;
  const auditMeta = { source: "ai_proposal" as const, proposalId };

  if (op.op === "domain.create") {
    const created = await createDomain(
      {
        key: after.key ? String(after.key) : undefined,
        name: String(after.name ?? ""),
        description: String(after.description ?? ""),
        coreEntities: (after.coreEntities as string[]) ?? [],
        enabled: after.enabled !== false,
      },
      user,
      auditMeta,
      tx,
    );
    snapshots.push({ entityType: "domain", entityId: created.id, column: "__created", before: null, after: created.key });
    return 1;
  }

  if (op.op === "domain.update") {
    const cur = ctx.domains.get(op.target!.targetId);
    if (!cur) throw new GovernError(404, "业务域已不存在（可能在生成提案后被删除）");
    const patch: { name?: string; description?: string; coreEntities?: string[]; enabled?: boolean } = {};
    if (after.name !== undefined && after.name !== op.target!.before.name) patch.name = String(after.name);
    if (after.description !== undefined && after.description !== op.target!.before.description) patch.description = String(after.description);
    if (after.coreEntities !== undefined) patch.coreEntities = cleanEntities(after.coreEntities as string[]);
    if (after.enabled !== undefined && after.enabled !== op.target!.before.enabled) patch.enabled = Boolean(after.enabled);
    if (Object.keys(patch).length === 0) return 0;

    for (const key of ["name", "description", "coreEntities", "enabled"] as const) {
      if (patch[key] === undefined) continue;
      snapshots.push({
        entityType: "domain",
        entityId: cur.id,
        column: domainColumn(key),
        before: op.target!.before[key] ?? null,
        after: patch[key] as PatchValue,
      });
    }
    await updateDomain(cur.id, patch, user, auditMeta, { handle: tx, current: cur });
    return 1;
  }

  if (op.op === "domain.set_datasource_default") {
    const ds = ctx.datasources.get(op.target!.targetId);
    if (!ds) throw new GovernError(404, "数据源已不存在");
    const next = String(after.defaultDomainId ?? "");
    if (ds.defaultDomainId === next) return 0;
    snapshots.push({
      entityType: "datasource",
      entityId: ds.id,
      column: "default_domain_id",
      before: ds.defaultDomainId,
      after: next,
    });
    await setDatasourceDefaultDomain(ds.id, next, user, auditMeta, tx);
    return 1;
  }

  if (op.op === "domain.delete") {
    const cur = ctx.domains.get(op.target!.targetId);
    if (!cur) throw new GovernError(404, "业务域已不存在（可能在生成提案后被删除）");
    const doc = op.detail?.deleteDoc as { domain: { name: string } } | undefined;
    if (!doc) throw new GovernError(500, "提案缺少业务域删除快照");
    if (cur.name.trim() !== doc.domain.name.trim()) {
      throw new GovernError(409, `业务域名称在提案生成后已被修改（当前「${cur.name}」），请重新生成删除提案`);
    }
    await deleteDomain(cur.id, user, auditMeta, tx);
    snapshots.push({
      entityType: "domain",
      entityId: cur.id,
      column: "__deleted",
      before: JSON.stringify(doc),
      after: null,
    });
    return 1;
  }

  return 0;
};

export const applyDomainItems: ApplyItemsFn = async (op, items, _override, _ctx, snapshots, tx, user, proposalId) => {
  if (op.op !== "domain.assign_tables") return;
  const auditMeta = { source: "ai_proposal" as const, proposalId };
  const domainId = String(items[0]?.diffs.find((d) => d.field === "domainId")?.after ?? "");
  for (const it of items) {
    const id = objectIdOfItem(it.itemId);
    const before = it.diffs.find((d) => d.field === "domainId")?.before ?? "";
    snapshots.push({ entityType: "object", entityId: id, column: "domain_id", before: String(before), after: domainId });
  }
  await assignTablesToDomain(
    domainId,
    items.map((it) => objectIdOfItem(it.itemId)),
    user,
    auditMeta,
    tx,
  );
};

/* ------------------------------------------------------------------ revert / snapshot */

export const revertDomain: RevertFn = async (s, ctx, tx, user, auditMeta) => {
  if (s.entityType !== "domain") return undefined;

  if (s.column === "__deleted") {
    const doc = JSON.parse(String(s.before ?? "{}")) as {
      domain: { key: string; name: string; description: string; coreEntities: string[]; enabled: boolean; sortOrder: number };
      explicitTableIds: string[];
      defaultDatasourceIds: string[];
    };
    const created = await createDomain(
      {
        key: doc.domain.key,
        name: doc.domain.name,
        description: doc.domain.description,
        coreEntities: doc.domain.coreEntities,
        enabled: doc.domain.enabled,
      },
      user,
      auditMeta,
      tx,
    );
    if (doc.explicitTableIds.length > 0) {
      await assignTablesToDomain(created.id, doc.explicitTableIds, user, auditMeta, tx);
    }
    for (const dsId of doc.defaultDatasourceIds) {
      await setDatasourceDefaultDomain(dsId, created.id, user, auditMeta, tx);
    }
    return 1;
  }

  if (s.column === "__created") {
    await deleteDomain(s.entityId, user, auditMeta, tx);
    return 1;
  }

  const key = domainFieldOfColumn(s.column);
  await updateDomain(s.entityId, { [key]: restoreValue(key, s.before) } as never, user, auditMeta, {
    handle: tx,
    current: ctx.domains.get(s.entityId),
  });
  return 1;
};

/** `domain.set_datasource_default` 的快照是 datasource.default_domain_id */
export const revertDatasource: RevertFn = async (s, _ctx, tx, user, auditMeta) => {
  if (s.entityType !== "datasource") return undefined;
  await setDatasourceDefaultDomain(s.entityId, String(s.before ?? ""), user, auditMeta, tx);
  return 1;
};

export const readDatasourceSnapshot: ReadSnapshotFn = async (s) => {
  if (s.entityType !== "datasource") return undefined;
  const [row] = await db.select().from(datasources).where(eq(datasources.id, s.entityId)).limit(1);
  return row ? row.defaultDomainId : null;
};

export const readDomainSnapshot: ReadSnapshotFn = async (s) => {
  if (s.entityType !== "domain") return undefined;
  const row = await getDomain(s.entityId);
  if (!row) return null;
  const key = domainFieldOfColumn(s.column);
  const raw = (row as unknown as Record<string, unknown>)[key];
  if (key === "enabled") return raw === 1;
  if (key === "coreEntities") return parseJson<string[]>(String(raw ?? ""), []);
  return raw as PatchValue;
};

export const domainExpanders: Record<string, ExpandFn> = {
  "domain.create": expandDomainOp,
  "domain.update": expandDomainOp,
  "domain.set_datasource_default": expandDomainOp,
  "domain.assign_tables": expandDomainOp,
  "domain.delete": expandDomainOp,
};
export const domainTargetAppliers: Record<string, ApplyTargetFn> = {
  "domain.create": applyDomainTarget,
  "domain.update": applyDomainTarget,
  "domain.set_datasource_default": applyDomainTarget,
  "domain.delete": applyDomainTarget,
};
export const domainItemAppliers: Record<string, ApplyItemsFn> = {
  "domain.assign_tables": applyDomainItems,
};
export const domainReverts: RevertFn[] = [revertDomain, revertDatasource];
export const domainReaders: ReadSnapshotFn[] = [readDomainSnapshot, readDatasourceSnapshot];
