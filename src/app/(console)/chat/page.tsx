import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { datasources, objects } from "@/server/db/schema";
import { loadRecallableDefinitions } from "@/server/govern/business-definitions";
import { loadDomains, domainByObject } from "@/server/govern/field-assets";
import { eq } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { accessPlanFor, tableAllowed } from "@/server/policy/access";
import { loadRecallEnabledIds } from "@/server/tools/access-scope";
import { hasUsableModel } from "@/server/agent/turns";
import { ChatWorkspace } from "./chat-workspace";
import type { TaskScope } from "./chat-types";

export const dynamic = "force-dynamic";

/**
 * 智能问数（会话式）
 *
 * **不存在「提问前选数据源」这一步**：默认在当前用户全部可问范围内提问，
 * 由 Agent 按业务域和问题内容自己定位表与库。所以这里准备的不是「当前选中的库」，
 * 而是三样东西：
 *   1. 范围筛选的候选（哪些库 / 哪些域有**可问**的表）
 *   2. 能不能问（一张可问的表都没有时，输入框直接禁用并说明原因）
 *   3. 示例问题（来自真实存在的资产）
 *
 * 服务端准备数据，执行由 `/api/conversations/turn` 的 SSE 完成，页面本身不跑 Agent。
 *
 * **两种模式**（docs/ai-governance-design.md §2）：`?mode=govern` 进入资产治理。
 * 服务端只决定「治理模式是否可见 / 初始是什么模式」，模式切换本身在前端工作区里做
 * （切换要清空会话、换会话列表，属于交互状态，不必让整页重载）。
 */
export default async function ChatPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; ds?: string; domain?: string; c?: string; mode?: string; domainName?: string }>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "ask:use")) redirect("/");

  const { q, ds, domain, c, mode, domainName } = await searchParams;
  /**
   * 治理模式只对 `catalog:write` 可见（验收标准 1）。
   *
   * 注意这里**不 redirect**：一个没有写权限的用户拿着别人分享的 `?mode=govern` 链接进来，
   * 看到的应当是一个正常的问数页，而不是 403 或空白页 —— 治理模式对他来说根本不存在。
   */
  const canGovern = can(user, "catalog:write") || can(user, "metric:write");
  const dsRows = await db.select().from(datasources);
  const allObjects = await db.select({ id: objects.id, datasourceId: objects.datasourceId, schemaName: objects.schemaName, name: objects.name }).from(objects).where(eq(objects.missing, 0));

  /**
   * 能问的表 = 有授权 ∩ 纳入问数（与 `tools/access-scope.ts` 同口径）。
   *
   * 范围筛选里列出来的库 / 域都必须至少有一张能问的表：列一个选了也查不到东西的库，
   * 等于让用户把范围收窄到一个死胡同。
   */
  const recallIds = await loadRecallEnabledIds(dsRows.map((d) => d.id));
  const askableByDs = new Map<string, number>();
  const askableIds: string[] = [];
  for (const d of dsRows) {
    const plan = await accessPlanFor(user, d.id, { datasourceDefaultScopeId: d.defaultScopeId });
    const n = allObjects.filter(
      (o) => o.datasourceId === d.id && recallIds.has(o.id) && tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name),
    );
    askableByDs.set(d.id, n.length);
    for (const o of n) askableIds.push(o.id);
  }

  const scopeSources = dsRows
    .filter((d) => (askableByDs.get(d.id) ?? 0) > 0)
    .map((d) => ({ id: d.id, name: d.name, type: d.type, tables: askableByDs.get(d.id) ?? 0 }));

  /** 域候选：只列至少有一张能问的表的域（未归类的表算进「全部可问范围」，不单列成一个域） */
  const domMap = await domainByObject(askableIds);
  const domCount = new Map<string, number>();
  for (const d of domMap.values()) domCount.set(d.key, (domCount.get(d.key) ?? 0) + 1);
  const scopeDomains = (await loadDomains(false))
    .filter((d) => (domCount.get(d.key) ?? 0) > 0)
    .map((d) => ({ key: d.key, name: d.name, tables: domCount.get(d.key) ?? 0 }))
    .sort((a, b) => b.tables - a.tables);

  /** URL 带入的初始范围（数据源页「就这个库提问」用；不合法就当没带） */
  const initialScope: TaskScope = {};
  const dsRow = ds ? scopeSources.find((s) => s.id === ds) : undefined;
  if (dsRow) {
    initialScope.datasourceId = dsRow.id;
    initialScope.datasourceName = dsRow.name;
  }
  if (domain && scopeDomains.some((d) => d.key === domain)) initialScope.domain = domain;

  return (
    <ChatWorkspace
      scopeSources={scopeSources}
      scopeDomains={scopeDomains}
      askableTables={askableIds.length}
      hasModel={await hasUsableModel()}
      canManageModel={can(user, "model:write")}
      samples={await buildSamples(initialScope.datasourceId ?? scopeSources[0]?.id ?? "", askableIds)}
      governSamples={buildGovernSamples(domainName ?? "")}
      initialQuestion={q ?? ""}
      initialScope={initialScope}
      initialConversationId={c}
      canGovern={canGovern}
      initialMode={canGovern && mode === "govern" ? "govern" : "ask"}
    />
  );
}

/**
 * 示例问题：来自**真实存在的资产**。
 *
 * 拿不到可召回的业务口径就不硬编「订单量 / 销售额」——那个库里没有，点进去只会得到「找不到」。
 * 表级示例按范围挑：用户带了库就在那个库里挑，否则在全部可问表里挑——
 * 不设范围时给一个「只在某个库才有」的表反而会让 Agent 去猜别的库。
 */
async function buildSamples(datasourceId: string, askableIds: string[]): Promise<{ q: string; tag: string }[]> {
  const out: { q: string; tag: string }[] = [];
  /**
   * 取**已认证**的业务口径做示例：认证过的口径是有人核对过含义的，
   * 拿它出题不会像草稿那样把模型引到一个还没定下来的说法上。
   */
  const certifiedDefinitions = (await loadRecallableDefinitions()).filter((d) => d.status === "certified").slice(0, 20);
  for (const d of certifiedDefinitions.slice(0, 2)) {
    out.push({ q: `${d.name}按业务维度分组对比，标出排名前 10`, tag: "业务口径" });
  }

  const askable = new Set(askableIds);
  const scoped = datasourceId
    ? await db.select().from(objects).where(eq(objects.datasourceId, datasourceId)).limit(200)
    : await db.select().from(objects).limit(200);
  const rows = scoped.filter((t) => askable.has(t.id)).slice(0, 60);
  const table = rows.find((t) => t.certified === 1) ?? rows[0];
  if (table) {
    out.push({ q: `${table.name} 这张表有多少行？`, tag: "探查" });
    out.push({ q: `${table.name} 有哪些字段、分别是什么含义？`, tag: "结构" });
  }
  if (rows.length > 0) {
    const big = [...rows].sort((a, b) => (b.rowCount ?? 0) - (a.rowCount ?? 0))[0];
    out.push({
      q: datasourceId ? `这个数据源里有哪些表，规模如何？重点看看 ${big.name} 的分布` : `这些数据里有哪些表，规模如何？重点看看 ${big.name} 的分布`,
      tag: "画像",
    });
  }
  return out.slice(0, 5);
}

/**
 * 治理模式的示例问题。
 *
 * 与问数示例的取向不同：这里示范的是**治理任务的写法**（说要达到什么状态），
 * 而不是覆盖所有能力。四个方向对应设计文档里的两类高频场景：
 * 语义归纳（补域说明 / 补表描述）与跨表批量配置（按库停用技术列、整理未归类表）。
 *
 * 从 `/domains` 跳进来时带上域名（`?domainName=`），把示例换成「这次点进来的那个域」，
 * 用户不必再手打一遍域名 —— 快捷入口的价值就在于省掉这一步。
 */
function buildGovernSamples(domainName: string): { q: string; tag: string }[] {
  if (domainName) {
    return [
      { q: `帮我完善「${domainName}」业务域的描述和核心实体`, tag: "语义归纳" },
      { q: `检查「${domainName}」域下的表是否都归类正确，把明显不属于它的表列出来`, tag: "归类核对" },
      { q: `看看「${domainName}」域里哪些表还没写业务说明`, tag: "补全描述" },
    ];
  }
  return [
    { q: "帮我完善「公有数据」业务域的描述和核心实体", tag: "语义归纳" },
    { q: "把某个库下所有表的 create_user 和 create_time 字段取消问数召回", tag: "批量配置" },
    { q: "看看还有哪些表没有归属业务域", tag: "归类核对" },
    { q: "检查哪些业务域还没有写说明", tag: "补全描述" },
  ];
}
