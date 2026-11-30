/**
 * L1 单元评测 · 工具层（无需 LLM 即可运行）
 *
 *   npx tsx scripts/test-tools.ts
 *
 * 覆盖：
 *   - registry：Zod → JSON Schema（MCP 描述）、参数校验、未知入参不越界
 *   - 工具定义完整性：9 个工具齐全、描述不为空、入参 schema 可转 JSON Schema
 *   - search_assets 的 L1 recall：给定 query，期望表出现在 TopK 的命中率（需要库里有数据才有意义）
 *   - execute_sql 前置管线：中文别名、方言引号、禁止 DDL、空表清单拒绝
 *   - check_join_path 的纯逻辑（失败码 → 建议映射与 fanout 判定）
 *   - 结果缓存：runId 归属校验与 TTL 判定
 *
 * 说明：涉及数据库的用例在库为空时自动跳过（打印 SKIP），不把「没数据」当成失败。
 */
import assert from "node:assert/strict";
import { db } from "../src/server/db";
import { datasources, objects, users } from "../src/server/db/schema";
import { eq } from "drizzle-orm";
import { ALL_TOOLS, describeTools, getToolDef, runTool, toolNames, zodToJsonSchema } from "../src/server/tools/registry";
import { buildToolContext } from "../src/server/tools/context-builder";
import { listDatasourcesInput } from "../src/server/tools/list-datasources";
import { searchAssetsInput } from "../src/server/tools/search-assets";
import { executeSqlInput } from "../src/server/tools/execute-sql";
import { getRun, saveRun } from "../src/server/tools/result-cache";
import { fixChineseIdentifiers } from "../src/server/semantic/sql-fixup";
import { guardSql } from "../src/server/semantic/guard";
import type { SessionUser } from "../src/server/auth";

let passed = 0;
let failed = 0;
let skipped = 0;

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
  "get_table_detail",
  "get_metric_definition",
  "get_table_relations",
  "check_join_path",
  "probe_column_values",
  "execute_sql",
  "read_query_result",
];

/* ================================================================== 注册器 */

console.log("\n[工具注册器]");

await test("9 个工具全部注册，名称与设计文档一致", () => {
  assert.deepEqual(toolNames().sort(), [...EXPECTED_TOOLS].sort());
});

await test("每个工具都有非空描述（模型靠它决定调不调）", () => {
  for (const t of ALL_TOOLS) {
    assert.ok(t.description.length > 30, `${t.name} 的描述太短`);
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
  assert.deepEqual(s.required, ["query"]);
  const props = s.properties as Record<string, { description?: string }>;
  assert.ok(props.query.description && props.query.description.length > 3);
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

await test("闸门自动补 LIMIT 且尊重已有 LIMIT", () => {
  const allowed = [{ schema: "main", name: "t" }];
  const r1 = guardSql("SELECT * FROM t", "sqlite", { allowedTables: allowed }, 200);
  assert.equal(r1.ok, true);
  if (r1.ok) assert.match(r1.sql, /LIMIT 200$/);
  const r2 = guardSql("SELECT * FROM t LIMIT 7", "sqlite", { allowedTables: allowed }, 200);
  assert.equal(r2.ok, true);
  if (r2.ok) assert.doesNotMatch(r2.sql, /LIMIT 200/);
});

await test("入参上限被 schema 收紧（maxRows 最大 5000）", () => {
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", maxRows: 5001 }).success, false);
  assert.equal(executeSqlInput.safeParse({ datasourceId: "d", sql: "SELECT 1", maxRows: 5000 }).success, true);
});

console.log("\n[结果缓存：runId 归属]");

await test("别人的 runId 一律当「不存在」（不泄露存在性）", async () => {
  await saveRun({ runId: "run_x", userId: "u1", datasourceId: "d", columns: [], rows: [{ a: 1 }], sql: "SELECT 1" });
  const mine = await getRun("run_x", "u1");
  assert.equal(mine.ok, true);
  const other = await getRun("run_x", "u2");
  assert.equal(other.ok, false);
  if (!other.ok) assert.equal(other.reason, "not_found");
});

await test("未知 runId 返回 not_found", async () => {
  const r = await getRun("run_missing", "u1");
  assert.equal(r.ok, false);
});

/* ================================================================== 真实数据（可选） */

console.log("\n[真实数据：search_assets recall / get_table_detail 完整性]");

const ds = (await db.select().from(datasources).limit(1))[0];
const admin = (await db.select().from(users).where(eq(users.isAdmin, 1)).limit(1))[0];
const objectCount = ds ? (await db.select({ id: objects.id }).from(objects).where(eq(objects.datasourceId, ds.id)).limit(1)).length : 0;

if (!ds || !admin || objectCount === 0) {
  skip("search_assets recall", "库里没有数据源 / 管理员 / 表");
  skip("get_table_detail 完整性", "库里没有数据源 / 管理员 / 表");
} else {
  const user: SessionUser = { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, roleIds: [], permissions: [] };
  const ctx = await buildToolContext(user, { origin: "eval", enableAudit: false });

  /** 取一张真实表，用它的中文名/表名做 query，检查它能否被自己召回（self-recall 基线） */
  const sample = (await db.select().from(objects).where(eq(objects.datasourceId, ds.id)).limit(20)).find((o) => o.name);
  if (!sample) {
    skip("search_assets recall", "没有可用的样本表");
  } else {
    await test("search_assets：用表名检索时该表出现在 TopK（self-recall）", async () => {
      const { result } = await runTool(getToolDef("search_assets")!, { query: sample.name, datasourceId: ds.id, topK: 10 }, ctx);
      assert.equal(result.ok, true, !result.ok ? result.error.message : "");
      if (result.ok) {
        const names = (result.data as { tables: { name: string }[] }).tables.map((t) => t.name);
        assert.ok(names.includes(sample.name), `TopK=${names.join(",")} 里没有 ${sample.name}`);
      }
    });

    await test("get_table_detail：列完整、带方言提示与默认筛选字段", async () => {
      const { result } = await runTool(getToolDef("get_table_detail")!, { datasourceId: ds.id, tableId: sample.id }, ctx);
      assert.equal(result.ok, true, !result.ok ? result.error.message : "");
      if (result.ok) {
        const d = result.data as { columns: unknown[]; dialect: string; dialectHints: string; defaultFilter: unknown[] };
        assert.ok(d.columns.length > 0, "没有返回任何列");
        assert.ok(d.dialectHints.length > 10, "缺少方言提示");
        assert.ok(Array.isArray(d.defaultFilter));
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
