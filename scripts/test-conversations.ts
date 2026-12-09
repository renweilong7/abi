/**
 * 会话式数据模型的单测
 *
 *   npx tsx scripts/test-conversations.ts
 *
 * 覆盖的是这次改造的核心语义 —— **会话是最外层，轮次挂在会话下**：
 *   - 会话内轮次 seq 单调递增（顺序稳定）
 *   - 新建会话时标题取第一个问题
 *   - 追问能读到同会话的历史（上下文延续的前提）
 *   - 会话归属校验：别人的会话一律当不存在
 *   - 旧会话（内容在 messages）仍能读出轮次
 *   - 会话列表的轮次数：新会话取 turns、旧会话回落 messages
 *
 * 用临时数据库，不碰 data/abi.db。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 必须在 import db 之前设好文件路径
const dir = mkdtempSync(join(tmpdir(), "abi-conv-"));
process.env.ABI_DB_FILE = join(dir, "test.db");

const { client } = await import("../src/server/db");
const { ensureSchema } = await import("../src/server/db/ddl");
const {
  createConversation,
  createTurn,
  deleteConversation,
  finishTurn,
  getConversation,
  listConversations,
  listTurns,
  loadConversationHistory,
  touchConversation,
} = await import("../src/server/agent/turns");

let passed = 0;
let failed = 0;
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

await ensureSchema((sql) => client.execute(sql));

const USER = "u_test";
const OTHER = "u_other";
const DS = "ds_test";

/**
 * 一轮的输入：**没有必选数据源**，默认全部可问范围。
 * 这里显式带 scope，是为了让夹具贴着「用户主动收窄」这条路径（见下方范围相关用例）。
 */
const input = (question: string, scope?: { datasourceId?: string; domain?: string }) => ({
  question,
  ...(scope ? { scope } : {}),
});

const outcome = (summary: string) => ({
  summary,
  explanation: "说明",
  chart: { type: "table" as const },
  warnings: [],
});

/* ================================================================== 会话 / 轮次 */

console.log("\n[会话与轮次]");

await test("新建会话：标题取第一个问题，初始 0 轮", async () => {
  const conv = await createConversation({ userId: USER, title: "第一个问题" });
  assert.equal(conv.title, "第一个问题");
  assert.equal(conv.turnCount, 0);
  const turns = await listTurns(conv.id, USER);
  assert.equal(turns.length, 0);
});

await test("同一会话内轮次 seq 单调递增", async () => {
  const conv = await createConversation({ userId: USER, title: "多轮" });
  const t1 = await createTurn({ conversationId: conv.id, userId: USER, input: input("第一问") });
  await finishTurn({ id: t1.id, status: "success", steps: [], phases: [], outcome: outcome("第一答"), durationMs: 100 });
  const t2 = await createTurn({ conversationId: conv.id, userId: USER, input: input("第二问") });
  await finishTurn({ id: t2.id, status: "success", steps: [], phases: [], outcome: outcome("第二答"), durationMs: 200 });
  const t3 = await createTurn({ conversationId: conv.id, userId: USER, input: input("第三问") });

  const turns = await listTurns(conv.id, USER);
  assert.deepEqual(turns.map((t) => t.seq), [1, 2, 3]);
  assert.deepEqual(turns.map((t) => t.question), ["第一问", "第二问", "第三问"]);
  assert.equal(t3.seq, 3);
});

await test("轮次状态与成果能完整还原", async () => {
  const conv = await createConversation({ userId: USER, title: "还原" });
  const t = await createTurn({ conversationId: conv.id, userId: USER, input: input("问") });
  await finishTurn({
    id: t.id,
    status: "success",
    steps: [{ id: "s1", tool: "execute_sql", phase: "execute", status: "ok", summary: "2 行" }],
    phases: [{ phase: "execute", title: "执行查询", note: "只读执行" }],
    outcome: outcome("答"),
    durationMs: 1234,
  });
  const [loaded] = await listTurns(conv.id, USER);
  assert.equal(loaded.status, "success");
  assert.equal(loaded.steps.length, 1);
  assert.equal(loaded.phases.length, 1);
  assert.equal(loaded.outcome?.summary, "答");
  assert.equal(loaded.durationMs, 1234);
});

await test("追问能读到同会话历史（上下文延续的前提）", async () => {
  const conv = await createConversation({ userId: USER, title: "上下文" });
  const t1 = await createTurn({ conversationId: conv.id, userId: USER, input: input("holidays 有多少行") });
  await finishTurn({
    id: t1.id,
    status: "success",
    steps: [],
    phases: [],
    outcome: { ...outcome("193 行"), query: { sql: "SELECT count() FROM holidays", executedSql: "SELECT count() FROM holidays", rowFilters: [], columnMasks: [], defaultFilters: [], limitAppended: false, warnings: [] } },
    durationMs: 10,
  });
  const history = await loadConversationHistory(conv.id, USER);
  assert.equal(history.length, 1);
  assert.equal(history[0].question, "holidays 有多少行");
  assert.match(history[0].answer, /193 行/);
  assert.match(history[0].sql ?? "", /holidays/);
});

await test("运行中的轮次不进入历史（半截结论不该当上下文）", async () => {
  const conv = await createConversation({ userId: USER, title: "进行中" });
  await createTurn({ conversationId: conv.id, userId: USER, input: input("还在跑") });
  const history = await loadConversationHistory(conv.id, USER);
  assert.equal(history.length, 0);
});

/* ================================================================== 范围（提问前不选库） */

console.log("\n[范围]");

await test("默认不选库：不传 scope 也能建会话与轮次（全部可问范围）", async () => {
  const conv = await createConversation({ userId: "u_scope", title: "不选库" });
  assert.deepEqual(conv.scope, {}, "没传 scope 时是空范围，不是某个默认库");
  const t = await createTurn({ conversationId: conv.id, userId: "u_scope", input: input("随便问问") });
  assert.deepEqual(t.scope, {});
  const [loaded] = await listTurns(conv.id, "u_scope");
  assert.deepEqual(loaded.scope, {});
  assert.deepEqual(loaded.datasourceIds, [], "还没执行任何查询时，用到的库是空的");
});

await test("用户显式收窄：范围原样落库、回放时还原", async () => {
  const scope = { datasourceId: DS, datasourceName: "测试源", domain: "销售交易" };
  const conv = await createConversation({ userId: "u_scope2", title: "收窄", scope });
  assert.deepEqual(conv.scope, scope);
  const t = await createTurn({ conversationId: conv.id, userId: "u_scope2", input: input("订单量", scope) });
  const [loaded] = await listTurns(conv.id, "u_scope2");
  assert.equal(loaded.id, t.id);
  assert.deepEqual(loaded.scope, scope);
});

await test("范围里的空字段被丢掉（{} 与「没范围」是同一种状态）", async () => {
  const conv = await createConversation({
    userId: "u_scope3",
    title: "空范围",
    scope: { datasourceId: "", domain: "  " },
  });
  assert.deepEqual(conv.scope, {});
  const t = await createTurn({ conversationId: conv.id, userId: "u_scope3", input: { question: "问", scope: {} } });
  assert.deepEqual(t.scope, {});
});

await test("实际用到的数据源来自成果：写入 datasource_ids，主库落到 datasource_id", async () => {
  const conv = await createConversation({ userId: "u_used", title: "跨库" });
  const t = await createTurn({ conversationId: conv.id, userId: "u_used", input: input("两个库都查") });
  await finishTurn({
    id: t.id,
    status: "success",
    steps: [],
    phases: [],
    outcome: {
      ...outcome("跨库结论"),
      evidence: {
        tables: [],
        metrics: [],
        unmatchedTokens: [],
        datasources: [{ id: "ds_a", name: "A 库" }, { id: "ds_b", name: "B 库" }, { id: "workspace" }],
      },
    },
    durationMs: 5,
  });
  const [loaded] = await listTurns(conv.id, "u_used");
  assert.deepEqual(loaded.datasourceIds, ["ds_a", "ds_b"], "workspace 不是物理数据源，不进来源");
  assert.equal(loaded.datasourceId, "ds_a");
  assert.equal(loaded.datasourceName, "A 库");
  assert.deepEqual(loaded.scope, {}, "范围仍然是全部可问范围，不会因为用到了 A 库就被写成 A 库");
});

await test("老轮次（只有 datasource_id）回放时用到的库回落到这一列", async () => {
  const convId = "conv_old_scope";
  await client.execute({
    sql: "INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?,?,?,?,?)",
    args: [convId, "u_old_scope", "老会话", 1000, 1000],
  });
  await client.execute({
    sql: "INSERT INTO turns (id, conversation_id, user_id, seq, question, datasource_id, datasource_name, scope, datasource_ids, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    // 老库升级后的真实形状：迁移把 scope 补成 ''、datasource_ids 补成 '[]'，
    // 只有 datasource_id / datasource_name 有值
    args: ["turn_old_scope", convId, "u_old_scope", 1, "老问题", DS, "老库", "", "[]", "success", 1000],
  });
  const [loaded] = await listTurns(convId, "u_old_scope");
  assert.deepEqual(loaded.datasourceIds, [DS]);
  assert.deepEqual(loaded.scope, {});
});

/* ================================================================== 归属与安全 */

console.log("\n[归属与安全]");

await test("别人的会话一律当不存在", async () => {
  const conv = await createConversation({ userId: USER, title: "私有" });
  assert.equal(await getConversation(conv.id, OTHER), null);
  assert.deepEqual(await listTurns(conv.id, OTHER), []);
  assert.deepEqual(await loadConversationHistory(conv.id, OTHER), []);
});

await test("会话列表只包含自己的会话", async () => {
  const mine = await createConversation({ userId: "u_list_me", title: "我的" });
  await createConversation({ userId: "u_list_other", title: "别人的" });
  const list = await listConversations("u_list_me");
  assert.equal(list.length, 1);
  assert.equal(list[0].id, mine.id);
});

await test("删除会话会连带删除其轮次", async () => {
  const conv = await createConversation({ userId: USER, title: "待删" });
  const t = await createTurn({ conversationId: conv.id, userId: USER, input: input("问") });
  await finishTurn({ id: t.id, status: "success", steps: [], phases: [], outcome: outcome("答"), durationMs: 1 });
  await deleteConversation(conv.id, USER);
  assert.equal(await getConversation(conv.id, USER), null);
  // 轮次也不该残留（会话已删，listTurns 返回空）
  assert.deepEqual(await listTurns(conv.id, USER), []);
});

/* ================================================================== 列表统计 */

console.log("\n[会话列表统计]");

await test("轮次数与最近摘要反映最后一轮", async () => {
  const conv = await createConversation({ userId: "u_stat", title: "统计" });
  const t1 = await createTurn({ conversationId: conv.id, userId: "u_stat", input: input("一") });
  await finishTurn({ id: t1.id, status: "success", steps: [], phases: [], outcome: outcome("第一条结论"), durationMs: 1 });
  const t2 = await createTurn({ conversationId: conv.id, userId: "u_stat", input: input("二") });
  await finishTurn({ id: t2.id, status: "success", steps: [], phases: [], outcome: outcome("第二条结论"), durationMs: 2 });
  await touchConversation(conv.id);

  const [row] = await listConversations("u_stat");
  assert.equal(row.turnCount, 2);
  assert.equal(row.lastSummary, "第二条结论");
});

await test("旧会话（只有 messages）仍能读出轮次与计数", async () => {
  const convId = "conv_legacy";
  await client.execute({
    sql: "INSERT INTO conversations (id, user_id, title, datasource_id, created_at, updated_at) VALUES (?,?,?,?,?,?)",
    args: [convId, "u_legacy", "旧会话", DS, 1000, 1000],
  });
  await client.execute({
    sql: "INSERT INTO messages (id, conversation_id, role, content, payload, created_at, seq) VALUES (?,?,?,?,?,?,?)",
    args: ["m1", convId, "user", "旧问题", "{}", 1000, 1],
  });
  await client.execute({
    sql: "INSERT INTO messages (id, conversation_id, role, content, payload, created_at, seq) VALUES (?,?,?,?,?,?,?)",
    args: [
      "m2",
      convId,
      "assistant",
      "旧回答正文",
      JSON.stringify({ title: "旧结论", explanation: "旧解释", sql: "SELECT 1", rows: [{ a: 1 }], columns: [{ name: "a", type: "Int" }] }),
      1000,
      2,
    ],
  });

  const turns = await listTurns(convId, "u_legacy");
  assert.equal(turns.length, 1, "旧消息应被重建成一轮");
  assert.equal(turns[0].question, "旧问题");
  assert.equal(turns[0].summary, "旧结论");
  assert.equal(turns[0].outcome?.dataset?.rows.length, 1);

  const [row] = await listConversations("u_legacy");
  assert.equal(row.turnCount, 1, "旧会话的轮次数应回落到 messages");
  assert.equal(row.lastSummary, "旧回答正文");
});

await test("新会话一旦有 turns，就不再回落到 messages", async () => {
  const conv = await createConversation({ userId: "u_mixed", title: "混合" });
  // 手工塞一条旧消息
  await client.execute({
    sql: "INSERT INTO messages (id, conversation_id, role, content, payload, created_at, seq) VALUES (?,?,?,?,?,?,?)",
    args: ["m3", conv.id, "assistant", "旧内容", "{}", 1000, 1],
  });
  const t = await createTurn({ conversationId: conv.id, userId: "u_mixed", input: input("新问题") });
  await finishTurn({ id: t.id, status: "success", steps: [], phases: [], outcome: outcome("新结论"), durationMs: 1 });
  await touchConversation(conv.id);

  const [row] = await listConversations("u_mixed");
  assert.equal(row.turnCount, 1, "有 turns 时只数 turns，不与 messages 相加");
  assert.equal(row.lastSummary, "新结论");
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);
rmSync(dir, { recursive: true, force: true });
if (failed > 0) process.exit(1);
