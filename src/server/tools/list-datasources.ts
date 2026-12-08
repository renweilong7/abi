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
  if (wanted.length === 0) return { datasources: [] };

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
      .select({ id: objects.id, datasourceId: objects.datasourceId, schema: objects.schemaName, name: objects.name })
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
  for (const ds of wanted) {
    // 访问计划仍按数据源算（grant 是数据源维度的），但不再伴随额外的表查询
    const plan = await ctx.accessPlan(ds.id);
    const objs = objectsByDs.get(ds.id) ?? [];
    const accessible = objs.filter((o) => tableAllowed(plan, `${o.schema}.${o.name}`, o.name));
    const askable = accessible.filter((o) => recallIds.has(o.id));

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

  // 状态正常、表多的排在前面：Agent 通常优先问主数据源
  return {
    datasources: out.sort((a, b) => Number(b.status === "ok") - Number(a.status === "ok") || b.accessibleTableCount - a.accessibleTableCount),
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
