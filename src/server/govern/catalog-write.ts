/**
 * 表 / 字段写服务（唯一来源）
 *
 * 设计文档：docs/ai-governance-design.md §5.1
 *
 * 收口目标：`PATCH /api/catalog`、`PATCH /api/catalog/[id]`、`POST /api/semantic` 里的
 * 全部写逻辑。它们原先直接写在 Route Handler 里，导致三个问题：
 *   1. **审计缺口**：改 `domainId` / `timeDimension` / 列属性（含 `enabled`）完全没有 `logAudit`，
 *      而「取消字段问数召回」「改时间维度」恰恰是最需要追溯的治理动作；
 *   2. **AI 无法复用**：提案执行要与表单走同一套校验（时间维度必须是本表字段、
 *      停用列不能当粒度键、默认筛选只能引用启用列），复制一份必然漂移；
 *   3. **归一规则散落**：别名/关键词上限、角色改名（metric → measure）各写各的。
 *
 * 约定与 `domains.ts` 相同：只做业务，不碰 `NextRequest` / `Response`；
 * 错误用 `GovernError`；审计带 `AuditMeta`；接受可选 `DbHandle` 以便在同一事务内执行。
 */
import { db } from "@/server/db";
import { objects, fields } from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import type { SessionUser } from "@/server/auth";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { fieldIdOfColumn } from "@/server/fields/sync";
import { normalizeRole } from "@/server/fields/store";
import {
  aliasConflicts,
  cleanWords,
  loadFieldTags,
  MAX_ALIASES,
  MAX_KEYWORDS,
  validateTags,
} from "@/server/govern/field-assets";
import {
  checkPredicates,
  groupSize,
  parseConditionTree,
  type PredicateGroup,
} from "@/server/govern/predicate";
import { GRAIN_NOTE_MAX_LEN, parseGrainKeys, serializeGrainKeys, validateGrainKeys } from "@/server/govern/grain";
import { assertDomainExists } from "./domains";
import { GovernError, auditDetail, type AuditMeta, type DbHandle } from "./audit-meta";

/* ------------------------------------------------------------------ 类型 */

/** 表级可写属性（与 `PATCH /api/catalog` 的入参一一对应） */
export type TablePatch = {
  displayName?: string;
  description?: string;
  certified?: boolean;
  owner?: string;
  /** 表级别名：这张表的其他叫法（保义） */
  aliases?: string[];
  /** 表级关键词：检索线索（不保义） */
  keywords?: string[];
};

/** 字段级可写属性（与 `PATCH /api/catalog/[id]` 的列分支一一对应） */
export type ColumnPatch = {
  displayName?: string;
  comment?: string;
  semanticType?: string;
  role?: string;
  enabled?: boolean;
  classification?: string;
  /** 别名（保义）：同表内唯一，撞车即冲突 */
  aliases?: string[];
  /** 关键词（不保义） */
  keywords?: string[];
  /** 标签：必须是词表里已启用的 key */
  tags?: string[];
};

export type TableRow = typeof objects.$inferSelect;
export type FieldRow = typeof fields.$inferSelect;

/** 一次字段批量写的统计 */
export type ColumnWriteResult = { changed: string[]; unchanged: string[]; warnings: string[] };

/* ------------------------------------------------------------------ 读 */

export async function getTable(id: string, handle: DbHandle = db): Promise<TableRow | null> {
  const [row] = await handle.select().from(objects).where(eq(objects.id, id)).limit(1);
  return row ?? null;
}

/** 批量取表行（事务外预读；提案应用前一次性取回，避免事务内读升级成锁冲突） */
export async function loadTablesByIds(ids: string[], handle: DbHandle = db): Promise<Map<string, TableRow>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const rows = await handle.select().from(objects).where(inArray(objects.id, uniq));
  return new Map(rows.map((r) => [r.id, r]));
}

/** 批量取字段行（键是字段 id） */
export async function loadFieldsByIds(ids: string[], handle: DbHandle = db): Promise<Map<string, FieldRow>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const rows = await handle.select().from(fields).where(inArray(fields.id, uniq));
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * 列 id → 字段行。
 *
 * 列 id 是**外部契约**（前端、`columnRules`、提案清单都以它为准），
 * `fields.id` 是权威存储。两者的关系由 `fieldIdOfColumn` 唯一确定：
 * `fld_` + 列 id（历史数据里列 id 是裸 id，不带 `col_` 前缀）。
 */
export async function getFieldByColumnId(columnId: string): Promise<FieldRow | null> {
  const [row] = await db.select().from(fields).where(eq(fields.id, fieldIdOfColumn(columnId))).limit(1);
  return row ?? null;
}

/* ------------------------------------------------------------------ 表级写 */

/**
 * 维护表的业务信息：中文名、描述、认证、负责人、别名、关键词。
 *
 * 业务域**不在这里**：它有自己的写入口（`assignTablesToDomain`），
 * 混进来会让「谁改了归属」在审计里看不出来。
 */
export async function updateTablePatch(
  objectId: string,
  patch: TablePatch,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: TableRow } = {},
): Promise<{ before: TableRow; after: TableRow }> {
  const handle = opts.handle ?? db;
  const before = opts.current ?? (await getTable(objectId, handle));
  if (!before) throw new GovernError(404, "表不存在");

  const set: Record<string, unknown> = {};
  if (patch.displayName !== undefined) set.displayName = patch.displayName;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.certified !== undefined) set.certified = patch.certified ? 1 : 0;
  if (patch.owner !== undefined) set.owner = patch.owner;
  if (patch.aliases !== undefined) set.aliases = toJson(cleanWords(patch.aliases, MAX_ALIASES));
  if (patch.keywords !== undefined) set.keywords = toJson(cleanWords(patch.keywords, MAX_KEYWORDS));
  if (Object.keys(set).length === 0) return { before, after: before };

  await handle.update(objects).set(set).where(eq(objects.id, objectId));
  const after = { ...before, ...(set as Partial<TableRow>) } as TableRow;
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "table.update",
    targetType: "table",
    targetId: objectId,
    detail: auditDetail(`${before.schemaName}.${before.name} · ${Object.keys(set).join("、")}`, auditMeta),
  }, handle);
  return { before, after };
}

/** 表的业务域归属（`domainId` 传空串 = 取消显式归类）。批量版本在 `domains.ts`。 */
export async function setTableDomain(
  objectId: string,
  domainId: string,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: TableRow } = {},
): Promise<{ before: string; after: string }> {
  const handle = opts.handle ?? db;
  const table = opts.current ?? (await getTable(objectId, handle));
  if (!table) throw new GovernError(404, "表不存在");
  const next = (domainId ?? "").trim();
  if (next && !opts.current) await assertDomainExists(next);
  if (table.domainId === next) return { before: table.domainId, after: next };
  await handle.update(objects).set({ domainId: next }).where(eq(objects.id, objectId));
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "domain.assign",
    targetType: "table",
    targetId: objectId,
    detail: auditDetail(`${table.schemaName}.${table.name} → ${next || "未归类"}`, auditMeta),
  }, handle);
  return { before: table.domainId, after: next };
}

/**
 * 时间维度字段：问数时用于「本月 / 近7天」等时间问题的默认截断字段。
 *
 * 必须是**本表真实存在**的字段。这里不要求「已启用」：表单一直允许把时间维度指向
 * 停用列（历史数据里存在），收紧会让老表保存失败。停用列的后果由冲突扫描器报告。
 */
export async function setTimeDimension(
  objectId: string,
  timeDimension: string,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: TableRow; columnNames?: Set<string> } = {},
): Promise<{ before: string; after: string }> {
  const handle = opts.handle ?? db;
  const table = opts.current ?? (await getTable(objectId, handle));
  if (!table) throw new GovernError(404, "表不存在");
  const next = (timeDimension ?? "").trim();
  if (next) {
    if (opts.columnNames) {
      if (!opts.columnNames.has(next)) throw new GovernError(400, "时间维度必须是本表字段");
    } else {
      const cols = await loadColumnsOfObjects([objectId]);
      if (!cols.some((c) => c.name === next)) throw new GovernError(400, "时间维度必须是本表字段");
    }
  }
  if (table.timeDimension === next) return { before: table.timeDimension, after: next };
  await handle.update(objects).set({ timeDimension: next }).where(eq(objects.id, objectId));
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "table.time_dimension.update",
    targetType: "table",
    targetId: objectId,
    detail: auditDetail(`${table.schemaName}.${table.name} → ${next || "（清除）"}`, auditMeta),
  }, handle);
  return { before: table.timeDimension, after: next };
}

/**
 * 业务粒度：「这张表的一行代表什么」，用**哪几列的组合**唯一定位一行 + 一句补充说明。
 *
 * 粒度键只下发给模型做口径判断，**不进入 SQL 改写**，所以校验比默认筛选宽松：
 * 必须至少一列、字段存在且启用、不重复。传 `grain: []` 表示清除。
 */
export async function setGrain(
  objectId: string,
  input: { grain?: unknown; grainNote?: string },
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: TableRow; skipColumnValidation?: boolean } = {},
): Promise<{ before: { grain: string; grainNote: string }; after: { grain: string; grainNote: string } }> {
  const handle = opts.handle ?? db;
  const table = opts.current ?? (await getTable(objectId, handle));
  if (!table) throw new GovernError(404, "表不存在");

  const set: { grain?: string; grainNote?: string } = {};
  let nextKeys = parseGrainKeys(table.grain);
  if (input.grain !== undefined) {
    const empty = Array.isArray(input.grain) && input.grain.length === 0;
    if (empty) nextKeys = [];
    else if (opts.skipColumnValidation) {
      const keys = (input.grain as unknown[]).map((x) => String(x).trim()).filter(Boolean);
      nextKeys = [...new Set(keys)];
    } else {
      const cols = (await loadColumnsOfObjects([objectId])).filter((c) => c.enabled === 1);
      const { keys, err } = validateGrainKeys(input.grain, new Set(cols.map((c) => c.name)));
      if (err) throw new GovernError(400, err);
      nextKeys = keys;
    }
    set.grain = serializeGrainKeys(nextKeys);
  }
  if (input.grainNote !== undefined) {
    if (typeof input.grainNote !== "string") throw new GovernError(400, "粒度说明必须是文本");
    set.grainNote = input.grainNote.trim().slice(0, GRAIN_NOTE_MAX_LEN);
  }
  const before = { grain: table.grain, grainNote: table.grainNote };
  const after = { grain: set.grain ?? table.grain, grainNote: set.grainNote ?? table.grainNote };
  if (Object.keys(set).length === 0) return { before, after };

  await handle.update(objects).set(set).where(eq(objects.id, objectId));
  const note = after.grainNote;
  const desc = `${nextKeys.join(" + ") || "（清除）"}${note ? ` · ${note}` : ""}`;
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "table.grain.update",
    targetType: "table",
    targetId: objectId,
    detail: auditDetail(`${table.schemaName}.${table.name} → ${desc}`, auditMeta),
  }, handle);
  return { before, after };
}

/**
 * 表级默认筛选：下游使用这张表时**必须**带上的条件。
 *
 * 只接受「列 op 字面量」的结构化条件（不接受自由 SQL），写前校验：
 *   - 字段必须存在且**未停用**（停用列不会进入任何下游）
 *   - 操作符、值的个数与形态必须合法
 * 传空数组表示清除。
 */
export async function setDefaultFilter(
  objectId: string,
  raw: unknown,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: TableRow; prevalidatedTree?: PredicateGroup } = {},
): Promise<{ before: string; after: PredicateGroup }> {
  const handle = opts.handle ?? db;
  const table = opts.current ?? (await getTable(objectId, handle));
  if (!table) throw new GovernError(404, "表不存在");
  let tree: PredicateGroup;
  if (opts.prevalidatedTree) {
    // 事务内只写：校验与 numeric 标注已在 expand 阶段完成
    tree = opts.prevalidatedTree;
  } else {
    const cols = (await loadColumnsOfObjects([objectId])).filter((c) => c.enabled === 1);
    // 解析 + 归一：接受条件树 { items: [...] } 或旧数组形态；操作符统一成大写字面量
    tree = parseConditionTree(raw);
    const err = checkPredicates(tree, new Set(cols.map((c) => c.name)));
    if (err) throw new GovernError(400, err);
    // 按字段类型标注 numeric：数值/日期列原样渲染，其余一律加引号（年份、邮编不能变数字）
    const typeOf = new Map(cols.map((c) => [c.name, c.dataType]));
    tagNumeric(tree, typeOf);
  }

  const next = JSON.stringify(tree);
  if (table.defaultFilter === next) return { before: table.defaultFilter, after: tree };
  await handle.update(objects).set({ defaultFilter: next }).where(eq(objects.id, objectId));
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "table.default_filter.update",
    targetType: "table",
    targetId: objectId,
    detail: auditDetail(
      `${table.schemaName}.${table.name} → ${groupSize(tree) ? JSON.stringify(tree) : "（清除）"}`,
      auditMeta,
    ),
  }, handle);
  return { before: table.defaultFilter, after: tree };
}

/**
 * 「是否纳入问数召回」（`objects.enabled`）。
 *
 * **移出 = 置 0，纳入 = 置 1**，两边都是幂等的 update。表本身、字段、业务口径绑定、
 * 关联关系一律保留 —— 召回只是「参不参与问数」，与「表还在不在」无关。
 *
 * 这个开关对所有检索与执行工具生效（见 `tools/access-scope.ts`）。
 */
export async function setTableRecallEnabled(
  objectId: string,
  enabled: boolean,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: TableRow } = {},
): Promise<{ before: boolean; after: boolean; changed: boolean }> {
  const handle = opts.handle ?? db;
  const table = opts.current ?? (await getTable(objectId, handle));
  if (!table) throw new GovernError(404, "表不存在");
  const next = enabled ? 1 : 0;
  if (table.enabled === next) return { before: table.enabled === 1, after: enabled, changed: false };
  await handle.update(objects).set({ enabled: next }).where(eq(objects.id, objectId));
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: next === 1 ? "semantic.add" : "semantic.remove",
    targetType: "table",
    targetId: objectId,
    detail: auditDetail(`${table.schemaName}.${table.name}`, auditMeta),
  }, handle);
  return { before: table.enabled === 1, after: enabled, changed: true };
}

/* ------------------------------------------------------------------ 字段级写 */

/** 语义类型 / 角色 / 敏感级的合法取值（与前端下拉一致） */
export const SEMANTIC_TYPES = ["measure", "dimension", "time", "id", "text", "boolean", "unknown"] as const;
export const COLUMN_ROLES = ["measure", "dimension", "none"] as const;
export const CLASSIFICATIONS = ["none", "pii", "sensitive", "financial"] as const;

/**
 * 写一列（或一批列）的治理属性。
 *
 * 校验顺序：字段存在 → 标签在词表内 → 同表别名不冲突。**先全部校验再写**：
 * 批量的第 40 列因为别名撞车而失败时，前 39 列不该已经被改掉（提案里这是常态，
 * 一次 `column.batch_patch` 往往跨几十张表）。
 *
 * 标签与别名的冲突检测都以**本表全部字段**为范围：别名在表内必须唯一，
 * 否则模型无法从「金额」判断指的是哪一列。
 */
export async function updateColumns(
  columnIds: string[],
  patch: ColumnPatch,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: Map<string, FieldRow>; /** 已在外层校验过的标签 key，避免事务内读词表 */ tagKeys?: string[] } = {},
): Promise<ColumnWriteResult> {
  const handle = opts.handle ?? db;
  const ids = [...new Set(columnIds.filter(Boolean))];
  if (ids.length === 0) return { changed: [], unchanged: [], warnings: [] };

  // 1. 取全部字段行（列 id → 字段行），确认存在
  const known = opts.current;
  const rows = known
    ? ids.map((id) => known.get(fieldIdOfColumn(id)) ?? null)
    : await Promise.all(ids.map((id) => getFieldByColumnId(id)));
  const missing = ids.filter((_, i) => !rows[i]);
  if (missing.length > 0) throw new GovernError(404, `字段不存在：${missing.slice(0, 5).join("、")}`);
  const found = rows as FieldRow[];

  // 2. 标签词表校验：只允许已启用的 key，未知 key 一律剔除（与表单同口径）
  let tagKeys: string[] | undefined;
  const warnings: string[] = [];
  if (opts.tagKeys) {
    tagKeys = opts.tagKeys;
  } else if (patch.tags !== undefined) {
    const tagMap = new Map((await loadFieldTags(true)).map((t) => [t.key, t]));
    const v = validateTags(patch.tags, tagMap);
    tagKeys = v.keys;
    if (v.rejected.length > 0) warnings.push(`标签不在词表内，已忽略：${v.rejected.join("、")}`);
  }

  // 3. 同表别名冲突：涉及改别名的表，全部字段一起查
  if (patch.aliases !== undefined) {
    const nextAliases = cleanWords(patch.aliases, MAX_ALIASES);
    const objectIds = [...new Set(found.map((f) => f.objectId ?? "").filter(Boolean))];
    for (const objectId of objectIds) {
      const tableCols = await loadColumnsOfObjects([objectId]);
      const subjects = found.filter((f) => f.objectId === objectId);
      const target = new Set(subjects.map((f) => f.id));
      const others = tableCols
        .filter((c) => !target.has(fieldIdOfColumn(c.id)))
        .map((c) => ({
          id: fieldIdOfColumn(c.id),
          name: c.name,
          aliases: parseJson<string[]>(c.aliases, []),
        }));
      for (const f of subjects) {
        const conflicts = aliasConflicts(others, nextAliases, f.id);
        if (conflicts.length > 0) {
          const name = tableCols.find((c) => fieldIdOfColumn(c.id) === f.id)?.name ?? f.key;
          throw new GovernError(400, `「${name}」的别名与同表字段冲突：${conflicts.join("、")}`);
        }
      }
    }
  }

  // 4. 组装 set（归一后）并逐字段比对，只写真的变了的行
  const set: Record<string, unknown> = {};
  if (patch.displayName !== undefined) set.displayName = patch.displayName;
  if (patch.comment !== undefined) set.comment = patch.comment;
  if (patch.semanticType !== undefined) {
    if (!SEMANTIC_TYPES.includes(patch.semanticType as never)) {
      throw new GovernError(400, `语义类型不合法：${patch.semanticType}`);
    }
    set.semanticType = patch.semanticType;
  }
  if (patch.role !== undefined) set.role = normalizeRole(patch.role);
  if (patch.enabled !== undefined) set.enabled = patch.enabled ? 1 : 0;
  if (patch.classification !== undefined) {
    if (!CLASSIFICATIONS.includes(patch.classification as never)) {
      throw new GovernError(400, `敏感级不合法：${patch.classification}`);
    }
    set.classification = patch.classification;
  }
  if (patch.aliases !== undefined) set.aliases = toJson(cleanWords(patch.aliases, MAX_ALIASES));
  if (patch.keywords !== undefined) set.keywords = toJson(cleanWords(patch.keywords, MAX_KEYWORDS));
  if (tagKeys !== undefined) set.tags = toJson(tagKeys);
  if (Object.keys(set).length === 0) return { changed: [], unchanged: ids, warnings };

  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const f of found) {
    const differs = Object.entries(set).some(([k, v]) => (f as unknown as Record<string, unknown>)[k] !== v);
    if (differs) changed.push(f.id);
    else unchanged.push(f.id);
  }
  if (changed.length > 0) {
    await handle.update(fields).set(set).where(inArray(fields.id, changed));
  }

  // 5. 审计：一条记录覆盖整批（几十列逐个记审计会让日志难以阅读，也不是用户关注的粒度）
  for (const objectId of new Set(found.filter((f) => changed.includes(f.id)).map((f) => f.objectId ?? ""))) {
    const table = objectId ? (await loadTablesByIds([objectId], handle)).get(objectId) ?? null : null;
    const n = found.filter((f) => f.objectId === objectId && changed.includes(f.id)).length;
    if (n === 0) continue;
    await logAudit({
      userId: actor.id,
      actorName: actor.name,
      action: "field.update",
      targetType: "table",
      targetId: objectId,
      detail: auditDetail(
        `${table ? `${table.schemaName}.${table.name}` : objectId} 的 ${n} 个字段 · ${Object.keys(set).join("、")}`,
        auditMeta,
      ),
    }, handle);
  }
  // 对外一律用列 id（去掉 `fld_` 前缀），与入参形状一致
  return {
    changed: changed.map((fid) => columnIdOfFieldId(fid)),
    unchanged: unchanged.map((fid) => columnIdOfFieldId(fid)),
    warnings,
  };
}

/**
 * 批量重新推断语义类型与敏感级别（扫描后一键补全）。
 *
 * 只补「当前是默认值」的字段：已经是 `measure` / `pii` 这类人工判定结果的，
 * 不能被启发式规则覆盖回去。
 */
export async function reclassifyColumns(
  objectId: string,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  handle: DbHandle = db,
): Promise<{ updated: number }> {
  const { classifyColumn, guessColumnRole, guessSemanticType } = await import("./profile");
  const cols = await loadColumnsOfObjects([objectId]);
  const patch: { id: string; semanticType: string; role: string; classification: string }[] = [];
  for (const c of cols) {
    const cls = classifyColumn(c.name, c.comment);
    const st = guessSemanticType(c.name, c.dataType, c.isPk === 1);
    const next = {
      semanticType: st,
      role: c.role === "none" ? guessColumnRole(st) : normalizeRole(c.role),
      classification: c.classification === "none" ? cls.classification : c.classification,
    };
    if (next.semanticType !== c.semanticType || next.role !== c.role || next.classification !== c.classification) {
      patch.push({ id: fieldIdOfColumn(c.id), ...next });
    }
  }
  for (const p of patch) {
    await handle
      .update(fields)
      .set({ semanticType: p.semanticType, role: p.role, classification: p.classification })
      .where(eq(fields.id, p.id));
  }
  if (patch.length > 0) {
    const table = await getTable(objectId);
    await logAudit({
      userId: actor.id,
      actorName: actor.name,
      action: "field.reclassify",
      targetType: "table",
      targetId: objectId,
      detail: auditDetail(`${table ? `${table.schemaName}.${table.name}` : objectId} · ${patch.length} 个字段`, auditMeta),
    }, handle);
  }
  return { updated: cols.length };
}

/* ------------------------------------------------------------------ 内部 */

/** 字段 id → 列 id（去掉 `fld_` 前缀）。不复用 `columnIdOfField` 只为少一处跨层依赖。 */
function columnIdOfFieldId(fieldId: string): string {
  return fieldId.replace(/^fld_/, "");
}

/**
 * 给条件树里的叶子打上 `numeric` 标记：
 * 数值/日期类型的列按原样渲染（`amount >= 100`），其余按字符串渲染（`year >= '2024'`）。
 * 递归处理分组，写库前统一在这里做，读路径不必关心字段类型。
 */
export function tagNumeric(group: PredicateGroup, typeOf: Map<string, string>): void {
  for (const item of group.items) {
    if ("items" in item) {
      tagNumeric(item, typeOf);
      continue;
    }
    item.numeric = isNumericType(typeOf.get(item.column) ?? "");
  }
}

/** 判断字段类型是否应走数值/日期比较（文本、编码类字段一律加引号） */
export function isNumericType(dataType: string): boolean {
  const t = dataType.toLowerCase();
  return /^(u?int|int|bigint|smallint|tinyint|mediumint|float|double|decimal|numeric|number|real|money)/.test(t);
}
