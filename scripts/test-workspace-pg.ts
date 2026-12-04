/**
 * 结果工作区 · 集成测试（需要真实 PG）
 *
 *   ABI_WORKSPACE_URL=... ABI_WORKSPACE_RUNNER_URL=... npx tsx scripts/test-workspace-pg.ts
 *
 * 没配环境变量时整组 SKIP（打印原因），不会让 `npm test` 变红。
 *
 * 覆盖的是「只有真库才能验证」的性质：
 *   - 建表 → 批量写 → 按插入序翻页
 *   - **RLS 真的生效**：别的 user_id 即便拿到 runId 也读不到行
 *   - `SELECT *` 会带出租户列（所以读页必须是显式列清单）
 *   - 降级路径：SQL 报错时错误能被分类（不是被吞掉）
 */
import assert from "node:assert/strict";
import * as pool from "../src/server/workspace/pool";
import * as store from "../src/server/workspace/store";

let passed = 0;
let failed = 0;
let skipped = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

const rid = () => "run_" + Math.random().toString(36).slice(2, 12);
const columns = [
  { name: "region", dataType: "TEXT" },
  { name: "gmv", dataType: "NUMERIC(20,2)" },
  { name: "cnt", dataType: "BIGINT" },
  { name: "ok", dataType: "BOOLEAN" },
];
const mkRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ region: `R${i % 10}`, gmv: (i * 1.25).toFixed(2), cnt: i, ok: i % 2 === 0 }));

console.log("\n[工作区集成测试]");

const status = await pool.workspaceStatus();
if (!status.enabled) {
  skipped++;
  console.log(`  - SKIP：${status.reason}`);
  console.log("\n跳过集成用例（未配置工作区）。");
  process.exit(0);
}

const created: string[] = [];
try {
  await test("建表 + 批量写 1000 行，实际写入行数一致", async () => {
    const id = rid();
    created.push(id);
    const c = await store.createResultTable(id, columns, "u1");
    assert.equal(c.ok, true, JSON.stringify(c));
    const ins = await store.bulkInsert(id, columns, mkRows(1000), "u1");
    assert.equal(ins.inserted, 1000);
  });

  await test("读页保持插入顺序（ctid），跨页边界不重不漏", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, mkRows(1000), "u1");
    const p0 = await store.readPage(id, columns, "u1", 0, 5);
    assert.deepEqual(
      p0.map((r) => Number(r.cnt)),
      [0, 1, 2, 3, 4],
    );
    const pTail = await store.readPage(id, columns, "u1", 995, 10);
    assert.deepEqual(
      pTail.map((r) => Number(r.cnt)),
      [995, 996, 997, 998, 999],
    );
    assert.equal((await store.readPage(id, columns, "u1", 1000, 10)).length, 0, "越界应为空");
  });

  await test("列清单里只有业务列（不带 _abi_user）", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, mkRows(3), "u1");
    const rows = await store.readPage(id, columns, "u1", 0, 1);
    assert.deepEqual(Object.keys(rows[0]).sort(), columns.map((c) => c.name).sort());
  });

  await test("RLS：别的 user_id 即使拿到 runId 也读不到任何行", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "alice");
    await store.bulkInsert(id, columns, mkRows(5), "alice");
    const asAlice = await store.readPage(id, columns, "alice", 0, 10);
    assert.equal(asAlice.length, 5);
    const asBob = await store.readPage(id, columns, "bob", 0, 10);
    assert.equal(asBob.length, 0, "RLS 未生效：bob 读到了 alice 的数据");
  });

  await test("RLS：表里确有租户列（SELECT * 会带出，故必须显式列清单）", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, mkRows(1), "u1");
    const raw = await pool.withRunner({ userId: "u1" }, (c) => c.query(`SELECT * FROM run_cache."${id}" LIMIT 1`));
    assert.ok("_abi_user" in raw.rows[0], "应存在 _abi_user 列");
    assert.equal(raw.rows[0]._abi_user, "u1", "租户标签应由库默认值填写");
  });

  await test("数值精度不丢：NUMERIC(20,2) 按原值读回", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, [{ region: "x", gmv: "12345678901234.57", cnt: 1, ok: true }], "u1");
    const rows = await store.readPage(id, columns, "u1", 0, 1);
    // pg 把 numeric 解析为字符串，保留精确小数
    assert.equal(String(rows[0].gmv).replace(/^(-?)0*(\d)/, "$1$2"), "12345678901234.57");
  });

  await test("建表幂等：同 runId 重建会先删旧表（不留半成品）", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, mkRows(7), "u1");
    const again = await store.createResultTable(id, columns, "u1");
    assert.equal(again.ok, true);
    assert.equal((await store.readPage(id, columns, "u1", 0, 50)).length, 0, "重建后应为空表");
  });

  await test("模型 SQL 走 runner 只读事务：写操作被拒", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, mkRows(2), "u1");
    await assert.rejects(
      () => store.runModelSql(`DELETE FROM run_cache."${id}"`, "u1", 10),
      /read-only|permission|cannot execute/i,
    );
  });

  await test("模型 SQL 可读，且超过 maxRows 时被截断并标记", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, mkRows(20), "u1");
    const r = await store.runModelSql(`SELECT * FROM run_cache."${id}"`, "u1", 5);
    assert.equal(r.rows.length, 5);
    assert.equal(r.truncated, true);
    // SELECT * 带出 _abi_user 是预期内的，工具层会改写成显式列清单
    assert.ok(r.columns.some((c) => c.name === "region"));
  });

  await test("逐页读回：不重不漏（300 行 × 100 行/页）", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, Array.from({ length: 300 }, (_, i) => ({ region: "R", gmv: "0", cnt: i + 1, ok: true })), "u1");
    const seen: number[] = [];
    for (let off = 0; off < 300; off += 100) {
      const page = await store.readPage(id, columns, "u1", off, 100);
      seen.push(...page.map((r) => Number(r.cnt)));
    }
    assert.equal(seen.length, 300, "总行数不对");
    assert.equal(new Set(seen).size, 300, "出现了重复行");
    const sorted = [...seen].sort((a, b) => a - b);
    assert.ok(sorted.every((v, i) => v === i + 1), "有行被漏掉");
  });

  await test("同一页读两次结果一致（ctid 序稳定）", async () => {
    const id = rid();
    created.push(id);
    await store.createResultTable(id, columns, "u1");
    await store.bulkInsert(id, columns, Array.from({ length: 200 }, (_, i) => ({ region: "R", gmv: "0", cnt: i + 1, ok: true })), "u1");
    const a = await store.readPage(id, columns, "u1", 50, 50);
    const b = await store.readPage(id, columns, "u1", 50, 50);
    assert.deepEqual(a.map((r) => r.cnt), b.map((r) => r.cnt));
  });

  await test("DROP 幂等（重复删不报错）", async () => {
    const id = rid();
    await store.createResultTable(id, columns, "u1");
    await store.dropResultTable(id, "u1");
    await store.dropResultTable(id, "u1");
  });
} finally {
  for (const id of created) await store.dropResultTable(id, "u1").catch(() => {});
  await pool.closeWorkspacePools();
}

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed === 0 ? 0 : 1);
