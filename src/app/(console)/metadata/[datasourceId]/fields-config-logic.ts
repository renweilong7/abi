/**
 * 字段配置页的**纯逻辑**（不依赖 React、不发请求）
 *
 * 从 `config-client.tsx` 的 5 个 `useMemo` 与 2 个小工具函数里抽出来。
 * 抽出来的理由不是「文件太长」，而是这些判断本身值得被测：
 *
 *   - 过滤是**与问数召回同一套词表匹配**，治理人员配的别名/关键词能不能被搜到，
 *     全靠这里；写错会让人误判「我配的别名没用」
 *   - 「已配置/未配置」的判定决定进度统计与筛选结果，两处口径必须一致
 *   - 分组排序决定左树顺序，不稳定会导致翻页/定位跳动
 *
 * 组件只负责把它接起来，判断全在这里，单测见 `scripts/test-fields-config.ts`。
 */
import { searchMetadataTree, type MetadataMatchReason } from "@/server/search/lexicon";

/** 仅取本模块用到的字段，避免把整份 `TableNode` 类型搬进来 */
export type ProfileColumn = {
  id: string;
  name: string;
  dataType: string;
  displayName: string;
  comment: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  [key: string]: unknown;
};

export type ProfileTable = {
  id: string;
  schema: string;
  name: string;
  displayName: string;
  comment: string;
  description: string;
  columns: ProfileColumn[];
  [key: string]: unknown;
};

export type TagOptionLike = { key: string };

/** 「只看已配置 / 只看未配置」 */
export type ConfiguredFilter = "all" | "configured" | "empty";

/** 某字段是否已配置召回资产（左树 ●/○ 与进度统计共用这一处判断） */
export function hasAssets(c: Pick<ProfileColumn, "aliases" | "keywords" | "tags">): boolean {
  return c.aliases.length > 0 || c.keywords.length > 0 || c.tags.length > 0;
}

/** 时间类字段（时间维度下拉的推荐排序用） */
export function isTimeLike(c: Pick<ProfileColumn, "dataType" | "name">): boolean {
  return /date|time|year|timestamp/i.test(c.dataType) || /(_date|_time|_at|_ts|^dt$|^date$|^day$)/i.test(c.name);
}

export type Progress = { total: number; aliasDone: number; kwDone: number; tagDone: number };

/** 三个属性各自的完成度（对应「不回填、靠人工标」的推进情况） */
export function computeProgress(tables: ProfileTable[]): Progress {
  let total = 0;
  let aliasDone = 0;
  let kwDone = 0;
  let tagDone = 0;
  for (const t of tables) {
    for (const c of t.columns) {
      total++;
      if (c.aliases.length) aliasDone++;
      if (c.keywords.length) kwDone++;
      if (c.tags.length) tagDone++;
    }
  }
  return { total, aliasDone, kwDone, tagDone };
}

/**
 * 过滤后的树。
 *
 * 命中语义（表名命中 ≠ 只显示表名）：
 *   · 表名/表描述命中 → 表及其**全部字段**都展示（用于「定位到这张表、接着配字段」）
 *   · 仅字段命中      → 只展示命中的字段
 *   · 空关键词        → 不过滤
 *   · 「已配置/未配置」筛选对两种命中都生效
 *
 * 匹配走 `searchMetadataTree`（与问数召回同一套词表），不用字面 `includes`：
 * 治理人员填的别名/关键词/标签正是召回真正生效的依据，搜不到它们就没法验证配置。
 */
export type FilteredTable<T> = T & {
  matchTableReasons: MetadataMatchReason[];
  matchColumnReasons: Map<string, MetadataMatchReason[]>;
};

export function filterTables<T extends ProfileTable>(
  tables: T[],
  q: string,
  onlyConfigured: ConfiguredFilter,
  tagOptions: TagOptionLike[] = [],
): FilteredTable<T>[] {
  const kw = q.trim();
  /** 标签只做字段级命中，不再携带业务域（域是表级的，见 objects.domainId） */
  const tagDomains = new Map<string, string>();
  const out: FilteredTable<T>[] = [];
  for (const t of tables) {
    const result = kw
      ? searchMetadataTree(
          kw,
          {
            table: { name: t.name, displayName: t.displayName, comment: t.comment, description: t.description },
            columns: t.columns.map((c) => ({
              id: c.id,
              name: c.name,
              displayName: c.displayName,
              comment: c.comment,
              aliases: c.aliases,
              keywords: c.keywords,
              tags: c.tags,
            })),
          },
          { tagDomains },
        )
      : null;

    const hitTable = !result || result.tableReasons.length > 0;
    const cols = t.columns.filter((c) => {
      const hitCol = hitTable || (result?.columnReasons.get(c.id)?.length ?? 0) > 0;
      if (onlyConfigured === "configured" && !hasAssets(c)) return false;
      if (onlyConfigured === "empty" && hasAssets(c)) return false;
      return hitCol;
    });
    // 搜索了但既不命中表、也没有命中字段 → 整张表隐藏
    if (result && !hitTable && cols.length === 0) continue;
    out.push({
      ...t,
      columns: cols,
      /** 命中理由：供左树高亮「为什么这张表/字段被搜到」（空关键词时为空） */
      matchTableReasons: result?.tableReasons ?? [],
      matchColumnReasons: result?.columnReasons ?? new Map<string, MetadataMatchReason[]>(),
    });
  }
  return out;
}

export type SchemaGroup<T> = { schema: string; tables: T[] };

/** 按库分组：库 → 表[]，库名与表名都按本地化顺序稳定排序 */
export function groupBySchema<T extends ProfileTable>(filtered: T[]): SchemaGroup<T>[] {
  const m = new Map<string, T[]>();
  for (const t of filtered) {
    const arr = m.get(t.schema) ?? [];
    arr.push(t);
    m.set(t.schema, arr);
  }
  return Array.from(m.entries())
    .map(([schema, list]) => ({ schema, tables: [...list].sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => a.schema.localeCompare(b.schema));
}

/** 库折叠三态 */
export function collapseState(schemas: string[], collapsedLibs: Set<string>) {
  const all = Array.from(new Set(schemas));
  const collapsedCount = all.filter((k) => collapsedLibs.has(k)).length;
  return {
    all,
    collapsedCount,
    allCollapsed: all.length > 0 && collapsedCount === all.length,
    allExpanded: collapsedCount === 0,
  };
}
