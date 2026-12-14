/**
 * 业务口径（Business Definition）服务 —— 读写、校验、输入绑定解析与失效判定。
 *
 * 设计依据：docs/business-definitions-design.md。
 *
 * 三条硬约束（都来自 §2.2 / §2.3 / §4，改动前先回去读原文）：
 *
 *   ① **定义不执行**。`definition` 是一段文本，平台不解析、不编译、不生成 SQL，
 *      也不会在 `execute_sql` 里按名字替换。所以这里没有、也不应该有 formula 相关的东西。
 *   ② **绑定只指向原生字段**（`native_fields`），且以 `fieldId` 为权威。表名 / 字段名
 *      一律现场解析用于展示，绝不落库——那样字段一改名绑定就漂移了。
 *   ③ **失效不猜测**。字段删了、表不可见了、绑定指向了非原生字段，都判为
 *      「不可作为可执行依据」，绝不按同名字段自动改绑。
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import {
  businessDefinitionInputs,
  businessDefinitions,
  datasources,
  domains,
  fields,
  nativeFields,
  objects,
} from "@/server/db/schema";
import { newId, parseJson } from "@/lib/utils";
import { cleanWords, loadFieldTags, validateTags } from "@/server/govern/field-assets";
import { logAudit } from "@/server/audit";
import type { SessionUser } from "@/server/auth";
import { auditDetail, type AuditMeta, type DbHandle } from "./audit-meta";

export type DefinitionStatus = "draft" | "certified" | "deprecated";

/**
 * 一条输入绑定的**解析结果**：展示名都是现场从字段 / 表 / 数据源算出来的。
 *
 * `resolved: false` 表示这条绑定链断在某一环（字段不存在 / 表不存在 / 数据源不存在 /
 * 字段已经不是原生字段 / 表已被删除）。此时下游**不得**把这条口径当作可执行依据。
 */
export type ResolvedInput = {
  alias: string;
  fieldId: string;
  /** 原生字段的物理列名 */
  fieldName: string;
  /** 字段的中文名（治理属性），为空时前端回落 fieldName */
  fieldDisplayName: string;
  objectId: string;
  tableName: string;
  tableDisplayName: string;
  datasourceId: string;
  datasourceName: string;
  /** 物理列的数据类型（供模型判断粒度与聚合方式） */
  dataType: string;
  /** 这段绑定能否解析到一条完整的「字段 → 表 → 数据源」链 */
  resolved: boolean;
  /** 断链原因（resolved=false 时给出，便于治理页显示「重新选择字段」） */
  brokenReason?: string;
};

export type BusinessDefinition = {
  id: string;
  key: string;
  name: string;
  definition: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  enabled: boolean;
  status: DefinitionStatus;
  version: string;
  /** Unix 秒；0 = 未设置 */
  effectiveFrom: number;
  owner: string;
  reviewNeeded: boolean;
  createdAt: number;
  inputs: ResolvedInput[];
};

export type DefinitionDraft = {
  key: string;
  name: string;
  definition: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  enabled: boolean;
  status: DefinitionStatus;
  version: string;
  effectiveFrom: number;
  owner: string;
  /** 输入绑定：变量名 + 原生字段 id */
  inputs: { alias: string; fieldId: string }[];
};

/**
 * 一份口径的完整文档（定义行 + 输入绑定）。
 *
 * 用于提案快照 / 回滚：口径是多行结构（定义 + N 条绑定），逐列快照不划算，
 * 整份文档作为一个值存进 `ProposalSnapshot`，回滚时整体恢复。
 */
export type DefinitionDocument = {
  key: string;
  name: string;
  definition: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  enabled: boolean;
  status: DefinitionStatus;
  version: string;
  effectiveFrom: number;
  owner: string;
  reviewNeeded: boolean;
  inputs: { alias: string; fieldId: string }[];
};

/** 一条口径是否可作为「可执行依据」：启用、未废弃、无待复核、且**全部**输入绑定都能解析 */
export function isExecutable(def: BusinessDefinition): boolean {
  return def.enabled && def.status !== "deprecated" && def.inputs.length > 0 && def.inputs.every((i) => i.resolved);
}

/** 解析不了的原因汇总（治理页直接展示这句话） */
export function unavailableReason(def: BusinessDefinition): string {
  if (!def.enabled) return "口径已停用，不参与召回";
  if (def.status === "deprecated") return "口径已废弃";
  if (def.inputs.length === 0) return "未绑定任何输入字段，无法确定数据来源";
  const broken = def.inputs.filter((i) => !i.resolved);
  if (broken.length > 0) {
    return `输入 ${broken.map((b) => `${b.alias}（${b.brokenReason ?? "字段不可用"}）`).join("、")} 无法解析`;
  }
  return "";
}

/* ================================================================== 读取 */

type DefinitionRow = typeof businessDefinitions.$inferSelect;
type InputRow = typeof businessDefinitionInputs.$inferSelect;

/**
 * 把输入绑定行解析成完整的展示信息。
 *
 * 一次批量取数，避免 N+1：绑定 → 字段 → 表 → 数据源。
 * 任何一环缺失都只把这条绑定标成 `resolved: false`，**不抛异常**——
 * 失效是正常状态（字段被删 / 表被删），治理页要能把它显示出来让用户修。
 */
async function resolveInputs(rows: InputRow[]): Promise<Map<string, ResolvedInput[]>> {
  const out = new Map<string, ResolvedInput[]>();
  if (rows.length === 0) return out;

  const fieldIds = [...new Set(rows.map((r) => r.fieldId))];
  const fieldRows = await db
    .select({ f: fields, n: nativeFields })
    .from(fields)
    .leftJoin(nativeFields, eq(nativeFields.fieldId, fields.id))
    .where(inArray(fields.id, fieldIds));
  const fieldById = new Map(fieldRows.map((r) => [r.f.id, r]));

  const objectIds = [...new Set(fieldRows.map((r) => r.f.objectId).filter((x): x is string => Boolean(x)))];
  const objectRows = objectIds.length ? await db.select().from(objects).where(inArray(objects.id, objectIds)) : [];
  const objectById = new Map(objectRows.map((o) => [o.id, o]));

  const dsIds = [...new Set(objectRows.map((o) => o.datasourceId))];
  const dsRows = dsIds.length ? await db.select().from(datasources).where(inArray(datasources.id, dsIds)) : [];
  const dsById = new Map(dsRows.map((d) => [d.id, d]));

  for (const r of rows) {
    const hit = fieldById.get(r.fieldId);
    let resolved = true;
    let brokenReason: string | undefined;
    const obj = hit?.f.objectId ? objectById.get(hit.f.objectId) : undefined;
    const ds = obj ? dsById.get(obj.datasourceId) : undefined;

    if (!hit) {
      resolved = false;
      brokenReason = "绑定的字段已被删除";
    } else if (!hit.n || hit.f.kind !== "native") {
      // 旧实现的输入可能指向派生字段；本版只允许原生字段（§2.3）
      resolved = false;
      brokenReason = "绑定的不是原生字段（业务口径只能绑定数据库里真实存在的列）";
    } else if (!obj) {
      resolved = false;
      brokenReason = "字段所属的表已不存在";
    } else if (!ds) {
      resolved = false;
      brokenReason = "表所属的数据源已被删除";
    }

    const item: ResolvedInput = {
      alias: r.alias,
      fieldId: r.fieldId,
      fieldName: hit?.n?.name ?? hit?.f.key ?? "",
      fieldDisplayName: hit?.f.displayName ?? "",
      objectId: obj?.id ?? hit?.f.objectId ?? "",
      tableName: obj?.name ?? "",
      tableDisplayName: obj?.displayName ?? "",
      datasourceId: ds?.id ?? obj?.datasourceId ?? "",
      datasourceName: ds?.name ?? "",
      dataType: hit?.f.dataType ?? "",
      resolved,
      ...(brokenReason ? { brokenReason } : {}),
    };
    const list = out.get(r.definitionId) ?? [];
    list.push(item);
    out.set(r.definitionId, list);
  }
  return out;
}

function toDefinition(row: DefinitionRow, inputs: ResolvedInput[]): BusinessDefinition {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    definition: row.definition,
    aliases: parseJson<string[]>(row.aliases, []),
    keywords: parseJson<string[]>(row.keywords, []),
    tags: parseJson<string[]>(row.tags, []),
    enabled: row.enabled === 1,
    status: (row.status as DefinitionStatus) ?? "draft",
    version: row.version,
    effectiveFrom: row.effectiveFrom,
    owner: row.owner,
    reviewNeeded: row.reviewNeeded === 1,
    createdAt: row.createdAt,
    /** 保持定义里的出现顺序（position），不重排：变量顺序就是读定义的顺序 */
    inputs,
  };
}

/** 全部业务口径（含停用 / 废弃），输入绑定已解析。治理页与系统提示用 */
export async function loadAllDefinitions(): Promise<BusinessDefinition[]> {
  const rows = await db.select().from(businessDefinitions);
  if (rows.length === 0) return [];
  const inputRows = await db
    .select()
    .from(businessDefinitionInputs)
    .orderBy(businessDefinitionInputs.position);
  const byDef = await resolveInputs(inputRows);
  return rows
    .map((r) => toDefinition(r, byDef.get(r.id) ?? []))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadDefinition(id: string): Promise<BusinessDefinition | null> {
  const [row] = await db.select().from(businessDefinitions).where(eq(businessDefinitions.id, id));
  if (!row) return null;
  const inputRows = await db
    .select()
    .from(businessDefinitionInputs)
    .where(eq(businessDefinitionInputs.definitionId, id))
    .orderBy(businessDefinitionInputs.position);
  const byDef = await resolveInputs(inputRows);
  return toDefinition(row, byDef.get(id) ?? []);
}

/**
 * 召回候选集：启用 + 非废弃的口径。
 *
 * 注意**不在这里做权限过滤**：绑定解析只说明「字段是否存在」，
 * 「当前用户能不能看」是 `search_assets` 的职责（它持有访问计划）。
 * 这里给出全量，是为了让召回能用它自己的词表与打分口径（§3）。
 */
export async function loadRecallableDefinitions(): Promise<BusinessDefinition[]> {
  const all = await loadAllDefinitions();
  return all.filter((d) => d.enabled && d.status !== "deprecated");
}

/** 引用了某个字段的全部口径（字段即将被删时提示「会影响以下口径」） */
export async function definitionsUsingField(fieldId: string): Promise<BusinessDefinition[]> {
  const rows = await db
    .select({ definitionId: businessDefinitionInputs.definitionId })
    .from(businessDefinitionInputs)
    .where(eq(businessDefinitionInputs.fieldId, fieldId));
  if (rows.length === 0) return [];
  const ids = [...new Set(rows.map((r) => r.definitionId))];
  return (await loadAllDefinitions()).filter((d) => ids.includes(d.id));
}

/* ================================================================== 校验 */

export const MAX_DEFINITION_ALIASES = 10;
export const MAX_DEFINITION_LENGTH = 8000;

export class DefinitionValidationError extends Error {
  constructor(
    message: string,
    public issues: string[] = [],
  ) {
    super(message);
  }
}

/**
 * 校验并清洗一份草稿。返回可直接落库的形状。
 *
 * 校验点（对应 §6 阶段 B 的「保存前验证所有绑定字段存在且为原生字段」）：
 *   - key：非空、只含 [A-Za-z0-9_-]、库内唯一（更新时排除自己）；
 *   - name：非空；
 *   - definition：非空（「定义必需」是 §2.2 的最小核心配置）；
 *   - 输入绑定：每条都必须是**原生字段**（存在且 kind=native），别名在口径内唯一，
 *     不允许同一字段绑定两次（一个变量也没法映射两遍）；
 *   - 标签：只允许标签词表里已启用的 key（与字段标签同一套校验）。
 */
export async function validateDraft(draft: DefinitionDraft, selfId?: string): Promise<DefinitionDraft> {
  const issues: string[] = [];

  const key = draft.key.trim();
  if (!key) issues.push("key 不能为空");
  else if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) issues.push("key 只能包含字母、数字、下划线、连字符（最长 64）");

  const name = draft.name.trim();
  if (!name) issues.push("名称不能为空");

  const definition = draft.definition.trim();
  if (!definition) issues.push("业务定义不能为空：它是模型判断口径含义的唯一依据");
  else if (definition.length > MAX_DEFINITION_LENGTH) issues.push(`业务定义过长（上限 ${MAX_DEFINITION_LENGTH} 字）`);

  if (draft.status && !["draft", "certified", "deprecated"].includes(draft.status)) {
    issues.push(`状态只能是 draft / certified / deprecated`);
  }

  /* ---- 输入绑定 ---- */
  const inputs: { alias: string; fieldId: string }[] = [];
  const seenAlias = new Set<string>();
  const seenField = new Set<string>();
  const rawInputs = Array.isArray(draft.inputs) ? draft.inputs : [];

  const fieldIds = [...new Set(rawInputs.map((i) => String(i.fieldId ?? "").trim()).filter(Boolean))];
  const fieldRows = fieldIds.length
    ? await db
        .select({ id: fields.id, kind: fields.kind, objectId: fields.objectId, key: fields.key })
        .from(fields)
        .where(inArray(fields.id, fieldIds))
    : [];
  const fieldById = new Map(fieldRows.map((f) => [f.id, f]));

  for (const raw of rawInputs) {
    const alias = String(raw.alias ?? "").trim();
    const fieldId = String(raw.fieldId ?? "").trim();
    if (!alias) {
      issues.push("输入变量名不能为空");
      continue;
    }
    if (!/^[\p{L}_][\p{L}\p{N}_]{0,31}$/u.test(alias)) {
      issues.push(`输入变量名「${alias}」不合法：需以字母 / 下划线开头，只含字母、数字、下划线（最长 32）`);
    }
    const low = alias.toLowerCase();
    if (seenAlias.has(low)) issues.push(`输入变量名「${alias}」重复`);
    seenAlias.add(low);

    if (!fieldId) {
      issues.push(`输入「${alias}」还没有选择来源字段`);
      continue;
    }
    const f = fieldById.get(fieldId);
    if (!f) {
      issues.push(`输入「${alias}」绑定的字段不存在（id=${fieldId}）`);
      continue;
    }
    if (f.kind !== "native" || !f.objectId) {
      issues.push(`输入「${alias}」绑定的不是原生字段：业务口径只能绑定数据库里真实存在的列`);
      continue;
    }
    if (seenField.has(fieldId)) {
      issues.push(`字段 ${f.key} 被重复绑定（同一字段只能对应一个变量）`);
      continue;
    }
    seenField.add(fieldId);
    inputs.push({ alias, fieldId });
  }

  /* ---- 标签 ---- */
  const tags = await loadFieldTags(true);
  const tagMap = new Map(tags.map((t) => [t.key, t]));
  const { keys: tagKeys, rejected } = validateTags(draft.tags, tagMap);
  if (rejected.length) issues.push(`标签词表里没有（或已停用）：${rejected.join("、")}`);

  /* ---- key 唯一 ---- */
  if (key) {
    const dup = await db.select({ id: businessDefinitions.id }).from(businessDefinitions).where(eq(businessDefinitions.key, key));
    if (dup.some((d) => d.id !== selfId)) issues.push(`key「${key}」已被占用`);
  }

  /* ---- 名称唯一（警告级：同名口径会让人和模型都分不清，按错误处理） ---- */
  if (name) {
    const sameName = await db.select({ id: businessDefinitions.id, name: businessDefinitions.name }).from(businessDefinitions);
    if (sameName.some((d) => d.name.trim() === name && d.id !== selfId)) {
      issues.push(`已存在同名口径「${name}」，请换个名称或把差异写进别名`);
    }
  }

  if (issues.length) {
    throw new DefinitionValidationError(`业务口径校验失败：${issues[0]}`, issues);
  }

  return {
    key,
    name,
    definition,
    aliases: cleanWords(draft.aliases, MAX_DEFINITION_ALIASES, 64),
    keywords: cleanWords(draft.keywords, 20, 64),
    tags: tagKeys,
    enabled: draft.enabled !== false,
    status: draft.status ?? "draft",
    version: String(draft.version ?? "").trim().slice(0, 32),
    effectiveFrom: Number.isFinite(draft.effectiveFrom) ? Math.max(0, Math.floor(draft.effectiveFrom)) : 0,
    owner: String(draft.owner ?? "").trim().slice(0, 64),
    inputs,
  };
}

/* ================================================================== 写入 */

/**
 * 读一份完整文档（**不做输入解析**）。
 *
 * 与 `loadDefinition` 的区别：这里只读定义行 + 绑定行，不 joins 字段/表/数据源。
 * 提案的 expand / 快照只需要原始文档；解析展示仍走 `loadDefinition`。
 */
export async function loadDefinitionDocument(id: string, handle: DbHandle = db): Promise<DefinitionDocument | null> {
  const [row] = await handle.select().from(businessDefinitions).where(eq(businessDefinitions.id, id)).limit(1);
  if (!row) return null;
  const inputs = await handle
    .select()
    .from(businessDefinitionInputs)
    .where(eq(businessDefinitionInputs.definitionId, id))
    .orderBy(businessDefinitionInputs.position);
  return {
    key: row.key,
    name: row.name,
    definition: row.definition,
    aliases: parseJson<string[]>(row.aliases, []),
    keywords: parseJson<string[]>(row.keywords, []),
    tags: parseJson<string[]>(row.tags, []),
    enabled: row.enabled === 1,
    status: (row.status as DefinitionStatus) ?? "draft",
    version: row.version,
    effectiveFrom: row.effectiveFrom,
    owner: row.owner,
    reviewNeeded: row.reviewNeeded === 1,
    inputs: inputs.map((i) => ({ alias: i.alias, fieldId: i.fieldId })),
  };
}

/** 把校验后的草稿转成文档（新建 / 更新共用） */
export function documentFromDraft(v: DefinitionDraft, reviewNeeded = 0): DefinitionDocument {
  return {
    key: v.key,
    name: v.name,
    definition: v.definition,
    aliases: v.aliases,
    keywords: v.keywords,
    tags: v.tags,
    enabled: v.enabled,
    status: v.status,
    version: v.version,
    effectiveFrom: v.effectiveFrom,
    owner: v.owner,
    reviewNeeded: reviewNeeded === 1,
    inputs: v.inputs,
  };
}

async function writeInputs(definitionId: string, inputs: { alias: string; fieldId: string }[], handle: DbHandle = db): Promise<void> {
  await handle.delete(businessDefinitionInputs).where(eq(businessDefinitionInputs.definitionId, definitionId));
  for (let i = 0; i < inputs.length; i++) {
    await handle.insert(businessDefinitionInputs).values({
      id: newId("bdi"),
      definitionId,
      alias: inputs[i].alias,
      fieldId: inputs[i].fieldId,
      position: i,
    });
  }
}

type ApplyOpts = { actor?: SessionUser; meta?: AuditMeta; handle?: DbHandle; audit?: boolean };

/** 事务内可调用的「只写」新建：校验在 `validateDraft` 里已完成 */
export async function applyDefinitionCreate(v: DefinitionDraft, opts: ApplyOpts = {}): Promise<string> {
  const handle = opts.handle ?? db;
  const id = newId("bd");
  await handle.insert(businessDefinitions).values({
    id,
    key: v.key,
    name: v.name,
    definition: v.definition,
    aliases: JSON.stringify(v.aliases),
    keywords: JSON.stringify(v.keywords),
    tags: JSON.stringify(v.tags),
    enabled: v.enabled ? 1 : 0,
    status: v.status,
    version: v.version,
    effectiveFrom: v.effectiveFrom,
    owner: v.owner,
    // 人工创建 / 编辑一律视为已复核；迁移来的口径才带待复核标记
    reviewNeeded: 0,
  });
  await writeInputs(id, v.inputs, handle);
  if (opts.audit !== false) {
    await logAudit(
      {
        userId: opts.actor?.id,
        actorName: opts.actor?.name,
        action: "business_definitions.create",
        targetType: "business_definition",
        targetId: id,
        detail: auditDetail(JSON.stringify({ key: v.key, name: v.name, inputs: v.inputs.length }), opts.meta),
      },
      handle,
    );
  }
  return id;
}

/** 事务内可调用的「只写」整份更新 */
export async function applyDefinitionUpdate(id: string, v: DefinitionDraft, opts: ApplyOpts & { keepReview?: boolean } = {}): Promise<void> {
  const handle = opts.handle ?? db;
  await handle
    .update(businessDefinitions)
    .set({
      key: v.key,
      name: v.name,
      definition: v.definition,
      aliases: JSON.stringify(v.aliases),
      keywords: JSON.stringify(v.keywords),
      tags: JSON.stringify(v.tags),
      enabled: v.enabled ? 1 : 0,
      status: v.status,
      version: v.version,
      effectiveFrom: v.effectiveFrom,
      owner: v.owner,
      /**
       * 人工在治理页保存过 = 有人看过这条定义。
       * 待复核标记因此清 0（§5.4 的人工确认路径），除非显式要求保留（迁移脚本回填时用）。
       */
      ...(opts.keepReview ? {} : { reviewNeeded: 0 }),
    })
    .where(eq(businessDefinitions.id, id));
  await writeInputs(id, v.inputs, handle);
  if (opts.audit !== false) {
    await logAudit(
      {
        userId: opts.actor?.id,
        actorName: opts.actor?.name,
        action: "business_definitions.update",
        targetType: "business_definition",
        targetId: id,
        detail: auditDetail(JSON.stringify({ key: v.key, name: v.name, inputs: v.inputs.length }), opts.meta),
      },
      handle,
    );
  }
}

/** 事务内可调用的「只写」局部更新 */
export async function applyDefinitionPatch(
  id: string,
  patch: Partial<Pick<BusinessDefinition, "enabled" | "status" | "reviewNeeded">>,
  opts: ApplyOpts = {},
): Promise<void> {
  const handle = opts.handle ?? db;
  const set: Partial<typeof businessDefinitions.$inferInsert> = {};
  if (patch.enabled !== undefined) set.enabled = patch.enabled ? 1 : 0;
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.reviewNeeded !== undefined) set.reviewNeeded = patch.reviewNeeded ? 1 : 0;
  if (Object.keys(set).length === 0) return;
  await handle.update(businessDefinitions).set(set).where(eq(businessDefinitions.id, id));
  if (opts.audit !== false) {
    await logAudit(
      {
        userId: opts.actor?.id,
        actorName: opts.actor?.name,
        action: "business_definitions.patch",
        targetType: "business_definition",
        targetId: id,
        detail: auditDetail(JSON.stringify(patch), opts.meta),
      },
      handle,
    );
  }
}

/** 事务内可调用的「只写」整份文档恢复（回滚用） */
export async function applyDefinitionDocument(id: string, doc: DefinitionDocument, opts: ApplyOpts = {}): Promise<void> {
  const handle = opts.handle ?? db;
  await handle
    .update(businessDefinitions)
    .set({
      key: doc.key,
      name: doc.name,
      definition: doc.definition,
      aliases: JSON.stringify(doc.aliases),
      keywords: JSON.stringify(doc.keywords),
      tags: JSON.stringify(doc.tags),
      enabled: doc.enabled ? 1 : 0,
      status: doc.status,
      version: doc.version,
      effectiveFrom: doc.effectiveFrom,
      owner: doc.owner,
      reviewNeeded: doc.reviewNeeded ? 1 : 0,
    })
    .where(eq(businessDefinitions.id, id));
  await writeInputs(id, doc.inputs, handle);
  if (opts.audit !== false) {
    await logAudit(
      {
        userId: opts.actor?.id,
        actorName: opts.actor?.name,
        action: "business_definitions.revert",
        targetType: "business_definition",
        targetId: id,
        detail: auditDetail(doc.key, opts.meta),
      },
      handle,
    );
  }
}

/** 事务内可调用的「只写」恢复（回滚「删除」用）：新建一条同 key 的定义 + 绑定 */
export async function restoreDefinitionDocument(
  doc: DefinitionDocument,
  opts: ApplyOpts = {},
): Promise<string> {
  const handle = opts.handle ?? db;
  const id = newId("bd");
  await handle.insert(businessDefinitions).values({
    id,
    key: doc.key,
    name: doc.name,
    definition: doc.definition,
    aliases: JSON.stringify(doc.aliases),
    keywords: JSON.stringify(doc.keywords),
    tags: JSON.stringify(doc.tags),
    enabled: doc.enabled ? 1 : 0,
    status: doc.status,
    version: doc.version,
    effectiveFrom: doc.effectiveFrom,
    owner: doc.owner,
    reviewNeeded: doc.reviewNeeded ? 1 : 0,
  });
  await writeInputs(id, doc.inputs, handle);
  if (opts.audit !== false) {
    await logAudit(
      {
        userId: opts.actor?.id,
        actorName: opts.actor?.name,
        action: "business_definitions.restore",
        targetType: "business_definition",
        targetId: id,
        detail: auditDetail(doc.key, opts.meta),
      },
      handle,
    );
  }
  return id;
}

/** 事务内可调用的「只写」删除（回滚「新建」用） */
export async function deleteDefinitionDocument(id: string, opts: ApplyOpts = {}): Promise<void> {
  const handle = opts.handle ?? db;
  await handle.delete(businessDefinitionInputs).where(eq(businessDefinitionInputs.definitionId, id));
  await handle.delete(businessDefinitions).where(eq(businessDefinitions.id, id));
  if (opts.audit !== false) {
    await logAudit(
      {
        userId: opts.actor?.id,
        actorName: opts.actor?.name,
        action: "business_definitions.delete",
        targetType: "business_definition",
        targetId: id,
        detail: auditDetail(id, opts.meta),
      },
      handle,
    );
  }
}

export async function createDefinition(draft: DefinitionDraft): Promise<string> {
  const v = await validateDraft(draft);
  // 表单路径的审计在路由层（含 HTTP 语义）；这里只复用写逻辑，避免两份 insert
  return applyDefinitionCreate(v, { audit: false });
}

export async function updateDefinition(id: string, draft: DefinitionDraft, opts?: { keepReview?: boolean }): Promise<void> {
  const existing = await loadDefinitionDocument(id);
  if (!existing) throw new DefinitionValidationError("业务口径不存在");
  const v = await validateDraft(draft, id);
  await applyDefinitionUpdate(id, v, { keepReview: opts?.keepReview, audit: false });
}

/** 局部更新（启用开关 / 认证状态 / 待复核标记等单字段操作，避免整份草稿往返） */
export async function patchDefinition(
  id: string,
  patch: Partial<Pick<BusinessDefinition, "enabled" | "status" | "reviewNeeded">>,
): Promise<void> {
  await applyDefinitionPatch(id, patch, { audit: false });
}

export async function deleteDefinition(id: string): Promise<void> {
  // 没有外键约束，显式删子表，避免留下悬空绑定
  await deleteDefinitionDocument(id, { audit: false });
}

/** 某个业务域下、当前可召回的口径数（首页 / 数据源列表的统计） */
export async function countDefinitions(): Promise<number> {
  const rows = await db.select({ id: businessDefinitions.id }).from(businessDefinitions).where(eq(businessDefinitions.enabled, 1));
  return rows.length;
}

/** 统计每个数据源被多少条口径引用（删数据源前的影响面提示） */
export async function definitionsByDatasource(): Promise<Map<string, number>> {
  const rows = await db
    .select({ ds: objects.datasourceId })
    .from(businessDefinitionInputs)
    .innerJoin(fields, eq(fields.id, businessDefinitionInputs.fieldId))
    .innerJoin(objects, eq(objects.id, fields.objectId))
    .innerJoin(businessDefinitions, eq(businessDefinitions.id, businessDefinitionInputs.definitionId))
    .where(eq(businessDefinitions.enabled, 1));
  const map = new Map<string, number>();
  for (const r of rows) map.set(r.ds, (map.get(r.ds) ?? 0) + 1);
  return map;
}

/** 域 id → 名称（口径绑定可以横跨多个域，统计时只取绑定表所在的域） */
export async function domainNames(): Promise<Map<string, string>> {
  const rows = await db.select({ id: domains.id, name: domains.name }).from(domains);
  return new Map(rows.map((d) => [d.id, d.name]));
}

/**
 * 字段选择器用的候选：全部原生字段 + 表 + 数据源（跨数据源）。
 *
 * 返回量可能很大（本库 6737 个字段），所以按「数据源 → 表 → 字段」分组，
 * 前端只渲染当前展开的那一层。搜索框在前端本地过滤。
 */
export type FieldPickerSource = {
  datasourceId: string;
  datasourceName: string;
  tables: {
    objectId: string;
    tableName: string;
    tableDisplayName: string;
    schemaName: string;
    fields: { fieldId: string; name: string; displayName: string; dataType: string }[];
  }[];
};

export async function loadFieldPicker(): Promise<FieldPickerSource[]> {
  const rows = await db
    .select({
      fieldId: fields.id,
      objectId: objects.id,
      tableName: objects.name,
      tableDisplayName: objects.displayName,
      schemaName: objects.schemaName,
      datasourceId: datasources.id,
      datasourceName: datasources.name,
      columnName: nativeFields.name,
      fieldDisplayName: fields.displayName,
      dataType: fields.dataType,
      position: fields.position,
    })
    .from(fields)
    .innerJoin(nativeFields, eq(nativeFields.fieldId, fields.id))
    .innerJoin(objects, eq(objects.id, fields.objectId))
    .innerJoin(datasources, eq(datasources.id, objects.datasourceId))
    .where(and(eq(fields.kind, "native"), eq(fields.enabled, 1)));

  const byDs = new Map<string, FieldPickerSource>();
  const byTable = new Map<string, Map<string, FieldPickerSource["tables"][number]>>();
  for (const r of rows) {
    let ds = byDs.get(r.datasourceId);
    if (!ds) {
      ds = { datasourceId: r.datasourceId, datasourceName: r.datasourceName, tables: [] };
      byDs.set(r.datasourceId, ds);
    }
    let tables = byTable.get(r.datasourceId);
    if (!tables) {
      tables = new Map();
      byTable.set(r.datasourceId, tables);
    }
    let t = tables.get(r.objectId);
    if (!t) {
      t = {
        objectId: r.objectId,
        tableName: r.tableName,
        tableDisplayName: r.tableDisplayName ?? "",
        schemaName: r.schemaName ?? "",
        fields: [],
      };
      tables.set(r.objectId, t);
      ds.tables.push(t);
    }
    t.fields.push({
      fieldId: r.fieldId,
      name: r.columnName,
      displayName: r.fieldDisplayName ?? "",
      dataType: r.dataType,
    });
  }
  for (const ds of byDs.values()) {
    ds.tables.sort((a, b) => a.tableName.localeCompare(b.tableName));
    for (const t of ds.tables) t.fields.sort((a, b) => a.name.localeCompare(b.name));
  }
  return [...byDs.values()].sort((a, b) => a.datasourceName.localeCompare(b.datasourceName));
}
