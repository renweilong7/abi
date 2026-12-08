/**
 * 字段级召回资产：别名 / 关键词 / 标签
 *
 * 三者的**语义边界**（详见 docs/field-recall-assets-v2-concept.md）：
 *
 *   别名 alias    — 字段的另一个**名字**，保义（与字段名可互换）。提准。
 *   关键词 keyword — 字段的**检索线索**，不保义（"金额"未必是"单价"）。提召回，绝不进 prompt。
 *   标签 tag      — 字段的**业务含义**（「边界信息」「精度信息」这类），取值来自 `field_tags` 词表。
 *
 * **「业务域」不在这里**。域是表级的，存在 `domains` 表 + `objects.domainId`。
 *
 * 历史（两代都错了，记录下来避免再犯）：
 *   ① `objects.domain` 存字符串 → 写入入口关闭后只剩残留，多个工具直读它导致
 *      「召回工具说能源能耗、浏览工具说公有数据」的自相矛盾，被删。
 *   ② 改成「字段标签的 domain 并集」推导 → 域寄生在标签上，无法承载描述/边界/核心实体；
 *      且一张表能同时落在多个域里，域地图里同一张表被数多次。
 *   现在：域独立成实体，表级**直接指定**（一张表一个域），单一来源。
 */
import { db } from "@/server/db";
import { datasources, domains, fieldTags, objects } from "@/server/db/schema";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { and, eq, inArray } from "drizzle-orm";
import { parseJson } from "@/lib/utils";

export type FieldTag = { id: string; key: string; name: string; description: string; enabled: boolean };

/** 别名上限：别名是"等价叫法"，多了就说明有歧义，该拆成关键词 */
export const MAX_ALIASES = 5;
/** 关键词上限：防止把关键词当同义词表堆砌 */
export const MAX_KEYWORDS = 10;

/** 读取全部标签词表（未停用的在前，按 sort_order 排） */
export async function loadFieldTags(includeDisabled = false): Promise<FieldTag[]> {
  const rows = await db.select().from(fieldTags).orderBy(fieldTags.sortOrder, fieldTags.name);
  return rows
    .filter((t) => includeDisabled || t.enabled === 1)
    .map((t) => ({ id: t.id, key: t.key, name: t.name, description: t.description, enabled: t.enabled === 1 }));
}

/* ------------------------------------------------------------------ 业务域 */

export type Domain = {
  id: string;
  key: string;
  name: string;
  description: string;
  coreEntities: string[];
  enabled: boolean;
  sortOrder: number;
};

/** 读取全部业务域（按 sort_order → name 排；默认只给启用的） */
export async function loadDomains(includeDisabled = false): Promise<Domain[]> {
  const rows = await db.select().from(domains).orderBy(domains.sortOrder, domains.name);
  return rows
    .filter((d) => includeDisabled || d.enabled === 1)
    .map((d) => ({
      id: d.id,
      key: d.key,
      name: d.name,
      description: d.description,
      coreEntities: parseJson<string[]>(d.coreEntities, []),
      enabled: d.enabled === 1,
      sortOrder: d.sortOrder,
    }));
}

/** 一次读出「域 id → 域」的映射（列表场景避免 N+1） */
export async function loadDomainMap(includeDisabled = false): Promise<Map<string, Domain>> {
  const list = await loadDomains(includeDisabled);
  return new Map(list.map((d) => [d.id, d]));
}

/**
 * 一次读出「对象 id → 所属域」。
 *
 * 表级**直接指定**（`objects.domainId`），一张表至多一个域。
 * 这就是「这个域下有哪些表」与「这张表属于哪个域」的唯一真相——
 * 不要再从字段标签反推（见本文件头部两代历史的说明）。
 */
export async function domainByObject(
  objectIds: string[],
): Promise<Map<string, Domain>> {
  if (objectIds.length === 0) return new Map();

  /**
   * 一次取回：表自己的显式域 + 它所属数据源的默认域。
   *
   * **继承是动态的**（不是把值抄进表里）：
   *   表 domainId 非空 → 用它（显式覆盖）
   *   表 domainId 为空 → 用它所在数据源的 defaultDomainId（跟随库）
   * 所以给库换域之后，库里没单独指定过的表会立刻跟着变；新扫描进来的表也自动归。
   * 若改成「给库设域时把值写进每张表」，新表就得再设一次——那是快照，不是继承。
   */
  const rows = await db
    .select({
      objectId: objects.id,
      domainId: objects.domainId,
      dsDefault: datasources.defaultDomainId,
    })
    .from(objects)
    .leftJoin(datasources, eq(objects.datasourceId, datasources.id))
    .where(inArray(objects.id, objectIds));

  /** 生效的域 id：显式优先，否则跟随库 */
  const effective = rows.map((r) => ({
    objectId: r.objectId,
    domainId: r.domainId || r.dsDefault || "",
  }));

  const ids = [...new Set(effective.map((r) => r.domainId).filter(Boolean))];
  if (ids.length === 0) return new Map();
  const domRows = await db.select().from(domains).where(inArray(domains.id, ids));
  const byId = new Map(
    domRows.map((d) => [
      d.id,
      {
        id: d.id,
        key: d.key,
        name: d.name,
        description: d.description,
        coreEntities: parseJson<string[]>(d.coreEntities, []),
        enabled: d.enabled === 1,
        sortOrder: d.sortOrder,
      } satisfies Domain,
    ]),
  );
  const out = new Map<string, Domain>();
  for (const r of effective) {
    const d = r.domainId ? byId.get(r.domainId) : undefined;
    // 停用的域视为未归类：停用即「不参与任何下游流程」
    if (d && d.enabled) out.set(r.objectId, d);
  }
  return out;
}

/**
 * 解析**单张表的生效域**，并说明它是自己指定的还是从库继承的。
 *
 * UI 需要这个区分：表的下拉要显示「跟随库（当前：销售交易）」还是「财务结算」，
 * 否则用户分不清「这张表是我改过」还是「它跟着库」。
 */
export async function resolveObjectDomain(
  objectId: string,
): Promise<{ domain: Domain | null; source: "explicit" | "inherited" | "none"; datasourceDefault: Domain | null }> {
  const [row] = await db
    .select({
      domainId: objects.domainId,
      dsDefault: datasources.defaultDomainId,
    })
    .from(objects)
    .leftJoin(datasources, eq(objects.datasourceId, datasources.id))
    .where(eq(objects.id, objectId))
    .limit(1);
  if (!row) return { domain: null, source: "none", datasourceDefault: null };

  const wanted = [...new Set([row.domainId, row.dsDefault].filter(Boolean) as string[])];
  const domRows = wanted.length > 0 ? await db.select().from(domains).where(inArray(domains.id, wanted)) : [];
  const byId = new Map(
    domRows
      .filter((d) => d.enabled === 1)
      .map((d) => [
        d.id,
        {
          id: d.id,
          key: d.key,
          name: d.name,
          description: d.description,
          coreEntities: parseJson<string[]>(d.coreEntities, []),
          enabled: true,
          sortOrder: d.sortOrder,
        } satisfies Domain,
      ]),
  );
  const dsDefault = row.dsDefault ? byId.get(row.dsDefault) ?? null : null;
  if (row.domainId) {
    const own = byId.get(row.domainId) ?? null;
    return { domain: own, source: "explicit", datasourceDefault: dsDefault };
  }
  return { domain: dsDefault, source: dsDefault ? "inherited" : "none", datasourceDefault: dsDefault };
}

/** 清洗一组词：去首尾空白、去空、去重（忽略大小写）、限长 */
export function cleanWords(input: unknown, max: number, maxLen = 32): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const w = raw.trim().replace(/\s+/g, " ").slice(0, maxLen);
    if (!w) continue;
    const k = w.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(w);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 校验并清洗标签：**只允许词表内已启用的 key**，未知 key 一律剔除。
 * 返回 { keys, rejected }，rejected 用于前端提示"词表里没有这些标签"。
 */
export function validateTags(input: unknown, tagMap: Map<string, FieldTag>): { keys: string[]; rejected: string[] } {
  const raw = Array.isArray(input) ? input.filter((x): x is string => typeof x === "string") : [];
  const keys: string[] = [];
  const rejected: string[] = [];
  for (const k of raw) {
    const t = tagMap.get(k);
    if (t && t.enabled) {
      if (!keys.includes(k)) keys.push(k);
    } else {
      rejected.push(k);
    }
  }
  return { keys, rejected };
}

/** 别名冲突检测：同一张表内，同一个别名不允许挂在多个字段上（否则歧义 → 退化成关键词） */
export function aliasConflicts(rows: { id: string; name: string; aliases: string[] }[], aliases: string[], selfId?: string): string[] {
  const mine = new Set(aliases.map((a) => a.toLowerCase()));
  // 别名与其它字段的**字段名/别名**撞车都算冲突
  const conflicts: string[] = [];
  for (const r of rows) {
    if (r.id === selfId) continue;
    if (mine.has(r.name.toLowerCase())) conflicts.push(`${r.name}（字段名）`);
    for (const a of r.aliases) if (mine.has(a.toLowerCase())) conflicts.push(`${r.name} 的别名「${a}」`);
  }
  return conflicts;
}

/**
 * 关键词无区分度检测：同一个关键词在表内多少比例的字段上出现。
 * 出现得越普遍，区分度越低（IDF 越低），对召回几乎无帮助。
 */
export function keywordSpread(rows: { keywords: string[] }[], kw: string): number {
  if (rows.length === 0) return 0;
  const k = kw.toLowerCase();
  const hit = rows.filter((r) => r.keywords.some((x) => x.toLowerCase() === k)).length;
  return hit / rows.length;
}

/** 读取整张表的字段资产（含解析后的数组），供派生与校验复用 */
export async function loadTableFieldAssets(objectId: string) {
  const rows = await loadColumnsOfObjects([objectId]);
  return rows.map((c) => ({
    id: c.id,
    name: c.name,
    position: c.position,
    enabled: c.enabled === 1,
    aliases: parseJson<string[]>(c.aliases, []),
    keywords: parseJson<string[]>(c.keywords, []),
    tags: parseJson<string[]>(c.tags, []),
  }));
}

/**
 * 某张表所属的业务域（列表页 / 详情页共用）。
 *
 * 返回值是**单值或空**：表级直接指定，一张表至多一个域。
 * 历史上这里返回 `string[]`（多个域的并集），让「这个域有哪些表」无法回答，
 * 也让域地图里同一张表被数多次。
 */
export async function domainOf(objectId: string): Promise<Domain | null> {
  const map = await domainByObject([objectId]);
  return map.get(objectId) ?? null;
}

/** 批量取多张表的业务域（列表页用，避免 N+1 查询）：对象 id → 域（未归类的对象不出现在结果里） */
export async function domainOfMany(objectIds: string[]): Promise<Map<string, Domain>> {
  return domainByObject(objectIds);
}
