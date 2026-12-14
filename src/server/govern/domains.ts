/**
 * 业务域写服务（唯一来源）
 *
 * 设计文档：docs/ai-governance-design.md §5.1
 *
 * 为什么要有这一层：AI 提案执行必须与前端表单**走同一套**校验、归一与审计，
 * 否则「表单里改不动的东西，聊天里能改」，审计也分不清谁改的。
 * 历史上这几段逻辑写在 `src/app/api/domains/route.ts` 里，路由既是协议层又是业务层，
 * 另一个调用方（AI 提案）想复用就只能复制一份 —— 复制出去的那一刻两条路径就开始漂移。
 *
 * 约定：
 *   - 本模块只做业务，不碰 `NextRequest` / `Response`；错误用 `GovernError`（带 HTTP 语义的 status）抛出。
 *   - 审计统一走 `logAudit`，`auditMeta` 写进 `detail`，使审计能区分
 *     「表单修改」「AI 提案应用」「AI 提案回滚」三类来源（表结构不变）。
 *   - 每个写函数都返回**归一后的新值**，调用方（提案快照 / 回滚）据此精确记录 before / after。
 */
import { db } from "@/server/db";
import { datasources, domains, objects } from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";
import type { SessionUser } from "@/server/auth";
import { GovernError, auditDetail, type AuditMeta, type DbHandle } from "./audit-meta";

/** 域名字长度上限（与前端输入框一致） */
export const MAX_DOMAIN_NAME = 40;
/** 域说明长度上限：一段写清边界的说明，不是文档 */
export const MAX_DOMAIN_DESC = 500;
/** 核心实体上限：超过这个数就说明「抓不住重点」，它该是一组高频名词 */
export const MAX_CORE_ENTITIES = 12;
/** 核心实体单项长度 */
const MAX_ENTITY_LEN = 40;

export type DomainInput = {
  name: string;
  /** 稳定标识；不传则按 name 生成 */
  key?: string;
  description?: string;
  coreEntities?: string[];
  enabled?: boolean;
};

export type DomainRow = typeof domains.$inferSelect;

export type DomainView = {
  id: string;
  key: string;
  name: string;
  description: string;
  coreEntities: string[];
  enabled: boolean;
  sortOrder: number;
  tableCount: number;
};

/** key 只允许小写字母、数字、下划线：它会出现在工具输出里，给模型和 API 引用 */
export function normalizeKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * 清洗核心实体：去空、去重、去停用词、限长。
 *
 * 保留顺序：先出现的优先（模型通常按重要性排），截断到上限而不是报错 ——
 * 少几个实体不影响「这个域在谈什么」，但让整次保存失败会。
 */
export function cleanCoreEntities(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const s = String(raw ?? "")
      .trim()
      .slice(0, MAX_ENTITY_LEN);
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= MAX_CORE_ENTITIES) break;
  }
  return out;
}

/* ------------------------------------------------------------------ 读 */

/**
 * 全部域 + 每个域下的表数（域地图 / 治理探查共用）。
 *
 * 计数按**生效域**算：表自己的 `domainId` 优先，否则跟随所属数据源的默认域 ——
 * 与 `field-assets.ts` 的 `domainByObject` 同一口径。管理页看到的数字必须和域地图一致。
 */
export async function loadDomainOverview(includeDisabled = true): Promise<{
  domains: DomainView[];
  unclassifiedTableCount: number;
  totalTableCount: number;
  datasourceDefaults: { datasourceId: string; datasourceName: string; defaultDomainId: string }[];
}> {
  const [domList, objs, dsList] = await Promise.all([
    db.select().from(domains).orderBy(domains.sortOrder, domains.name),
    db.select({ id: objects.id, domainId: objects.domainId, datasourceId: objects.datasourceId }).from(objects),
    db
      .select({ id: datasources.id, name: datasources.name, defaultDomainId: datasources.defaultDomainId })
      .from(datasources)
      .orderBy(datasources.name),
  ]);
  const dsDefault = new Map(dsList.map((d) => [d.id, d.defaultDomainId]));

  const countByDomain = new Map<string, number>();
  let unclassified = 0;
  for (const o of objs) {
    const effective = o.domainId || dsDefault.get(o.datasourceId) || "";
    if (!effective) {
      unclassified++;
      continue;
    }
    countByDomain.set(effective, (countByDomain.get(effective) ?? 0) + 1);
  }

  return {
    domains: domList
      .filter((d) => includeDisabled || d.enabled === 1)
      .map((d) => ({
        id: d.id,
        key: d.key,
        name: d.name,
        description: d.description,
        coreEntities: parseJson<string[]>(d.coreEntities, []),
        enabled: d.enabled === 1,
        sortOrder: d.sortOrder,
        tableCount: countByDomain.get(d.id) ?? 0,
      })),
    unclassifiedTableCount: unclassified,
    totalTableCount: objs.length,
    datasourceDefaults: dsList.map((d) => ({
      datasourceId: d.id,
      datasourceName: d.name,
      defaultDomainId: d.defaultDomainId,
    })),
  };
}

/** 批量取域行（事务内外共用；提案应用前在事务外预读，避免事务内读锁升级） */
export async function loadDomainsByIds(ids: string[], handle: DbHandle = db): Promise<Map<string, DomainRow>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const rows = await handle.select().from(domains).where(inArray(domains.id, uniq));
  return new Map(rows.map((d) => [d.id, d]));
}

/** 按 id 取一个域（不存在返回 null） */
export async function getDomain(id: string, handle: DbHandle = db): Promise<DomainRow | null> {
  const [row] = await handle.select().from(domains).where(eq(domains.id, id)).limit(1);
  return row ?? null;
}

/**
 * 域下有哪些表（按**生效域**算，含停用域继承的表）。
 *
 * 「这个域有哪些表」只有一个答案：`objects.domainId` 显式指定 ∪ 数据源默认域继承。
 */
export async function loadDomainTables(domainId: string): Promise<{ id: string; datasourceId: string }[]> {
  const rows = await db
    .select({ id: objects.id, domainId: objects.domainId, datasourceId: objects.datasourceId })
    .from(objects);
  if (!domainId) return rows.filter((r) => !r.domainId).map((r) => ({ id: r.id, datasourceId: r.datasourceId }));
  const dsDefaults = await db
    .select({ id: datasources.id })
    .from(datasources)
    .where(eq(datasources.defaultDomainId, domainId));
  const inheritedDs = new Set(dsDefaults.map((d) => d.id));
  return rows
    .filter((r) => r.domainId === domainId || (!r.domainId && inheritedDs.has(r.datasourceId)))
    .map((r) => ({ id: r.id, datasourceId: r.datasourceId }));
}

/* ------------------------------------------------------------------ 写 */

/** 建域：校验重名 key、归一说明与实体 */
export async function createDomain(
  input: DomainInput,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  handle: DbHandle = db,
): Promise<DomainRow> {
  const name = (input.name ?? "").trim().slice(0, MAX_DOMAIN_NAME);
  if (!name) throw new GovernError(400, "缺少域名");

  const key = normalizeKey(input.key ?? "") || `dom_${newId("x").slice(0, 8)}`;
  const [dup] = await handle.select().from(domains).where(eq(domains.key, key)).limit(1);
  if (dup) throw new GovernError(400, `域标识已存在：${key}`);

  const id = newId("dom");
  const all = await handle.select({ sortOrder: domains.sortOrder }).from(domains);
  const row: DomainRow = {
    id,
    key,
    name,
    description: (input.description ?? "").trim().slice(0, MAX_DOMAIN_DESC),
    coreEntities: toJson(cleanCoreEntities(input.coreEntities)),
    enabled: input.enabled === false ? 0 : 1,
    sortOrder: all.length,
    createdAt: nowSeconds(),
    updatedAt: nowSeconds(),
  };
  await handle.insert(domains).values(row);
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "domain.create",
    targetType: "domain",
    targetId: id,
    detail: auditDetail(`${key} ${name}`, auditMeta),
  }, handle);
  return row;
}

/** 更新域：只改传入的字段 */
export async function updateDomain(
  id: string,
  patch: Partial<Pick<DomainInput, "name" | "description" | "coreEntities" | "enabled">>,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  opts: { handle?: DbHandle; current?: DomainRow } = {},
): Promise<DomainRow> {
  const handle = opts.handle ?? db;
  // 调用方已知当前行时直接传入：事务内不必再读一次（读会把执行中的写事务升级成锁冲突，见 proposals.ts）
  const cur = opts.current ?? (await getDomain(id, handle));
  if (!cur) throw new GovernError(404, "域不存在");

  const set: Record<string, unknown> = { updatedAt: nowSeconds() };
  if (patch.name !== undefined) {
    const name = patch.name.trim().slice(0, MAX_DOMAIN_NAME);
    if (!name) throw new GovernError(400, "域名不能为空");
    set.name = name;
  }
  if (patch.description !== undefined) set.description = patch.description.trim().slice(0, MAX_DOMAIN_DESC);
  if (patch.coreEntities !== undefined) set.coreEntities = toJson(cleanCoreEntities(patch.coreEntities));
  if (patch.enabled !== undefined) set.enabled = patch.enabled ? 1 : 0;
  await handle.update(domains).set(set).where(eq(domains.id, id));
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "domain.update",
    targetType: "domain",
    targetId: id,
    detail: auditDetail(cur.name, auditMeta),
  }, handle);
  return { ...cur, ...(set as Partial<DomainRow>) } as DomainRow;
}

/**
 * 删域：同时把表的归属**清空**（变成未归类），而不是让 `domainId` 悬空。
 *
 * 悬空的话，那些表既不在任何域里、又指向一个不存在的 id，域地图统计与「未归类」计数都会失真。
 *
 * V1 的 AI 提案不提供删除域（见设计文档 §4.5），但服务层仍然收口在这里 ——
 * 写逻辑只有一份，谁调用都一样。
 */
export async function deleteDomain(
  id: string,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  handle: DbHandle = db,
): Promise<{ unassigned: number; clearedDefaults: number }> {
  const cur = await getDomain(id, handle);
  if (!cur) throw new GovernError(404, "域不存在");
  const affected = await handle.select({ id: objects.id }).from(objects).where(eq(objects.domainId, id));
  if (affected.length > 0) {
    await handle
      .update(objects)
      .set({ domainId: "" })
      .where(
        inArray(
          objects.id,
          affected.map((o) => o.id),
        ),
      );
  }
  /**
   * 数据源的「默认域」也指向这里时必须一起清空。
   * 否则会留下一个指向已删除域的 default_domain_id：表继承不到域，
   * 但配置页仍显示一个不存在的默认域。
   */
  const defaults = await handle.select({ id: datasources.id }).from(datasources).where(eq(datasources.defaultDomainId, id));
  if (defaults.length > 0) {
    await handle.update(datasources).set({ defaultDomainId: "" }).where(eq(datasources.defaultDomainId, id));
  }
  await handle.delete(domains).where(eq(domains.id, id));
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "domain.delete",
    targetType: "domain",
    targetId: id,
    detail: auditDetail(
      `${cur.name}（${affected.length} 张表转为未归类${defaults.length ? `，${defaults.length} 个数据源默认域被清空` : ""}）`,
      auditMeta,
    ),
  }, handle);
  return { unassigned: affected.length, clearedDefaults: defaults.length };
}

/**
 * 给**数据源**设默认域：库里没单独指定域的表自动跟随。
 *
 * 这是「继承」而不是「批量赋值」：只改数据源上这一个字段，不动任何表的 `domainId`。所以：
 *   - 之后新扫描进来的表自动归入（批量赋值做不到）
 *   - 改库的域时所有跟随的表一起变
 *   - 单独指定过域的表不受影响（显式覆盖优先）
 *
 * `domainId` 传空串 = 取消默认域。
 */
export async function setDatasourceDefaultDomain(
  datasourceId: string,
  domainId: string,
  actor: SessionUser,
  auditMeta?: AuditMeta,
  handle: DbHandle = db,
): Promise<{ datasourceId: string; defaultDomainId: string }> {
  const next = (domainId ?? "").trim();
  if (next) {
    const d = await getDomain(next, handle);
    if (!d) throw new GovernError(404, "域不存在");
  }
  const [ds] = await handle.select().from(datasources).where(eq(datasources.id, datasourceId)).limit(1);
  if (!ds) throw new GovernError(404, "数据源不存在");
  if (ds.defaultDomainId === next) return { datasourceId, defaultDomainId: next };

  await handle.update(datasources).set({ defaultDomainId: next }).where(eq(datasources.id, datasourceId));
  await logAudit({
    userId: actor.id,
    actorName: actor.name,
    action: "domain.datasource_default",
    targetType: "datasource",
    targetId: datasourceId,
    detail: auditDetail(`${ds.name} → ${next || "无默认域"}`, auditMeta),
  }, handle);
  return { datasourceId, defaultDomainId: next };
}

/**
 * 把一批表归到某个域（`domainId` 传空串 = 取消显式归类，回退跟随库）。
 *
 * 返回实际改了几张（只统计 `domainId` 真的变了的表）：调用方用它做「幂等剔除」——
 * 已经是目标值的不该出现在变更清单里。
 */
export async function assignTablesToDomain(
  domainId: string,
  objectIds: string[],
  actor: SessionUser,
  auditMeta?: AuditMeta,
  handle: DbHandle = db,
): Promise<{ changed: string[]; unchanged: string[] }> {
  const next = (domainId ?? "").trim();
  const ids = [...new Set(objectIds.filter(Boolean))];
  if (ids.length === 0) throw new GovernError(400, "缺少 objectId / objectIds");
  if (next) {
    const d = await getDomain(next, handle);
    if (!d) throw new GovernError(404, "域不存在");
  }
  const rows = await handle
    .select({ id: objects.id, domainId: objects.domainId })
    .from(objects)
    .where(inArray(objects.id, ids));
  const found = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) throw new GovernError(404, `表不存在：${missing.slice(0, 5).join("、")}`);

  const changed = rows.filter((r) => r.domainId !== next).map((r) => r.id);
  const unchanged = rows.filter((r) => r.domainId === next).map((r) => r.id);
  if (changed.length > 0) {
    await handle.update(objects).set({ domainId: next }).where(inArray(objects.id, changed));
    await logAudit({
      userId: actor.id,
      actorName: actor.name,
      action: "domain.assign",
      targetType: "table",
      targetId: changed[0] ?? "",
      detail: auditDetail(`${changed.length} 张表 → ${next || "未归类"}`, auditMeta),
    }, handle);
  }
  return { changed, unchanged };
}

/**
 * 域 id 不存在时抛错；供调用方在写前统一校验（提案预检也用它）
 */
export async function assertDomainExists(domainId: string): Promise<void> {
  if (!domainId) return;
  const d = await getDomain(domainId);
  if (!d) throw new GovernError(404, `业务域不存在：${domainId}`);
}
