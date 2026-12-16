/**
 * L1 单元评测 · 工具层（无需 LLM 即可运行）
 *
 *   npx tsx scripts/test-tools.ts
 *
 * 覆盖：
 *   - registry：Zod → JSON Schema（MCP 描述）、参数校验、未知入参不越界
 *   - 工具定义完整性：8 个工具齐全、描述不为空、入参 schema 可转 JSON Schema
 *   - search_assets 的 L1 recall：给定 query，期望表出现在 TopK 的命中率（需要库里有数据才有意义）
 *   - browse_catalog：无关键词冷启动（过滤 / 分页 / 业务域计数 / 越权不外泄），是 search_assets 的**浏览模态**
 *   - execute_sql 前置管线：中文别名、方言引号、禁止 DDL、空表清单拒绝
 *   - 结果表台账：runId 归属校验（别人的结果一律 not_found）
 *
 * 说明：涉及数据库的用例在库为空时自动跳过（打印 SKIP），不把「没数据」当成失败。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEMP_DB_SCRIPT } from "./fixtures/browse-catalog-tempdb";
import { SEARCH_FIXTURE_SCRIPT } from "./fixtures/search-assets-tempdb";
import { dropSchema, resetSchema } from "./test-db";
import { client, db } from "../src/server/db";
import { datasources, fieldTags, objects, userRoles, users } from "../src/server/db/schema";
import { loadAllColumns } from "../src/server/fields/read";
import { loadRecallEnabledIds } from "../src/server/tools/access-scope";
import { and, eq } from "drizzle-orm";
import { ALL_TOOLS, describeTools, getToolDef, runTool, toolNames, zodToJsonSchema } from "../src/server/tools/registry";
import { buildToolContext } from "../src/server/tools/context-builder";
import { listDatasourcesInput } from "../src/server/tools/list-datasources";
import { searchAssetsInput, normalizeTerm, matchKeywordToTerm, idf } from "../src/server/tools/search-assets";
import { browseCatalogInput, UNCLASSIFIED_DOMAIN } from "../src/server/tools/browse-catalog";
import { executeSqlInput } from "../src/server/tools/execute-sql";
import { resolveRunMeta } from "../src/server/tools/result-runs";
import { truncateRows } from "../src/server/connectors";
import { initializeResult } from "../src/server/mcp/server";
import { fixChineseIdentifiers } from "../src/server/sql/fixup";
import { guardSql } from "../src/server/sql/guard";
import type { SessionUser } from "../src/server/auth";

let passed = 0;
let failed = 0;
let skipped = 0;

/** browse_catalog 的返回形状（只测用到的字段；避免脚本里维护第三份类型） */
type BrowseOut = {
  hint: string;
  assetType: "table";
  items: { objectId: string; name: string; certified: boolean; columns?: unknown; defaultFilter?: unknown }[];
  page: { offset: number; limit: number; total: number; hasMore: boolean };
  domains?: { domain: string; count: number; certifiedCount: number }[];
  totals: { tables: number };
  inaccessibleTableCount?: number;
  nextStep?: string;
};

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

function skip(name: string, why: string) {
  skipped++;
  console.log(`  ⊘ ${name}（跳过：${why}）`);
}

const EXPECTED_TOOLS = [
  "list_datasources",
  "search_assets",
  "browse_catalog",
  "get_table_detail",
  "get_table_relations",
  "execute_sql",
  "export_data",
  "list_query_runs",
];

/* ================================================================== 注册器 */

console.log("\n[工具注册器]");

await test("9 个工具全部注册，名称与设计文档一致", () => {
  assert.deepEqual(toolNames().sort(), [...EXPECTED_TOOLS].sort());
});

await test("MCP 只暴露数据治理工具：不含 ask_user（外部 Agent 自带提问能力）", () => {
  // ask_user 只给 ABI 内置 Agent 用（见 server/agent/ask-user.ts）。
  // 若哪天有人把它塞进 ALL_TOOLS，外部 Agent（Codex / Claude Code）里会出现两个「问用户」工具。
  assert.ok(!toolNames().includes("ask_user"), "ask_user 不能出现在 MCP 工具表里");
  assert.ok(!describeTools().some((t) => t.name === "ask_user"));
});

await test("每个工具都有非空描述（模型靠它决定调不调）", () => {
  for (const t of ALL_TOOLS) {
    assert.ok(t.description.length > 30, `${t.name} 的描述太短`);
  }
});

/**
 * 防回归：工具编排交给模型，别又在给模型看的文案里写回固定流程。
 * 硬约束（如「必须带上默认筛选」「不要越权」）允许保留 —— 这里只禁「跨工具的顺序规定」。
 */
const ORDERING_PHRASES = ["第一步", "推荐顺序", "必须先调用", "之前必须调用", "必须再用", "然后再用", "按以下顺序"];

await test("MCP instructions 不规定调用顺序，只声明事实与边界", () => {
  const { instructions } = initializeResult({ protocolVersion: "2025-06-18" }) as { instructions: string };
  for (const p of ORDERING_PHRASES) {
    assert.ok(!instructions.includes(p), `instructions 里仍规定顺序：「${p}」`);
  }
  // 必须保留的两条绝对边界
  assert.ok(instructions.includes("数据权限"), "instructions 应说明权限自动套用");
  assert.ok(instructions.includes("execute_sql"), "instructions 应指明 SQL 执行入口");
  // 明确把编排权交给模型
  assert.ok(instructions.includes("自行规划"), "instructions 应把调用顺序交还给模型");
});

await test("工具描述里不夹带跨工具的顺序规定", () => {
  for (const t of ALL_TOOLS) {
    for (const p of ORDERING_PHRASES) {
      assert.ok(!t.description.includes(p), `${t.name} 的描述里仍规定顺序：「${p}」`);
    }
  }
});

await test("每个工具的入参都能转成 JSON Schema 对象", () => {
  for (const d of describeTools()) {
    assert.equal(d.inputSchema.type, "object", d.name);
    assert.ok(d.inputSchema.properties, `${d.name} 没有 properties`);
  }
});

await test("JSON Schema 带上字段说明与必填约束", () => {
  const s = zodToJsonSchema(searchAssetsInput) as Record<string, unknown>;
  /**
   * search_assets 的「至少一个关键词」是**运行时 refine**，刻意不写进 JSON Schema 的 required：
   * required 会改变模型行为（它会把 keywords 当必填并开始硬拆词）。
   */
  assert.equal(s.required, undefined, "search_assets 不应有静态 required（至少一个词条由 refine 保证）");
  const props = s.properties as Record<string, { description?: string }>;
  for (const key of ["keywords", "domains", "datasourceIds", "topK"]) {
    assert.ok(props[key], `缺少入参 ${key}`);
  }
  // 旧参数已移除：不应再出现在对外 schema 里
  for (const legacy of ["query", "datasourceId"]) {
    assert.equal(props[legacy], undefined, `旧参数 ${legacy} 不应出现在 schema 中`);
  }
  assert.ok(props.keywords.description && props.keywords.description.length > 3, "keywords 必须有说明（模型靠它决定怎么传）");
  // 不给关键词时报错
  const bad = searchAssetsInput.safeParse({});
  assert.equal(bad.success, false, "不给 keywords 必须被拒");
});

await test("browse_catalog 是「无关键词」的浏览入口：除 assetType 外全部可选", () => {
  const s = zodToJsonSchema(browseCatalogInput) as Record<string, unknown>;
  // 冷启动时 Agent 可能什么都不传：没有 required 才允许这样调
  assert.equal(s.required, undefined);
  const props = s.properties as Record<string, { description?: string; enum?: string[] }>;
  assert.deepEqual(props.assetType.enum, ["table"], "browse_catalog 只浏览表：业务口径没有归属表，不在这里浏览");
  for (const key of ["domain", "certifiedOnly", "offset", "limit", "datasourceId"]) {
    assert.ok(props[key], `缺少入参 ${key}`);
  }
  assert.ok(props.domain.description?.includes(UNCLASSIFIED_DOMAIN), "domain 的说明应告诉 Agent 如何只看未分类");
  // 分页参数有上界：防止一次把整库拉回来
  assert.equal(browseCatalogInput.safeParse({ limit: 201 }).success, false);
  assert.equal(browseCatalogInput.safeParse({ offset: -1 }).success, false);
  assert.equal(browseCatalogInput.safeParse({ assetType: "column" }).success, false);
});

await test("参数校验失败返回 invalid_input，而不是抛异常", async () => {
  const ctx = fakeContext();
  const { result } = await runTool(getToolDef("get_table_detail")!, { datasourceId: "x" }, ctx);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "invalid_input");
});

await test("未知工具名返回 undefined（MCP 层转 -32602）", () => {
  assert.equal(getToolDef("does_not_exist"), undefined);
});

await test("审计回调在成功与失败时都被调用一次", async () => {
  const entries: string[] = [];
  const ctx = fakeContext((e) => entries.push(`${e.tool}:${e.status}`));
  await runTool(getToolDef("list_datasources")!, {}, ctx);
  await runTool(getToolDef("get_table_detail")!, {}, ctx);
  assert.equal(entries.length, 2);
  assert.ok(entries.some((e) => e.endsWith(":error")), "校验失败也要留审计");
});

/* ================================================================== 前置安全 */

console.log("\n[execute_sql 前置管线]");

await test("中文别名按方言加引号（S2 修复）", () => {
  assert.equal(fixChineseIdentifiers("SELECT a AS 时点 FROM t", "mysql").sql, "SELECT a AS `时点` FROM t");
  assert.equal(fixChineseIdentifiers("SELECT a AS 时点 FROM t", "postgres").sql, 'SELECT a AS "时点" FROM t');
});

await test("闸门拒绝 DDL / 多语句 / 系统库", () => {
  const allowed = [{ schema: "main", name: "t" }];
  assert.equal(guardSql("DROP TABLE t", "sqlite", { allowedTables: allowed }).ok, false);
  assert.equal(guardSql("SELECT 1 FROM t; DELETE FROM t", "sqlite", { allowedTables: allowed }).ok, false);
  assert.equal(guardSql("SELECT * FROM pg_catalog.pg_tables", "postgres", { allowedTables: allowed }).ok, false);
});

await test("闸门自动补 LIMIT（探针 = maxRows + 1）且尊重已有 LIMIT", () => {
  const allowed = [{ schema: "main", name: "t" }];
  const r1 = guardSql("SELECT * FROM t", "sqlite", { allowedTables: allowed }, 200);
  assert.equal(r1.ok, true);
  // 补的是 maxRows + 1：多取的一行让 execute_sql 能判定「原库还有更多」（见 guard.ts 注释）
  if (r1.ok) assert.match(r1.sql, /LIMIT 201$/);
  const r2 = guardSql("SELECT * FROM t LIMIT 7", "sqlite", { allowedTables: allowed }, 200);
  assert.equal(r2.ok, true);
  if (r2.ok) assert.doesNotMatch(r2.sql, /LIMIT 200/);
});

await test("入参上限被 schema 收紧（maxRows 最大 1000：中间结果要物化成 PG 表）", () => {
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", maxRows: 1001 }).success, false);
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", maxRows: 1000 }).success, true);
});

await test("多余入参被 .strict() 拒绝（模型写错参数名要立刻报错）", () => {
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", saveAs: "step1" }).success, false);
});

await test("业务口径不参与 SQL 改写：执行期没有任何名称替换路径（§2.3 / §7 场景 7）", async () => {
  /**
   * 钉的是「删掉」这件事本身，而不是某个函数的行为：只要 `execute_sql` 里重新出现
   * 按名称展开 / 替换的调用，这条用例就失败。
   *
   * 为什么必须有人守：旧实现 `expandDerivedFields()` 会在闸门之前把 SQL 里的口径名
   * 替换成编译后的表达式，于是模型永远看不到自己写的 SQL 实际变成了什么；
   * 且列名与口径名相同时会被静默改写成完全不同含义的表达式。
   */
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(join(import.meta.dirname, "../src/server/tools/execute-sql.ts"), "utf8");
  const code = src
    .split("\n")
    .filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//") && !line.trim().startsWith("/*"))
    .join("\n");
  for (const banned of ["expandDerivedFields", "compileDerived", "isDerivedName", "derivedFields"]) {
    assert.ok(!code.includes(banned), `execute_sql 里不应再出现 ${banned}：口径是语义依据，不是 SQL 语法`);
  }
  // 编译 / 展开模块本身也必须已经删除
  await assert.rejects(readFile(join(import.meta.dirname, "../src/server/fields/expand.ts"), "utf8"), /ENOENT/);
});

await test("label 是纯展示字段，可传可不传", () => {
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", label: "华东区VIP客户订单" }).success, true);
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", label: "x".repeat(129) }).success, false);
});

console.log("\n[驱动 maxRows 硬上界（roadmap X1）]");

const mkRows = (n: number) => Array.from({ length: n }, (_, i) => ({ i }));

test("truncateRows：超过 maxRows 时截断并标记 truncated", () => {
  const r = truncateRows([], mkRows(101), Date.now(), 100);
  assert.equal(r.rows.length, 100);
  assert.equal(r.truncated, true);
});

test("truncateRows：恰好等于 maxRows 不算截断", () => {
  const r = truncateRows([], mkRows(100), Date.now(), 100);
  assert.equal(r.rows.length, 100);
  assert.equal(r.truncated, undefined);
});

test("truncateRows：未传 maxRows 时全量返回、不标截断", () => {
  const r = truncateRows([], mkRows(5000), Date.now(), undefined);
  assert.equal(r.rows.length, 5000);
  assert.equal(r.truncated, undefined);
});

test("truncateRows：maxRows<=0 视作不限", () => {
  const r = truncateRows([], mkRows(10), Date.now(), 0);
  assert.equal(r.rows.length, 10);
  assert.equal(r.truncated, undefined);
});

console.log("\n[结果表台账：runId 归属与过期]");

await test("别人的 runId 一律当「不存在」（不泄露存在性）", async () => {
  const r = await resolveRunMeta("run_notmine123", "u_no_such_user");
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "not_found");
});

await test("未知 runId 返回 not_found", async () => {
  const r = await resolveRunMeta("run_missing0001", "u1");
  assert.equal(r.ok, false);
});

/* ================================================================== 真实数据（可选） */

console.log("\n[真实数据：search_assets recall / get_table_detail 完整性]");

const ds = (await db.select().from(datasources).limit(1))[0];
const admin = (await db.select().from(users).where(eq(users.isAdmin, 1)).limit(1))[0];
const objectCount = ds ? (await db.select({ id: objects.id }).from(objects).where(eq(objects.datasourceId, ds.id)).limit(1)).length : 0;

/**
 * 空库（或只有结构没有数据的新库）下这两段必须整体跳过。
 *
 * 注意 `skip()` 只记账、**不中止当前作用域**，所以下面每个 `await test(...)` 里都还要自己判空；
 * 这里先把判定算成一个常量，避免 `ds.id` 在空库上直接 TypeError（那会让整个评测进程崩掉，
 * 后面的纯函数用例一条都跑不到）。
 */
const hasRealData = Boolean(ds && admin && objectCount > 0);
if (!hasRealData) {
  skip("search_assets recall", "库里没有数据源 / 管理员 / 表");
  skip("get_table_detail 完整性", "库里没有数据源 / 管理员 / 表");
  skip("browse_catalog 数据地图与分页", "库里没有数据源 / 管理员 / 表");
} else {
  const user: SessionUser = { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, roleIds: [], permissions: [] };
  const ctx = await buildToolContext(user, { origin: "eval", enableAudit: false });

  /**
   * 取一张真实表做样本。**必须已纳入问数召回**：未纳入的表不参与任何工具，
   * 拿它做样本只会得到 not_found（见 access-scope.ts 的「纳入问数」开关）。
   */
  const recallIds = await loadRecallEnabledIds([ds.id]);
  const sample = (await db.select().from(objects).where(eq(objects.datasourceId, ds.id)).limit(50)).find(
    (o) => o.name && recallIds.has(o.id),
  );
  if (!sample) {
    skip("search_assets recall", "没有可用的样本表");
  } else {
    await test("search_assets：用表名检索时该表出现在 TopK（self-recall）", async () => {
      const { result } = await runTool(getToolDef("search_assets")!, { keywords: [sample.name], datasourceIds: [ds.id], topK: 10 }, ctx);
      assert.equal(result.ok, true, !result.ok ? result.error.message : "");
      if (result.ok) {
        const names = (result.data as { tables: { name: string }[] }).tables.map((t) => t.name);
        assert.ok(names.includes(sample.name), `TopK=${names.join(",")} 里没有 ${sample.name}`);
      }
    });

    /**
     * 回归：标签命中必须留下 matchReasons。
     *
     * 旧实现里 `if (kind === "tag") { tagBonus += w; continue; }` 只加分不记原因，
     * 于是「边界信息」这类靠标签召回的列：列分 0.4 是真的，`matchReasons` 却是空数组。
     * 模型看到「有分数、没理由」的列，就说不清这些列为什么相关 —— 结果是它只拉了表名字面更像的联络线，
     * 漏掉同样是边界的「新能源出力预测」。
     */
    await test("search_assets：标签命中的列必须在 matchReasons 里给出理由（不能只加分不留证据）", async () => {
      // 找一列挂了启用标签的字段，用它的标签名当查询词
      const tagRows = await db.select().from(fieldTags).where(eq(fieldTags.enabled, 1));
      const tagged = (await loadAllColumns()).filter((c) => c.enabled === 1);
      const withTag = tagged.find((c) => tagRows.some((t) => JSON.parse(c.tags || "[]").includes(t.key)));
      if (!withTag) {
        skip("标签命中留理由", "库里没有挂标签的启用列");
        return;
      }
      const tag = tagRows.find((t) => JSON.parse(withTag.tags || "[]").includes(t.key))!;

      const { result } = await runTool(getToolDef("search_assets")!, { keywords: [tag.name], datasourceIds: [ds.id], topK: 50 }, ctx);
      assert.equal(result.ok, true, !result.ok ? result.error.message : "");
      if (!result.ok) return;

      type Out = {
        tables: {
          name: string;
          matchedColumns: { name: string; matchReasons: { field: string; matchedTerm: string }[] }[];
        }[];
      };
      const out = result.data as Out;
      const col = out.tables
        .flatMap((t) => t.matchedColumns)
        .find((c) => c.name === withTag.name);
      assert.ok(col, `挂标签的列 ${withTag.name} 没有被召回`);
      assert.ok(
        col.matchReasons.length > 0,
        `列 ${withTag.name} 有分数却没有 matchReasons —— 标签命中被计分规则吞掉了`,
      );
      assert.ok(
        col.matchReasons.some((r) => r.field === "columnTag"),
        `列 ${withTag.name} 的 matchReasons 里没有 tag 命中：${JSON.stringify(col.matchReasons)}`,
      );
    });

    await test("search_assets：score 是相对分（第一名=1），rawScore 才是绝对分", async () => {
      const { result } = await runTool(getToolDef("search_assets")!, { keywords: [sample.displayName || sample.name], datasourceIds: [ds.id], topK: 10 }, ctx);
      assert.equal(result.ok, true, !result.ok ? result.error.message : "");
      if (!result.ok) return;
      const out = result.data as { tables: { score: number; rawScore: number }[] };
      if (out.tables.length === 0) {
        skip("score / rawScore 语义", "没有召回任何表");
        return;
      }
      const top = out.tables[0];
      assert.equal(top.score, 1, `第一名必须是相对分 1（实际 ${top.score}）`);
      assert.equal(
        top.rawScore,
        Math.max(...out.tables.map((t) => t.rawScore)),
        "rawScore 第一名应是本次最大绝对分",
      );
      // 相对分永远 <= 1；绝对分可以大于 1（权重累加），两者不是同一个量
      for (const t of out.tables) assert.ok(t.score <= 1 && t.score >= 0, `相对分越界：${t.score}`);
    });

    await test("get_table_detail：列完整、带方言提示、默认筛选与业务粒度字段", async () => {
      const { result } = await runTool(getToolDef("get_table_detail")!, { datasourceId: ds.id, tableId: sample.id }, ctx);
      assert.equal(result.ok, true, !result.ok ? result.error.message : "");
      if (result.ok) {
        const d = result.data as {
          columns: unknown[];
          dialect: string;
          dialectHints: string;
          defaultFilter: unknown[];
          grainKeys: string[];
          grain: string;
        };
        assert.ok(d.columns.length > 0, "没有返回任何列");
        assert.ok(d.dialectHints.length > 10, "缺少方言提示");
        assert.ok(Array.isArray(d.defaultFilter));
        // 业务粒度：未配置时 grainKeys 是空数组、grain 是空串（不能是 undefined，否则模型看到的是缺失字段）
        assert.ok(Array.isArray(d.grainKeys), "grainKeys 缺失");
        assert.equal(typeof d.grain, "string", "grain 字段缺失");
      }
    });

    await test("execute_sql：真实执行 count 查询并写回 runId", async () => {
      const { result } = await runTool(getToolDef("execute_sql")!, { datasourceId: ds.id, sql: `SELECT count() AS n FROM ${sample.name}`, maxRows: 10 }, ctx);
      assert.equal(result.ok, true, !result.ok ? result.error.message : "");
      if (result.ok) {
        const d = result.data as { status: string; runId: string; executedSql: string };
        assert.ok(d.runId);
        assert.match(d.executedSql, /LIMIT \d+/);
      }
    });
  }
}

/* ================================================================== browse_catalog（浏览模态） */

console.log("\n[browse_catalog：无关键词冷启动 / 全景浏览]");

if (!hasRealData) {
  // 已在上面 skip 过：这里不能再记一次「跳过」，也不能让 ds.id 触发 TypeError
} else {
  const user: SessionUser = { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, roleIds: [], permissions: [] };
  const ctx = await buildToolContext(user, { origin: "eval", enableAudit: false });
  const call = async (args: Record<string, unknown>) => {
    const { result } = await runTool(getToolDef("browse_catalog")!, args, ctx);
    assert.equal(result.ok, true, !result.ok ? result.error.message : "");
    return (result as { data: BrowseOut }).data;
  };

  const all = await call({ datasourceId: ds.id, limit: 5 });

  await test("不给任何条件也能拿到「这个库里有什么」（search_assets 做不到的冷启动）", () => {
    assert.ok(all.page.total > 0, "数据源里有表，但计数为 0");
    assert.ok(all.hint.length > 0, "缺少给 Agent 的一句话结论");
    assert.deepEqual(Object.keys(all.totals).sort(), ["tables"], "totals 里只剩表数（指标计数已随 metrics[] 下线）");
    // 每条只给轻量索引：有 objectId 可以接着调 get_table_detail，但不该夹带字段/默认筛选
    for (const it of all.items) {
      assert.ok(it.objectId && it.name, "缺少 objectId / name");
      assert.equal(typeof it.certified, "boolean");
      assert.equal(it.columns, undefined, "浏览结果不应夹带字段明细");
      assert.equal(it.defaultFilter, undefined, "浏览结果不应夹带默认筛选");
    }
  });

  await test("分页：offset/limit 生效，同一页不重复、hasMore 与总数一致", async () => {
    const p1 = await call({ datasourceId: ds.id, limit: 5, offset: 0 });
    const p2 = await call({ datasourceId: ds.id, limit: 5, offset: 5 });
    assert.equal(p1.page.hasMore, p1.page.total > 5);
    assert.equal(p2.page.total, p1.page.total, "总数不应随 offset 变化");
    const ids1 = p1.items.map((i) => i.objectId);
    const ids2 = p2.items.map((i) => i.objectId);
    assert.equal(ids1.length, Math.min(5, p1.page.total));
    assert.equal(new Set(ids1).size, ids1.length, "同一页出现重复项");
    const overlap = ids1.filter((x) => ids2.includes(x));
    assert.deepEqual(overlap, [], `翻页重叠：${overlap.join(",")}`);
  });

  await test("数据地图：各业务域计数之和 = 表总数（多域表逐域计入）", async () => {
    assert.ok(Array.isArray(all.domains), "缺少 domains 数据地图");
    const sum = (all.domains ?? []).reduce((n, d) => n + d.count, 0);
    // 一张表可属于多个域，各域各计一次，因此 sum >= total；等价条件：每个域计数 <= total
    assert.ok(sum >= all.page.total, `域计数之和 ${sum} 小于表总数 ${all.page.total}`);
    for (const d of all.domains ?? []) {
      assert.ok(d.count <= all.page.total, `业务域 ${d.domain} 的计数超过总数`);
      assert.ok(d.certifiedCount <= d.count, `业务域 ${d.domain} 的认证数超过总数`);
    }
    /**
     * 「未分类」桶只在**确实有未归类表**时必须出现。
     *
     * 当前开发库里这个数据源可能整体挂了默认域（所有表都被继承归类），
     * 这时没有未分类表是正确结果，不该为了断言而要求一个空桶。
     */
    const unclassified = await db
      .select({ id: objects.id })
      .from(objects)
      .leftJoin(datasources, eq(objects.datasourceId, datasources.id))
      .where(
        and(
          eq(objects.datasourceId, ds.id),
          eq(objects.missing, 0),
          eq(objects.domainId, ""),
          eq(datasources.defaultDomainId, ""),
        ),
      )
      .limit(1);
    if (unclassified.length > 0) {
      assert.ok(
        (all.domains ?? []).some((d) => d.domain === UNCLASSIFIED_DOMAIN),
        "存在未归类表时，应以 (未分类) 呈现，而不是隐藏这些表",
      );
    }
  });

  await test("只返回轻量索引：结果体积与表数量无关（一页 50 条仍很小）", async () => {
    const page = await call({ datasourceId: ds.id, limit: 50 });
    const bytes = JSON.stringify(page).length;
    assert.ok(bytes < 40_000, `一页结果 ${bytes} 字节，超出轻量索引的预期`);
  });

  /**
   * 业务域只有**一个**来源：启用列的标签。
   *
   * 历史上表级还有个 `objects.domain`（扫描期自动归类），search_assets / get_table_detail
   * 直读它、browse_catalog 用标签推导，于是同一张表会出现「能源能耗」与「公有数据」两个答案，
   * 模型据此判断该查哪张表时被误导。该列已删除（见 db/migrate.ts 的 dropObjectsDomain），
   * 下面三条断言把这个「唯一来源」钉住。
   */
  await test("业务域唯一来源：objects 表已没有 domain 列（防止有人再加回来）", async () => {
    const info = await client.execute(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'objects'",
    );
    const has = (info.rows as unknown as { column_name: string }[]).some((r) => String(r.column_name) === "domain");
    assert.equal(has, false, "objects.domain 又被加回来了：表级业务域必须只由列标签推导");
  });

  await test("三个工具的 domain 口径一致（search_assets / browse_catalog / get_table_detail）", async () => {
    /** 同样只能取「已纳入问数」的表：未纳入的表三个工具都给不出结果 */
    const recallIdsForDomain = await loadRecallEnabledIds([ds.id]);
    const sampleObj = (await db.select().from(objects).where(eq(objects.datasourceId, ds.id)).limit(80)).find((o) =>
      recallIdsForDomain.has(o.id),
    );
    if (!sampleObj) {
      skip("domain 口径一致", "库里没有可用的样本表");
      return;
    }
    // 用表的中文名/表名检索，保证这张表一定出现在 topK 里
    const q = sampleObj.displayName || sampleObj.name;
    const { result: sr } = await runTool(getToolDef("search_assets")!, { keywords: [q], datasourceIds: [ds.id], topK: 50 }, ctx);
    assert.equal(sr.ok, true, !sr.ok ? sr.error.message : "");
    if (!sr.ok) return;
    const fromSearch = (sr.data as { tables: { name: string; domain: string }[] }).tables.find((t) => t.name === sampleObj.name);
    assert.ok(fromSearch, `样本表 ${sampleObj.name} 没被检索召回`);

    const { result: dr } = await runTool(getToolDef("get_table_detail")!, { datasourceId: ds.id, tableId: sampleObj.id }, ctx);
    assert.equal(dr.ok, true, !dr.ok ? dr.error.message : "");
    if (!dr.ok) return;
    const detail = dr.data as { domains: string[]; tags: { key: string; columns: string[] }[] };

    // browse_catalog 的口径：该表在第 0 个业务域上的取值（未分类单独处理）
    const list = await call({ datasourceId: ds.id, limit: 200, includeDomains: false });
    const fromBrowse = list.items.find((i) => i.name === sampleObj.name) as { domain?: string } | undefined;

    // search_assets 的 domain 是推导结果的**首个**域；get_table_detail 给全部域
    assert.equal(
      fromSearch!.domain,
      detail.domains[0] ?? "",
      `search_assets 的 domain「${fromSearch!.domain}」与 get_table_detail 的 domains[0]「${detail.domains[0] ?? ""}」不一致`,
    );
    if (fromBrowse && "domain" in fromBrowse) {
      assert.equal(
        fromBrowse.domain ?? "",
        detail.domains[0] ?? "",
        `browse_catalog 的 domain「${fromBrowse.domain ?? ""}」与 get_table_detail 不一致`,
      );
    }
    // 标签随详情下发：挂了标签就必须能看见
    for (const t of detail.tags) {
      assert.ok(t.columns.length > 0, `标签 ${t.key} 没有关联到任何列`);
    }
  });

  await test("certifiedOnly 生效；assetType=metric 被拒绝（口径已不再可浏览）", async () => {
    const cert = await call({ datasourceId: ds.id, certifiedOnly: true });
    assert.ok(cert.nextStep || cert.items.every((i) => i.certified), "certifiedOnly 返回了未认证资产");
    const bad = await runTool(getToolDef("browse_catalog")!, { assetType: "metric", datasourceId: ds.id }, ctx);
    assert.equal(bad.result.ok, false, "assetType=metric 已下线，必须是 invalid_input");
    if (!bad.result.ok) assert.equal(bad.result.error.code, "invalid_input");
  });

  await test("授权收窄：非管理员不会看到未授权的表（本库非管理员通常无 grant，结果应为空集）", async () => {
    const plain = (await db.select().from(users).where(eq(users.isAdmin, 0)))[0];
    if (!plain) {
      skip("授权收窄", "库里没有非管理员账号");
      return;
    }
    const roleIds = (await db.select().from(userRoles).where(eq(userRoles.userId, plain.id))).map((r) => r.roleId);
    const restricted: SessionUser = { id: plain.id, email: plain.email, name: plain.name, isAdmin: false, roleIds, permissions: [] };
    const restrictedCtx = await buildToolContext(restricted, { origin: "eval", enableAudit: false });
    const { result } = await runTool(getToolDef("browse_catalog")!, { datasourceId: ds.id, limit: 200 }, restrictedCtx);
    assert.equal(result.ok, true, !result.ok ? result.error.message : "");
    const mine = (result as { data: BrowseOut }).data;
    // 授权只会收窄：看到的每一张表都必须也在管理员的可见集合里
    const adminIds = new Set(all.items.map((i) => i.objectId));
    const shown = new Set(mine.items.map((i) => i.objectId));
    for (const id of shown) assert.ok(adminIds.has(id), "非管理员看到了管理员看不到的表");
    // 「部分授权」的精确断言（真子集 + 不可见表名不泄露）由临时库用例覆盖
  });

}

/* ================================================================== browse_catalog · 临时库（业务域 / 部分授权） */

console.log("\n[browse_catalog：临时库里的业务域与部分授权]");

/**
 * 真实库里常常没有派生字段、也没有打过标签的列，这几条路径无法覆盖。
 * 这里在测试库的临时 schema 里造一份最小数据集，由**独立进程**消费
 * （`ABI_DB_SCHEMA` 指向临时 schema，结束后删除），不碰真实平台库：
 *   - 业务域由**列标签**推导（objects.domain 只作历史值，停用标签不产生域）
 *   - 业务口径不再是浏览对象（它没有归属表），assetType=metric 必须被拒绝
 *   - 部分授权时，不可见的表只给数量，不出现表名
 */
const tempDir = mkdtempSync(join(tmpdir(), "abi-browse-"));
const browseSchema = await resetSchema("tools_browse");
// .cts：CommonJS，便于用 require(绝对路径) 加载项目的 TS 模块（由 tsx 注册）
const tempScript = join(tempDir, "browse-catalog-tempdb.cts");
writeFileSync(tempScript, TEMP_DB_SCRIPT(join(import.meta.dirname, "..")));
try {
  const out = execFileSync(process.execPath, [join(import.meta.dirname, "../node_modules/tsx/dist/cli.mjs"), tempScript], {
    stdio: "pipe",
    env: { ...process.env, ABI_DB_SCHEMA: browseSchema },
    cwd: join(import.meta.dirname, ".."),
    encoding: "utf8",
  });
  passed++;
  console.log(`  ✓ 临时库：业务域由列标签推导 / 口径不可浏览 / 部分授权只给数量`);
  if (out.trim()) console.log(out.trim());
} catch (e) {
  failed++;
  const err = e as { stderr?: string | Buffer; message?: string };
  console.error(
    `  ✗ 临时库：业务域由列标签推导 / 口径不可浏览 / 部分授权只给数量\n    ${String(err.stderr ?? "").trim() || err.message || ""}`.slice(0, 2000),
  );
} finally {
  await dropSchema(browseSchema);
  rmSync(tempDir, { recursive: true, force: true });
}


/* ================================================================== search_assets · 临时库（业务口径 / 域 / 数据源过滤） */

console.log("\n[search_assets：临时库里的业务口径、域与数据源范围]");

/**
 * 真实平台库里**没有任何业务口径**，§3 的口径召回路径无从验证。
 * 这里用 `scripts/fixtures/search-assets-tempdb.ts` 在独立进程里造一个临时 SQLite：
 * 域（含继承域 / 停用域 / 未归类）、按输入表判域、跨数据源口径、失效绑定、部分授权。
 * 断言写在夹具脚本内部（它需要真实执行 search_assets 的完整链路）。
 */
const fixtureDir = mkdtempSync(join(tmpdir(), "abi-search-"));
const searchSchema = await resetSchema("tools_search");
const fixtureScript = join(fixtureDir, "search-assets-tempdb.cts");
writeFileSync(fixtureScript, SEARCH_FIXTURE_SCRIPT(join(import.meta.dirname, "..")));
try {
  const out = execFileSync(process.execPath, [join(import.meta.dirname, "../node_modules/tsx/dist/cli.mjs"), fixtureScript], {
    stdio: "pipe",
    env: { ...process.env, ABI_DB_SCHEMA: searchSchema },
    cwd: join(import.meta.dirname, ".."),
    encoding: "utf8",
  });
  passed++;
  console.log(`  ✓ 临时库：口径自有分数 / 输入绑定 / 按输入表判域 / datasourceIds 硬过滤 / 失效绑定 / 越权不外泄`);
  if (out.trim()) console.log(out.trim());
} catch (e) {
  failed++;
  const err = e as { stderr?: string | Buffer; message?: string };
  console.error(
    `  ✗ 临时库：口径自有分数 / 输入绑定 / 按输入表判域 / datasourceIds 硬过滤 / 失效绑定 / 越权不外泄\n    ${String(err.stderr ?? "").trim() || err.message || ""}`.slice(0, 3000),
  );
} finally {
  await dropSchema(searchSchema);
  rmSync(fixtureDir, { recursive: true, force: true });
}


/* ================================================================== search_assets · 纯函数（匹配器与 IDF） */

console.log("\n[search_assets：关键词规范化与短语匹配]");

/**
 * 匹配方向固定为「关键词 ⊂ 词典条目」（实施方案 §5.2）。
 * 这几条是「碎片命中」问题的钉子：方向一反，「出清量价」就会因包含「电价」拿到分。
 */
await test("规范化：NFKC / 小写 / 合并空白 / 统一全角标点", () => {
  assert.equal(normalizeTerm("  ＡＢＣ  "), "abc");
  assert.equal(normalizeTerm("退货  金额"), "退货 金额");
  assert.equal(normalizeTerm("订单（含税）"), "订单(含税)");
  assert.equal(normalizeTerm("a_b"), "a_b", "标识符里的下划线必须保留");
});

await test("exact：完全相等 → 1.0", () => {
  assert.deepEqual(matchKeywordToTerm("退货金额", "退货金额"), { mode: "exact", strength: 1.0 });
  assert.deepEqual(matchKeywordToTerm("GMV", "gmv"), { mode: "exact", strength: 1.0 });
});

await test("phrase_contains：关键词 ⊂ 词条 → 0.85", () => {
  assert.deepEqual(matchKeywordToTerm("出清量价", "全国日前省间现货出清量价-全国"), { mode: "phrase_contains", strength: 0.85 });
  assert.deepEqual(matchKeywordToTerm("价格", "容量价格表"), { mode: "phrase_contains", strength: 0.85 });
});

await test("反向不命中：词典短词出现在更长输入里不算命中（防止碎片串味）", () => {
  assert.equal(matchKeywordToTerm("出清量价", "电价"), null, "「出清量价」不能因包含「电价」而命中");
  assert.equal(matchKeywordToTerm("出清量价", "出清"), null);
  assert.equal(matchKeywordToTerm("退货金额", "金额"), null, "长输入不能用短词条兜底");
});

await test("不做 n-gram：二字重叠不产生命中", () => {
  assert.equal(matchKeywordToTerm("容量价格", "出清量价"), null);
  assert.equal(matchKeywordToTerm("出清量价x", "出清量价"), null, "多一个字就不再是子串，不能靠重叠猜");
});

await test("IDF 落在 [1,2] 内且随 df 单调下降", () => {
  const N = 100;
  assert.ok(idf("x", 0, N) > idf("x", 10, N), "df 越小 idf 越大");
  for (const df of [0, 1, 10, 50, 99, 100, 200]) {
    const v = idf("x", df, N);
    assert.ok(v >= 1 && v <= 2, `df=${df} 时 idf=${v} 越界`);
  }
  assert.equal(idf("x", 0, 0), 1, "空范围不能除零");
});

/* ================================================================== search_assets · 真实库回归（§9） */

console.log("\n[search_assets：真实库上的匹配与范围]");

const adminRow = (await db.select().from(users).where(eq(users.isAdmin, 1)).limit(1))[0];
/** 空库（只有结构没有账号 / 数据）时这组用例整体跳过，别让 adminRow 为 undefined 把进程打崩 */
const hasRegressionData = Boolean(adminRow);
const saUser: SessionUser = hasRegressionData
  ? { id: adminRow.id, email: adminRow.email, name: adminRow.name, isAdmin: true, roleIds: [], permissions: [] }
  : { id: "u_none", email: "n@x", name: "none", isAdmin: true, roleIds: [], permissions: [] };
const saCtx = await buildToolContext(saUser, { origin: "eval", enableAudit: false });
const sa = async (args: Record<string, any>) => {
  const { result } = await runTool(getToolDef("search_assets")!, args, saCtx);
  assert.equal(result.ok, true, !result.ok ? `${result.error.code}: ${result.error.message}` : "");
  return (result as { data: Record<string, any> }).data;
};
const saErr = async (args: Record<string, any>) => {
  const { result } = await runTool(getToolDef("search_assets")!, args, saCtx);
  assert.equal(result.ok, false, `期望报错但成功了：${JSON.stringify(args)}`);
  return (result as { error: { code: string; message: string } }).error;
};

await test("§9.1 「出清量价」按连续短语命中，碎片不入选", async () => {
  const d = await sa({ keywords: ["出清量价"], topK: 10 });
  assert.ok(d.tables.length > 0, "应命中显示名里连续含「出清量价」的表");
  const k = normalizeTerm("出清量价");
  for (const t of d.tables) {
    const hit = t.matchReasons.some((r: any) =>
      [r, ...(r.supports ?? [])].some((x: any) => normalizeTerm(x.matchedTerm).includes(k)),
    );
    assert.ok(hit, `「出清量价」没有作为连续短语出现在 ${t.name} 的任何命中词条里`);
  }
});

await test("§9.2 多关键词：逐表列出命中关键词，与 matchReasons 一致", async () => {
  const d = await sa({ keywords: ["持仓", "电量", "电价"], topK: 20 });
  assert.ok(d.tables.length > 0);
  for (const t of d.tables) {
    const fromReasons = [...new Set(t.matchReasons.map((r: any) => r.keyword))].sort();
    assert.deepEqual([...t.matchedKeywords].sort(), fromReasons, `${t.name} 的 matchedKeywords 与 matchReasons 不一致`);
    for (const kw of t.matchedKeywords) assert.ok(["持仓", "电量", "电价"].includes(kw), `出现了未输入的关键词 ${kw}`);
  }
  assert.deepEqual(d.keywordMatches.map((x: any) => x.keyword), ["持仓", "电量", "电价"], "keywordMatches 必须逐关键词给出");
});

await test("§9.3 「中长期持仓量」+「long_positions」：持仓表的表级证据排第一", async () => {
  const d = await sa({ keywords: ["中长期持仓量", "long_positions"], topK: 5 });
  assert.ok(d.tables.length > 0);
  const top = d.tables[0];
  assert.ok(/long_positions/.test(top.name), `第一名应是持仓表，实际 ${top.name}`);
  assert.ok(
    top.matchReasons.some((r: any) => ["tableName", "tableDisplayName", "tableAlias"].includes(r.field)),
    `第一名的证据应包含表级命中：${JSON.stringify(top.matchReasons)}`,
  );
});

await test("§9.7 纯注释命中不产生表候选（注释不能单独形成强候选）", async () => {
  const d = await sa({ keywords: ["电压等级"], topK: 20 });
  assert.deepEqual(d.tables, [], `纯注释词不应召回表：${d.tables.map((t: any) => t.name).join(",")}`);
  assert.equal(d.keywordMatches[0].status, "unmatched");
  assert.deepEqual(d.unmatchedTokens, ["电压等级"]);
});

await test("§9.8 keywordMatches 与 unmatchedTokens 严格一致", async () => {
  const d = await sa({ keywords: ["退货", "完全不存在的一个词"], topK: 5 });
  const unmatched = d.keywordMatches.filter((k: any) => k.status === "unmatched").map((k: any) => k.keyword);
  assert.deepEqual(d.unmatchedTokens, unmatched, "unmatchedTokens 必须严格来自 keywordMatches.status=unmatched");
  assert.ok(d.keywordMatches.every((k: any) => ["matched", "weak_match", "unmatched"].includes(k.status)));
});

await test("§9.9 旧参数 query / datasourceId 已移除，传了必须被拒绝", async () => {
  const dsRow = (await db.select().from(datasources).limit(1))[0];
  if (!dsRow) {
    skip("§9.9", "库里没有数据源");
    return;
  }
  // .strict() 会拒绝未声明的键：旧调用不能静默降级成「全局搜索」
  assert.equal((await saErr({ query: "人工制造 两个词" })).code, "invalid_input", "旧 query 应被拒绝");
  assert.equal(
    (await saErr({ keywords: ["退货"], datasourceId: dsRow.id })).code,
    "invalid_input",
    "旧 datasourceId 应被拒绝，改用 datasourceIds",
  );
  // 新参数正常工作
  const ok = await sa({ keywords: ["人工制造 两个词"], datasourceIds: [dsRow.id], topK: 5 });
  assert.deepEqual(ok.scope.datasourceIds, [dsRow.id], "datasourceIds 应原样回带范围");
  assert.deepEqual(ok.keywordMatches.map((k: any) => k.keyword), ["人工制造 两个词"], "每个 keywords 元素是一个完整词条");
});

await test("§9.4/§9.6 不传 domains：包含未归类表；scope 如实回带范围", async () => {
  const d = await sa({ keywords: ["表"], topK: 50 });
  assert.equal(d.scope.includesUnclassified, true);
  assert.deepEqual(d.scope.domains, []);
  assert.ok(d.scope.tableCount > 0, "scope.tableCount 应是范围内的可检索表数");
  assert.ok(d.scope.datasourceIds.length > 0);
});

await test("入参冲突、空数组、未知字段一律报 invalid_input（不静默改成全局搜索）", async () => {
  // query / datasourceId 已不是合法字段，被 .strict() 拒绝
  assert.equal((await saErr({ keywords: ["a"], query: "b" })).code, "invalid_input");
  assert.equal((await saErr({ keywords: [] })).code, "invalid_input");
  assert.equal((await saErr({})).code, "invalid_input");
  assert.equal((await saErr({ keywords: ["a"], domains: [] })).code, "invalid_input");
  assert.equal((await saErr({ keywords: ["a"], datasourceIds: [] })).code, "invalid_input");
  assert.equal((await saErr({ keywords: ["a"], datasourceId: "x", datasourceIds: ["x"] })).code, "invalid_input");
  const bad = await saErr({ keywords: ["a"], domains: ["不存在的域"] });
  assert.equal(bad.code, "invalid_input");
  assert.ok(!/fact_|dim_|public_/.test(bad.message), `错误信息不应泄露表名：${bad.message}`);
});


console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exit(1);

/* ------------------------------------------------------------------ 辅助 */

/** 不碰数据库的最小上下文：只给审计回调 */
function fakeContext(audit?: (e: { tool: string; status: string }) => void) {
  return {
    user: { id: "u", email: "u@x", name: "u", isAdmin: true, roleIds: [], permissions: [] } as SessionUser,
    origin: "eval" as const,
    accessPlan: async () => {
      throw new Error("本用例不应访问数据库");
    },
    driver: async () => {
      throw new Error("本用例不应访问数据库");
    },
    audit: (e: { tool: string; status: string }) => audit?.(e),
  };
}

// 让 list_datasources 的 schema 至少被引用一次（避免未使用告警，同时验证可解析）
void listDatasourcesInput.safeParse({});
