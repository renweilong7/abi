/**
 * T2b · browse_catalog
 *
 * 意图：**无关键词的冷启动 / 全景浏览** ——「你们系统里有哪些数据可以查？」
 * 「销售域有哪些核心表？」「库里已经认证了哪些指标？」
 *
 * 与 search_assets（T2）的分工：**浏览 vs 搜索**（与 get_table_relations / check_join_path 的拆分逻辑一致）。
 *   - search_assets 是**搜索模态**：必须给 query，靠词表打分召回，score=0 的资产不会返回。
 *     问题里没有关键词时，Agent 只能猜词去撞——「数据」「表」这类泛词要么漏召回，要么返回空。
 *   - browse_catalog 是**浏览模态**：不给 query，只做结构化过滤（资产类型 / 业务域 / 认证 / 数据源）+ 分页，
 *     返回的是「这个范围内有哪些资产」的全集视图，而不是「像什么」的排序。
 *
 * 输出刻意做得**极轻**：只给定位下一步所需的最小摘要（objectId / name / displayName / domain /
 * certified / 一句话描述），外加各业务域的计数（先看地图）。字段、默认筛选、口径一律不在本工具返回，
 * 拿到 objectId 后再调 get_table_detail 或 search_assets——避免把「浏览」做成一次性的巨型响应。
 *
 * 安全：只返回当前账号可访问且未删除的对象；命中范围内存在但不可见的表只给**数量**，不给表名。
 *
 * 排序：统一「已认证优先，其次按名称」，保证分页结果稳定（同一页不会重复或漏项）；
 * 不做相关度排序——那是 search_assets 的职责。
 */
import { z } from "zod";
import { loadFieldsByIds, loadFieldsOfTables, type Field } from "@/server/fields/store";
import { loadVisibleScope, type VisibleScope } from "./access-scope";
import { domainByObject } from "@/server/govern/field-assets";
import type { ToolContext } from "./context";

/** `domain` 取这个值时表示「没有业务域」 */
export const UNCLASSIFIED_DOMAIN = "(未分类)";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** 描述截断长度：一句话就够，防止长注释把响应撑大 */
const DESCRIPTION_CHARS = 80;

export const browseCatalogInput = z.object({
  assetType: z
    .enum(["table", "metric"])
    .optional()
    .describe("要看哪类资产：table（表，默认）| metric（指标）"),
  datasourceId: z.string().optional().describe("限定某个数据源；省略则浏览全部可访问的数据源"),
  domain: z
    .string()
    .optional()
    .describe(`业务域过滤，如「销售交易」。传 "${UNCLASSIFIED_DOMAIN}" 表示只看没有业务域的资产；省略则不过滤`),
  certifiedOnly: z.boolean().optional().describe("只看已认证的资产（表：certified；指标与术语：已认证/已审核）"),
  offset: z.number().int().min(0).optional().describe("分页起点，默认 0"),
  limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`每页条数，默认 ${DEFAULT_LIMIT}，最大 ${MAX_LIMIT}`),
  includeDomains: z.boolean().optional().describe("是否附带各业务域的资产计数（数据地图），默认 true"),
});

export type BrowseCatalogInput = z.infer<typeof browseCatalogInput>;

export type BrowseAssetType = "table" | "metric";

export type BrowseItem = {
  /**
   * 下一步调 get_table_detail / search_assets 用的 id：
   *   - table → objects.id
   *   - metric → 字段 id
   */
  objectId: string;
  /** 物理表名（table）/ 指标 code（metric） */
  name: string;
  displayName: string;
  /** 业务域；空字符串表示未分类（过滤时对应 "(未分类)"） */
  domain: string;
  certified: boolean;
  /** 一句话描述，已截断 */
  description: string;
  /** 表：schema 名 */
  schemaName?: string;
  /** 指标：涉及的表（跨表指标有多张） */
  tableNames?: string[];
};

export type BrowseCatalogOutput = {
  /** 给 Agent 看的一句话结论（范围 / 数量 / 主要业务域 / 未分类提示） */
  hint: string;
  assetType: BrowseAssetType;
  filters: { datasourceId?: string; domain?: string; certifiedOnly: boolean };
  items: BrowseItem[];
  page: { offset: number; limit: number; total: number; hasMore: boolean };
  /** 数据地图：各业务域下的资产数（按数量降序）；includeDomains=false 时不返回 */
  domains?: { domain: string; count: number; certifiedCount: number }[];
  /**
   * 各资产的**总数**（不受 assetType / 过滤条件影响），让 Agent 不必为「这里有没有指标」再调一次。
   */
  totals: { tables: number; metrics: number };
  /** 命中这些数据源、但**不在访问范围**内的表数量（只给数量，不泄露表名） */
  inaccessibleTableCount?: number;
  /** 过滤条件拿不到结果时，下一步该怎么调 */
  nextStep?: string;
};

/**
 * 按类型收集出的候选资产：`domains` 是它的业务域**单值**（空串 = 未分类）。
 *
 * 曾经是数组：域由字段标签推导，一张表可同时属于多个域。那让
 * 「这个域有哪些表」无法回答，且域计数里同一张表被数多次。
 * 现在域是表级直接指定的（`objects.domainId`），一张表至多一个。
 */
type AssetRow = { item: BrowseItem; domains: string[] };

export async function browseCatalog(input: BrowseCatalogInput, ctx: ToolContext): Promise<BrowseCatalogOutput> {
  const assetType: BrowseAssetType = input.assetType ?? "table";
  const wantedDomain = input.domain?.trim() || undefined;
  const certifiedOnly = input.certifiedOnly === true;
  const offset = input.offset ?? 0;
  const limit = input.limit ?? DEFAULT_LIMIT;
  const includeDomains = input.includeDomains !== false;

  const scope = await loadVisibleScope(ctx, input.datasourceId);

  /** 指标与表共用同一份「表 → 业务域」，所以先算一次 */
  /** 表级业务域：读 objects.domainId（唯一来源，与 search_assets 同口径） */
  const domainOf = await domainByObject([...scope.visibleIds]);

  /**
   * 「本批可见表涉及的字段」只加载一次：它既是指标的来源，也是 totals.metrics 的来源。
   * 注意 loadFieldsOfTables 内部会为每张表递归解析派生字段的输入，
   * 每次调用都是 O(表 × 指标)，所以**不要**为了取总数再调一次。
   */
  const scopedFields = scope.visibleIds.size ? await loadFieldsOfTables([...scope.visibleIds]) : [];

  const collect =
    assetType === "table"
      ? Promise.resolve(tableAssets(scope, domainOf, certifiedOnly))
      : metricAssets(scope, domainOf, scopedFields, certifiedOnly);
  const [all, totals] = await Promise.all([collect, assetTotals(scope, scopedFields)]);

  /* ---------------------------------------------------------------- 过滤 + 业务域计数 */

  /** 数据地图按「范围内的资产」算，而不是「本页的资产」 */
  const matched = wantedDomain
    ? all.filter((x) => (x.domains.length ? x.domains.includes(wantedDomain) : wantedDomain === UNCLASSIFIED_DOMAIN))
    : all;

  const items = matched.slice(offset, offset + limit).map((x) => x.item);
  const inaccessible = scope.allObjects.filter((o) => o.missing === 0 && !scope.visibleIds.has(o.id)).length;

  const out: BrowseCatalogOutput = {
    hint: buildHint({
      assetType,
      wantedDomain,
      certifiedOnly,
      hasDatasource: Boolean(input.datasourceId),
      total: matched.length,
      offset,
      limit,
      domains: includeDomains ? countByDomain(matched) : undefined,
      inaccessible,
    }),
    assetType,
    filters: { datasourceId: input.datasourceId, domain: wantedDomain, certifiedOnly },
    items,
    page: { offset, limit, total: matched.length, hasMore: offset + items.length < matched.length },
    totals,
  };
  // includeDomains=false 时不返回该字段（省略 → undefined），与 totals 的「总是返回」区别开
  if (includeDomains) out.domains = countByDomain(matched);
  if (inaccessible > 0) out.inaccessibleTableCount = inaccessible;
  if (matched.length === 0) out.nextStep = nextStepFor(assetType, Boolean(wantedDomain), certifiedOnly, totals);
  return out;
}

/* ------------------------------------------------------------------ 表 */

function tableAssets(scope: VisibleScope, domainOf: Map<string, { name: string }>, certifiedOnly: boolean): AssetRow[] {
  return scope.visible
    .filter((o) => !certifiedOnly || o.certified === 1)
    .map((o) => {
      const d = domainOf.get(o.id);
      const list = d ? [d.name] : [];
      return {
        item: {
          objectId: o.id,
          name: o.name,
          displayName: o.displayName || o.name,
          domain: list[0] ?? "",
          certified: o.certified === 1,
          description: oneLine(o.description || o.comment),
          schemaName: o.schemaName,
        },
        domains: list,
      };
    })
    // 认证的排在前面：浏览时它们通常是「先看地图」该看的入口
    .sort((a, b) => Number(b.item.certified) - Number(a.item.certified) || a.item.name.localeCompare(b.item.name));
}

/* ------------------------------------------------------------------ 指标（派生字段） */

/** 可浏览 / 可计数的指标：派生字段、已启用、未废弃（与 search_assets 的召回口径一致） */
function isBrowsableMetric(f: Field): boolean {
  return f.kind === "derived" && f.enabled && f.derived?.status !== "deprecated";
}

/**
 * 指标是**派生字段**（docs/field-entity-design.md），不归属单张表：
 * 它落在哪个数据源 / 业务域，取决于它的输入最终落在哪些表上。
 *
 * 注意 resolveNativeInputs 的已知限制：派生字段的输入若指向另一个派生字段（父子指标），
 * 当前实现可能解析不到最底层原生字段。这里用**输入直接指向的字段**求涉及的表，
 * 与 `createDerivedField` 记录 involvedTables 的口径一致。
 */
async function metricAssets(
  scope: VisibleScope,
  domainOf: Map<string, { name: string }>,
  scopedFields: Field[],
  certifiedOnly: boolean,
): Promise<AssetRow[]> {
  const derived = scopedFields.filter((f) => isBrowsableMetric(f));
  if (derived.length === 0) return [];

  const inputIds = [...new Set(derived.flatMap((f) => (f.derived?.inputs ?? []).map((i) => i.fieldId)))];
  /** 输入字段 → 它所在的表 id（原生字段直接有 objectId） */
  const inputFields: Map<string, Field> = await loadFieldsByIds(inputIds);

  const rows: AssetRow[] = [];
  for (const f of derived) {
    if (!f.derived) continue;
    if (certifiedOnly && f.derived.status !== "certified") continue;

    const tableIds = new Set<string>();
    for (const inp of f.derived.inputs) {
      const src = inputFields.get(inp.fieldId);
      if (src?.objectId && scope.visibleIds.has(src.objectId)) tableIds.add(src.objectId);
    }
    if (tableIds.size === 0) continue; // 涉及的表都不可见：这个指标对你不可见

    const tableNames = [...tableIds].map((id) => scope.visibleById.get(id)?.name).filter((n): n is string => Boolean(n));
    /** 指标涉及的表可能分属不同域：取第一个（指标归属以它的主表为准），去重后仍是单值 */
    const dom = dedupe([...tableIds].map((id) => domainOf.get(id)?.name ?? "").filter(Boolean));

    rows.push({
      item: {
        objectId: f.id,
        name: f.derived.code || f.key,
        displayName: f.displayName || f.key,
        domain: dom[0] ?? "",
        certified: f.derived.status === "certified",
        description: oneLine(f.derived.description || f.comment),
        tableNames,
      },
      domains: dom,
    });
  }
  return rows.sort((a, b) => Number(b.item.certified) - Number(a.item.certified) || a.item.name.localeCompare(b.item.name));
}

/* ------------------------------------------------------------------ 计数 */

/** 按业务域计数：一张表可以属于多个域，各域各计一次；不属于任何域的计入 (未分类) */
function countByDomain(rows: AssetRow[]): { domain: string; count: number; certifiedCount: number }[] {
  const map = new Map<string, { count: number; certifiedCount: number }>();
  for (const { item, domains } of rows) {
    for (const d of domains.length ? domains : [UNCLASSIFIED_DOMAIN]) {
      const cur = map.get(d) ?? { count: 0, certifiedCount: 0 };
      cur.count++;
      if (item.certified) cur.certifiedCount++;
      map.set(d, cur);
    }
  }
  return [...map.entries()].map(([domain, c]) => ({ domain, ...c })).sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
}

/** 两类资产的可见总数（不受本页过滤条件影响） */
async function assetTotals(scope: VisibleScope, scopedFields: Field[]): Promise<BrowseCatalogOutput["totals"]> {
  return {
    tables: scope.visible.length,
    metrics: scopedFields.filter((f) => isBrowsableMetric(f)).length,
  };
}

/* ------------------------------------------------------------------ 辅助 */

/** 一句话描述：压掉换行、截断 */
function oneLine(text: string): string {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > DESCRIPTION_CHARS ? `${t.slice(0, DESCRIPTION_CHARS)}…` : t;
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)];
}

function assetLabel(assetType: BrowseAssetType): string {
  return assetType === "table" ? "张表" : assetType === "metric" ? "个指标" : "条术语";
}

function buildHint(a: {
  assetType: BrowseAssetType;
  wantedDomain?: string;
  certifiedOnly: boolean;
  hasDatasource: boolean;
  total: number;
  offset: number;
  limit: number;
  domains?: { domain: string; count: number }[];
  inaccessible: number;
}): string {
  const where = a.hasDatasource ? "当前数据源" : "全部可访问数据源";
  const filterBits: string[] = [];
  if (a.wantedDomain) filterBits.push(`业务域「${a.wantedDomain}」`);
  if (a.certifiedOnly) filterBits.push("仅已认证");
  const prefix = filterBits.length ? `${where}（${filterBits.join(" · ")}）` : where;

  const parts: string[] = [];
  if (a.total === 0) {
    parts.push(`${prefix}没有${assetLabel(a.assetType)}`);
  } else {
    const shown = Math.min(a.limit, Math.max(0, a.total - a.offset));
    parts.push(`${prefix}共 ${a.total} ${assetLabel(a.assetType)}，本页 ${shown} 条（offset ${a.offset}）`);
  }

  if (a.domains?.length) {
    const named = a.domains.filter((d) => d.domain !== UNCLASSIFIED_DOMAIN).slice(0, 3);
    if (named.length) parts.push(`主要业务域：${named.map((d) => `${d.domain} ${d.count}`).join("、")}`);
    const unclassified = a.domains.find((d) => d.domain === UNCLASSIFIED_DOMAIN);
    if (a.assetType === "table" && unclassified) {
      parts.push(
        `${unclassified.count} 张表没有业务域（字段未打标签，检索只能靠表名 / 字段名命中）；需要时取 domain="${UNCLASSIFIED_DOMAIN}" 查看`,
      );
    }
  }
  if (a.inaccessible > 0) parts.push(`另有 ${a.inaccessible} 张表不在你的访问范围内`);
  return parts.join("；");
}

function nextStepFor(
  assetType: BrowseAssetType,
  hasDomain: boolean,
  certifiedOnly: boolean,
  totals: BrowseCatalogOutput["totals"],
): string {
  if (assetType === "table") {
    if (hasDomain || certifiedOnly) return "去掉 domain / certifiedOnly 再看一次，或用 domains 字段选一个业务域";
    if (totals.tables === 0) return "当前账号在这个范围内没有可访问的表：先调 list_datasources 确认授权，或确认数据源已完成扫描";
    return 'assetType="metric" 看看库里有没有指标';
  }
  if (assetType === "metric") {
    if (hasDomain || certifiedOnly) return "去掉 domain / certifiedOnly 再试";
    return '库里暂时没有可用的指标：把业务概念交给 search_assets 找表，再用 get_table_detail 看字段';
  }
  return '术语库为空：可以直接从表与指标开始（assetType="table" / "metric"）';
}

export const browseCatalogTool = {
  name: "browse_catalog",
  description:
    "无关键词时的**全景浏览**：按资产类型 / 数据源 / 业务域 / 是否认证过滤并分页列出治理资产（表 / 指标 / 术语），" +
    "返回极轻量索引（objectId、名称、业务域、认证、一句话描述）和各业务域的资产计数。" +
    "适用于「系统里有哪些数据可以查」「销售域有哪些核心表」「有哪些已认证指标」这类问题；" +
    "**有明确业务概念时用 search_assets**（它按相关度召回，本工具不做语义匹配）。" +
    "本工具只返回轻量索引，不含字段与口径。",
  input: browseCatalogInput,
  handler: browseCatalog,
};
