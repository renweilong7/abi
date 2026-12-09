/**
 * T1 · list_datasources
 *
 * 意图：Agent 感知环境 —— 当前用户被授权访问哪些数据源。
 *
 * 安全：只返回 grant（直接角色继承）放行的数据源，且**不返回任何连接配置**。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { loadRecallEnabledIds } from "./access-scope";
import { and, eq, inArray } from "drizzle-orm";
import { tableAllowed } from "@/server/policy/access";
import { domainByObject, loadDomains } from "@/server/govern/field-assets";
import type { Dialect } from "@/server/connectors";
import { ToolError, type ToolContext } from "./context";

export const listDatasourcesInput = z.object({
  /**
   * 按 SQL 方言过滤。**与输出里的 `dialect` 同一套取值**：
   * 模型从一次调用里看到 `dialect: "postgres"`，下次想只看 PG 库就传 `"postgres"`，
   * 不需要在「postgresql / postgres」两种写法之间换算。
   */
  dialect: z
    .enum(["clickhouse", "mysql", "postgres", "sqlite"])
    .optional()
    .describe("只看某种 SQL 方言的数据源（postgres / mysql / clickhouse / sqlite）；省略则返回全部"),
});

export type ListDatasourcesInput = z.infer<typeof listDatasourcesInput>;

export type ListDatasourcesOutput = {
  datasources: {
    id: string;
    name: string;
    /**
     * **SQL 方言**，也是这个数据源的种类 —— 模型写 SQL 时直接按它选标识符引号：
     *   postgres / sqlite → `"col"`；mysql / clickhouse → `` `col` ``
     *
     * 这里**没有** `type` 字段：`type`（postgresql）与 `dialect`（postgres）在四个数据源里
     * 3 个完全相同、只有 PG 差一个字母，同时给出只是同一个信息的两份抄写。
     * 对模型有用的是「写 SQL 用哪个方言」，所以只留这一个。
     * 需要连接类型时，`dialect` 反推即可（postgres → postgresql）。
     */
    dialect: Dialect;
    description: string;
    /**
     * 连接/扫描的健康状态。**注意它不表示元数据是否新鲜**：
     * 一次连接测试成功就会把它写回 `ok`，哪怕上一次扫描是失败的、表结构早已过期。
     * 判断新鲜度请看 `lastScanAt`。
     */
    status: "ok" | "error" | "unknown";
    /**
     * 上次**完整扫描完成**的时间（ISO 8601）。`null` = 从未扫描过。
     *
     * 这是判断「元数据可信度」的*原始事实*：表结构、字段、默认筛选都来自扫描，
     * 扫描越久远，它与你将要写出的 SQL 之间偏差可能越大。
     *
     * 这里只给时间、**不给 stale 结论**：阈值取决于用户在问什么——
     * 问「2024 年销售额」时 30 天没扫无所谓；问「今天新增多少」时就得提醒用户。
     * 只有模型知道上下文，所以由它判断。
     */
    lastScanAt: string | null;
    /**
     * 上次**连接测试**的时间（ISO 8601）。`null` = 从未测试过。
     *
     * 注意连接通 ≠ 元数据新：连得上只说明网络和凭据没问题。
     */
    lastTestedAt: string | null;
    /** 该用户在此数据源上**有数据授权**的表数量（不等于能用：还要看是否纳入问数） */
    accessibleTableCount: number;
    /**
     * **真正能用来回答问题**的表数量 = 有授权 ∩ 已纳入问数。
     *
     * 所有检索与执行工具都用这个集合（见 `access-scope.ts` 的「纳入问数」开关），
     * 所以它是 Agent 判断「这个数据源能不能问」时**唯一该看的数字**。
     *
     * 曾经的 `semanticTableCount` 与本字段赋的是同一个表达式、值恒等，已删除：
     * 两个一样的数字只会让 Agent 在「该信哪个」上浪费一次推理。
     */
    askableTableCount: number;
  }[];
  /**
   * **业务域地图**：当前用户能问的表分别落在哪些业务域，以及每个域涉及哪几个数据源。
   *
   * 存在的理由：`datasources` 回答「有哪些库」，但没有回答「这些库跟我要问的业务
   * 是什么关系」。≤30 个域时，把这层全景直接给模型，比让它拿关键词去撞检索准得多
   * ——这是「先看地图再挑表」。域数量很大时才有必要改成按需检索。
   *
   * 只统计**当前能问**的表（有授权 ∩ 纳入问数），所以这里出现的域都能直接往下查。
   * 未归类的表不计入任何域（见 `unclassifiedTableCount`）。
   */
  domains: {
    domainId: string;
    key: string;
    name: string;
    /**
     * 域说明。**边界信息就在这句里**（「负责…；【不含】…」）。
     * 模型判断一个问题是否落在本域时主要靠它——同名的域没有说明几乎不可用。
     */
    description: string;
    /** 核心业务实体，如 ["退货单", "退款金额", "退货率"] */
    coreEntities: string[];
    /** 这个域的表分布在哪些数据源上（跨库时会有多条） */
    datasources: { datasourceId: string; datasourceName: string; accessibleTableCount: number }[];
  }[];
  /** 能问、但没有归属任何域的表数量。非 0 说明治理还没做完，模型应把它当兜底检索范围 */
  unclassifiedTableCount: number;
};

export async function listDatasources(
  input: ListDatasourcesInput,
  ctx: ToolContext,
): Promise<ListDatasourcesOutput> {
  const rows = await db.select().from(datasources);
  const wanted = input.dialect
    ? rows.filter((d) => {
        // 未知 type 在这里会抛错（见 dialectOf），而不是被静默当成某个方言
        try {
          return dialectOf(d.type) === input.dialect;
        } catch {
          return false;
        }
      })
    : rows;
  if (wanted.length === 0) return { datasources: [], domains: [], unclassifiedTableCount: 0 };

  /**
   * 一次取回全部数据源的 objects，再在内存里按 `datasourceId` 分组。
   *
   * 之前是「每个数据源查一次 objects + 一次 semantic_tables」的串行循环，
   * N 个数据源就是 3N 次往返（`accessPlan` 的缓存按数据源 key 存，
   * 对「每个源只算一次」的本工具等于没有缓存）。这里收敛成常数次。
   */
  const wantedIds = wanted.map((d) => d.id);
  const [allObjects, recallIds] = await Promise.all([
    db
      .select({
        id: objects.id,
        datasourceId: objects.datasourceId,
        schema: objects.schemaName,
        name: objects.name,
      })
      .from(objects)
      .where(and(inArray(objects.datasourceId, wantedIds), eq(objects.missing, 0))),
    loadRecallEnabledIds(wantedIds),
  ]);

  const objectsByDs = new Map<string, typeof allObjects>();
  for (const o of allObjects) {
    const list = objectsByDs.get(o.datasourceId);
    if (list) list.push(o);
    else objectsByDs.set(o.datasourceId, [o]);
  }

  const out: ListDatasourcesOutput["datasources"] = [];
  /**
   * 域聚合：domainId → datasourceId → 能问的表数。
   *
   * 在主循环里顺手收集，**不再单独跑一遍**：`ctx.accessPlan` 虽然有进程内缓存，
   * 但重复过滤全部 objects 是实打实的浪费（表多时是 O(N) 的两次遍历）。
   */
  const domainAgg = new Map<string, Map<string, number>>();
  let unclassified = 0;
  /** 能问的表（objectId + 所属数据源），循环结束后统一解析域归属 */
  const askableObjs: { objectId: string; datasourceId: string }[] = [];

  for (const ds of wanted) {
    // 访问计划仍按数据源算（grant 是数据源维度的），但不再伴随额外的表查询
    const plan = await ctx.accessPlan(ds.id);
    const objs = objectsByDs.get(ds.id) ?? [];
    const accessible = objs.filter((o) => tableAllowed(plan, `${o.schema}.${o.name}`, o.name));
    const askable = accessible.filter((o) => recallIds.has(o.id));

    // 收集能问的表，循环结束后统一解析域（需要用到数据源级默认域的继承）
    for (const o of askable) askableObjs.push({ objectId: o.id, datasourceId: ds.id });

    /**
     * **列表里出现的库，必须真的能问。**
     *
     * 唯一的例外是平台管理员 + 这个库里一张表都没有：那说明数据源刚建好、还没扫描，
     * 让管理员（以及以此为环境的 Agent）感知「库存在，只是还没有表」。
     *
     * 注意这里用 `askable` 而不是 `accessible` 判断：一张表即使有授权，只要没纳入问数，
     * 检索和执行都会拒绝它——列出来只会让 Agent 去猜「为什么问了没结果」。
     */
    const emptyForAdmin = plan.unrestricted && objs.length === 0;
    if (askable.length === 0 && !emptyForAdmin) continue;

    out.push({
      id: ds.id,
      name: ds.name,
      dialect: dialectOf(ds.type),
      description: ds.description,
      status: (ds.status as "ok" | "error" | "unknown") ?? "unknown",
      lastScanAt: toIso(ds.lastScanAt),
      lastTestedAt: toIso(ds.lastTestedAt),
      accessibleTableCount: accessible.length,
      askableTableCount: askable.length,
    });
  }

  /**
   * 域地图：只统计**能问**的表（有授权 ∩ 纳入问数）。
   *
   * 口径必须和 `datasources[].askableTableCount` 一致：地图里出现的域都应能直接往下查，
   * 否则模型会按地图去找一个实际上查不到的域。所以这里复用上面已经算好的 `askable`。
   */
  const dsNameById = new Map(wanted.map((d) => [d.id, d.name]));

  /**
   * 解析每张能问表的**生效域**（显式指定优先，否则跟随数据源默认域）。
   *
   * 必须走 `domainByObject` 而不是直接读 `objects.domainId`：
   * 继承是动态的——表没单独指定时，它的域取决于所属数据源当前配的默认域。
   * 这里读 objects.domainId 会漏掉整库继承，域地图会是空的。
   */
  const effectiveDomain = await domainByObject(askableObjs.map((o) => o.objectId));
  for (const { objectId, datasourceId } of askableObjs) {
    const d = effectiveDomain.get(objectId);
    if (!d) {
      unclassified++;
      continue;
    }
    const perDs = domainAgg.get(d.id) ?? new Map<string, number>();
    perDs.set(datasourceId, (perDs.get(datasourceId) ?? 0) + 1);
    domainAgg.set(d.id, perDs);
  }

  /** 只列有表可问的域：空域对模型没有导航价值，只会占上下文 */
  const domainById = new Map((await loadDomains()).map((d) => [d.id, d]));
  const domainsOut = [...domainAgg.entries()]
    .map(([domainId, perDs]) => {
      const d = domainById.get(domainId);
      if (!d) return null; // 指向已删的域：当作未归类处理，不列出
      return {
        domainId: d.id,
        key: d.key,
        name: d.name,
        description: d.description,
        coreEntities: d.coreEntities,
        datasources: [...perDs.entries()]
          .map(([id, n]) => ({ datasourceId: id, datasourceName: dsNameById.get(id) ?? "", accessibleTableCount: n }))
          .sort((a, b) => b.accessibleTableCount - a.accessibleTableCount),
      };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x))
    // 表多的域排前面：Agent 通常从覆盖面大的域开始找
    .sort((a, b) => {
      const sum = (x: typeof a) => x.datasources.reduce((s, y) => s + y.accessibleTableCount, 0);
      return sum(b) - sum(a);
    });

  /**
   * 排序：**有可问表的库在前**，其次状态正常、表多。
   *
   * 「有表可问」必须排在连接状态前面：现在默认没有预选库，模型看到的第一屏就是这张表。
   * 一个连得上但一张表都问不了的库（典型：还没扫描 / 没授权）排在前面，
   * 会把它引向一个注定查不到东西的库 —— 这正是「零可问表的库不出现」那条规则要防的事，
   * 而管理员 + 空库这个例外仍然会出现（用来感知「库存在，只是还没有表」）。
   */
  return {
    datasources: out.sort(
      (a, b) =>
        Number(b.askableTableCount > 0) - Number(a.askableTableCount > 0) ||
        Number(b.status === "ok") - Number(a.status === "ok") ||
        b.accessibleTableCount - a.accessibleTableCount,
    ),
    domains: domainsOut,
    unclassifiedTableCount: unclassified,
  };
}

/**
 * 秒级 Unix 时间戳 → ISO 8601 字符串；空值保持 `null`。
 *
 * 库里存的是**秒**（`unixepoch()`），`new Date(sec)` 会被当成毫秒，必须先乘 1000。
 * 与 `list-query-runs.ts` 的时间格式保持一致。
 */
function toIso(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

/**
 * 数据源类型 → SQL 方言。
 *
 * 未知类型**抛错**而不是兜底成 `sqlite`：静默兜底会让模型按 sqlite 的引号规则写 SQL
 * （`"col"`），在 MySQL/ClickHouse 上直接报错，而且错误离真正的原因很远。
 * 正常路径进不来——`datasources.type` 的写入端要求枚举；真到这里说明库里有脏数据，
 * 应当暴露而不是猜。
 */
function dialectOf(type: string): Dialect {
  if (type === "clickhouse") return "clickhouse";
  if (type === "mysql") return "mysql";
  if (type === "postgresql") return "postgres";
  if (type === "sqlite") return "sqlite";
  throw new ToolError(`数据源类型 ${type} 不受支持`, "internal", [
    "数据源配置里的 type 只允许 clickhouse / mysql / postgresql / sqlite",
    "请联系管理员检查数据源配置",
  ]);
}

export const listDatasourcesTool = {
  name: "list_datasources",
  description:
    "列出当前用户**现在能问**的数据源（含类型、方言、可问表数量），用于确认能查哪些库、用哪个 datasourceId。" +
    "返回的每个数据源都至少有一张可检索、可执行的表：出现在列表里就说明能直接往下问，不必再确认。" +
    "当你不确定该用哪个 datasourceId，或需要先看整体有哪些库时调用它；已经明确知道目标数据源时不必先调用。" +
    "不会返回连接配置或任何凭证。",
  input: listDatasourcesInput,
  handler: listDatasources,
};
