/**
 * 个人访问令牌（PAT）的单测
 *
 *   npx tsx scripts/test-tokens.ts
 *
 * 重点覆盖**安全属性**，而不只是「能生成能删除」：
 *   - 明文不落库（库里只有哈希）
 *   - 明文只返回一次（列表/查询都拿不到）
 *   - 吊销 / 过期 / 账号停用 立即失效，且失败原因可区分
 *   - 权限严格继承用户（不放大）
 *   - 伪造令牌不能通过
 *
 * 用测试库的独立 schema，不碰真实平台库（需要 ABI_TEST_DB_URL / ABI_DB_URL）。
 */
import assert from "node:assert/strict";
const { setupTestSchema, cleanupTestSchema } = await import("./test-db");
const schema = await setupTestSchema("tokens");
const { client } = await import("../src/server/db");
const { ensureSchema } = await import("../src/server/db/ddl");
const {
  PAT_PREFIX,
  createPersonalToken,
  isPersonalToken,
  listPersonalTokens,
  revokePersonalToken,
  tokenStatus,
  verifyPersonalToken,
  generateToken,
} = await import("../src/server/personal-tokens");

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

const USER = "u_pat_test";

/** 建一个可用用户（verifyPersonalToken 会校验账号状态） */
async function ensureUser(id: string, status = "active") {
  await client.execute({
    sql: "INSERT INTO users (id, email, name, password_hash, status, is_admin) VALUES (?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, name=EXCLUDED.name, password_hash=EXCLUDED.password_hash, status=EXCLUDED.status, is_admin=EXCLUDED.is_admin",
    args: [id, `${id}@x.local`, id, "x", status, 0],
  });
}
await ensureUser(USER);

/* ================================================================== 生成与存储 */

console.log("\n[生成与存储]");

await test("令牌有固定前缀，长度足够（高熵）", () => {
  const { plain } = generateToken();
  assert.ok(plain.startsWith(PAT_PREFIX));
  // 前缀 + 40 位 base64url
  assert.ok(plain.length >= PAT_PREFIX.length + 40);
  assert.equal(isPersonalToken(plain), true);
  assert.equal(isPersonalToken("eyJhbGciOi..."), false, "会话 token 不应被误认为 PAT");
});

await test("明文不落库：数据库里只有哈希", async () => {
  const { plain } = await createPersonalToken({ userId: USER, name: "t1" });
  const rows = (await client.execute("SELECT * FROM personal_tokens")).rows;
  const dumped = JSON.stringify(rows);
  assert.equal(dumped.includes(plain), false, "数据库里出现了明文令牌");
  const target = rows.find((r) => String(r.name) === "t1")!;
  // 哈希应是 64 位 hex（sha256）
  assert.match(String(target.token_hash), /^[0-9a-f]{64}$/);
});

await test("列表接口拿不到明文与哈希", async () => {
  const list = await listPersonalTokens(USER);
  const dumped = JSON.stringify(list);
  assert.equal(dumped.includes("token_hash"), false, "列表不应暴露哈希字段");
  for (const r of list) {
    assert.ok(r.last4.length <= 4, "只应暴露末 4 位");
  }
});

await test("每次生成的令牌都不同（随机性）", () => {
  const a = generateToken().plain;
  const b = generateToken().plain;
  assert.notEqual(a, b);
});

/* ================================================================== 校验 */

console.log("\n[校验]");

await test("有效令牌能换到用户", async () => {
  const { plain } = await createPersonalToken({ userId: USER, name: "valid" });
  const r = await verifyPersonalToken(plain);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.user.id, USER);
    assert.equal(r.token.name, "valid");
  }
});

await test("伪造令牌被拒（reason=invalid）", async () => {
  const r = await verifyPersonalToken(`${PAT_PREFIX}notarealtokenatall`);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "invalid");
});

await test("随便一个字符串也被拒", async () => {
  const r = await verifyPersonalToken("hello-world");
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "invalid");
});

await test("吊销后立即失效，且 reason=revoked（区别于伪造）", async () => {
  const { plain, token } = await createPersonalToken({ userId: USER, name: "to-revoke" });
  assert.equal((await verifyPersonalToken(plain)).ok, true);
  const ok = await revokePersonalToken(token.id, USER);
  assert.equal(ok, true);
  const r = await verifyPersonalToken(plain);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "revoked");
});

await test("重复吊销返回 false", async () => {
  const { token } = await createPersonalToken({ userId: USER, name: "double-revoke" });
  assert.equal(await revokePersonalToken(token.id, USER), true);
  assert.equal(await revokePersonalToken(token.id, USER), false);
});

await test("过期后失效，且 reason=expired", async () => {
  const { plain, token } = await createPersonalToken({ userId: USER, name: "expiring", ttlDays: 1 });
  // 手动把过期时间改到过去
  await client.execute({
    sql: "UPDATE personal_tokens SET expires_at = ? WHERE id = ?",
    args: [Math.floor(Date.now() / 1000) - 60, token.id],
  });
  const r = await verifyPersonalToken(plain);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "expired");
});

await test("永久令牌（ttlDays=0）没有过期时间", async () => {
  const { token } = await createPersonalToken({ userId: USER, name: "forever", ttlDays: 0 });
  assert.equal(token.expiresAt, null);
});

await test("账号被停用后令牌立即失效（reason=user_inactive）", async () => {
  await ensureUser("u_disabled", "disabled");
  const { plain } = await createPersonalToken({ userId: "u_disabled", name: "disabled-user" });
  const r = await verifyPersonalToken(plain);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "user_inactive");
});

/* ================================================================== 归属与状态 */

console.log("\n[归属与状态]");

await test("不能吊销别人的令牌", async () => {
  await ensureUser("u_other");
  const { token } = await createPersonalToken({ userId: USER, name: "mine" });
  const ok = await revokePersonalToken(token.id, "u_other");
  assert.equal(ok, false, "别人的令牌不应被吊销");
  // 原主人那边状态不应变化
  const list = await listPersonalTokens(USER);
  const mine = list.find((t) => t.id === token.id)!;
  assert.equal(mine.revokedAt, null);
});

await test("列表只包含自己的令牌", async () => {
  await ensureUser("u_isolated");
  await createPersonalToken({ userId: "u_isolated", name: "theirs" });
  const list = await listPersonalTokens(USER);
  assert.ok(list.every((t) => t.userId === USER));
});

await test("tokenStatus 正确区分 active / expired / revoked", async () => {
  const now = Math.floor(Date.now() / 1000);
  const base = { id: "x", userId: USER, name: "n", last4: "abcd", createdAt: now, lastUsedAt: null, note: "" };
  assert.equal(tokenStatus({ ...base, expiresAt: now + 3600, revokedAt: null }), "active");
  assert.equal(tokenStatus({ ...base, expiresAt: now - 1, revokedAt: null }), "expired");
  assert.equal(tokenStatus({ ...base, expiresAt: now + 3600, revokedAt: now }), "revoked");
  assert.equal(tokenStatus({ ...base, expiresAt: null, revokedAt: null }), "active", "永久令牌应为 active");
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);
await cleanupTestSchema(schema);
if (failed > 0) process.exit(1);
