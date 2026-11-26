/**
 * 字段级召回资产：别名 / 关键词 / 标签
 *
 * 三者的**语义边界**（详见 docs/field-recall-assets-v2-concept.md）：
 *
 *   别名 alias    — 字段的另一个**名字**，保义（与字段名可互换）。提准。
 *   关键词 keyword — 字段的**检索线索**，不保义（"金额"未必是"单价"）。提召回，绝不进 prompt。
 *   标签 tag      — 字段的**业务域归属**，取值来自受控词表 `field_tags`。
 *
 * 继承方向（硬约束）：**只能 列 → 表，不能 表 → 列。**
 *   - 列标签只由人工维护，不从 `objects.domain` 继承、不做任何回填、不自动生成；
 *   - 表级业务域 = 该表**启用列**的标签 domain 并集，运行时推导、只读；
 *   - `objects.domain` 已关闭写入口，仅作历史值只读展示，不参与召回。
 */
import { db } from "@/server/db";
import { columns, fieldTags, objects } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { parseJson } from "@/lib/utils";

export type FieldTag = { id: string; key: string; name: string; domain: string; enabled: boolean };

/** 别名上限：别名是"等价叫法"，多了就说明有歧义，该拆成关键词 */
export const MAX_ALIASES = 5;
/** 关键词上限：防止把关键词当同义词表堆砌 */
export const MAX_KEYWORDS = 10;

/** 读取全部标签词表（未停用的在前，按 sort_order 排） */
export async function loadFieldTags(includeDisabled = false): Promise<FieldTag[]> {
  const rows = await db.select().from(fieldTags).orderBy(fieldTags.sortOrder, fieldTags.name);
  return rows
    .filter((t) => includeDisabled || t.enabled === 1)
    .map((t) => ({ id: t.id, key: t.key, name: t.name, domain: t.domain, enabled: t.enabled === 1 }));
}

/**
 * 表级业务域 = 启用列标签的 domain 并集（**单向推导，不写回任何地方**）。
 * 停用列不参与推导——停用即"不参与任何下游流程"。
 */
export function tableDomains(cols: { enabled: boolean; tags: string[] }[], tagMap: Map<string, FieldTag>): string[] {
  const out = new Set<string>();
  for (const c of cols) {
    if (!c.enabled) continue;
    for (const key of c.tags) {
      const t = tagMap.get(key);
      if (t && t.enabled && t.domain) out.add(t.domain);
    }
  }
  return Array.from(out);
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
  const rows = await db.select().from(columns).where(eq(columns.objectId, objectId)).orderBy(columns.position);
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
 * 派生某张表的业务域摘要（列表页 / 详情页共用）。
 * 注意：这是**只读派生**，任何写操作都不得反向修改列标签或 `objects.domain`。
 */
export async function domainSummaryFor(objectId: string): Promise<{ domains: string[]; historicalDomain: string }> {
  const [obj] = await db.select().from(objects).where(eq(objects.id, objectId)).limit(1);
  const cols = await loadTableFieldAssets(objectId);
  const list = await loadFieldTags();
  const tagMap = new Map(list.map((t) => [t.key, t]));
  return {
    domains: tableDomains(cols, tagMap),
    historicalDomain: obj?.domain ?? "",
  };
}

/** 批量派生多张表的业务域（列表页用，避免 N+1 查询） */
export async function domainSummaryForMany(objectIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (objectIds.length === 0) return out;
  const list = await loadFieldTags();
  const tagMap = new Map(list.map((t) => [t.key, t]));
  for (const id of objectIds) {
    const rows = await db.select().from(columns).where(and(eq(columns.objectId, id), eq(columns.enabled, 1)));
    out.set(
      id,
      tableDomains(
        rows.map((c) => ({ enabled: true, tags: parseJson<string[]>(c.tags, []) })),
        tagMap,
      ),
    );
  }
  return out;
}
