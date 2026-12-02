/**
 * 业务粒度 单测：npx tsx scripts/test-grain.ts
 *
 * 只测纯逻辑（不需要数据库）：
 *   - 存储格式的解析：脏数据 / 老库自由文本 必须退化成空，不能抛异常
 *   - 写入口的校验：至少一列、字段必须启用、不许重复、保留勾选顺序
 *   - 展示格式
 */
import assert from "node:assert/strict";
import { formatGrainKeys, parseGrainKeys, serializeGrainKeys, validateGrainKeys } from "../src/server/govern/grain";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

console.log("\n[解析：读路径容忍脏数据]");
test("正常数组", () => {
  assert.deepEqual(parseGrainKeys('["order_no","sku_id"]'), ["order_no", "sku_id"]);
});
test("单列", () => {
  assert.deepEqual(parseGrainKeys('["order_id"]'), ["order_id"]);
});
test("空值 / null → 空数组", () => {
  assert.deepEqual(parseGrainKeys(""), []);
  assert.deepEqual(parseGrainKeys(null), []);
  assert.deepEqual(parseGrainKeys(undefined), []);
  assert.deepEqual(parseGrainKeys("   "), []);
});
test("老库自由文本 → 空数组（不猜列名）", () => {
  assert.deepEqual(parseGrainKeys("一行 = 一个订单（order_id）"), []);
});
test("坏 JSON / 非数组 → 空数组，不抛异常", () => {
  assert.deepEqual(parseGrainKeys('[not json'), []);
  assert.deepEqual(parseGrainKeys('{"a":1}'), []);
  assert.deepEqual(parseGrainKeys("123"), []);
});
test("去重并保留首次出现的顺序", () => {
  assert.deepEqual(parseGrainKeys('["b","a","b","c","a"]'), ["b", "a", "c"]);
});
test("数组里的非字符串 / 空串被丢弃", () => {
  assert.deepEqual(parseGrainKeys('["a",1,null,"",  "b"]'), ["a", "b"]);
});

console.log("\n[序列化与展示]");
test("序列化后可原样解析回来", () => {
  const keys = ["order_no", "sku_id"];
  assert.deepEqual(parseGrainKeys(serializeGrainKeys(keys)), keys);
});
test("展示用 + 连接", () => {
  assert.equal(formatGrainKeys(["order_id"]), "order_id");
  assert.equal(formatGrainKeys(["order_no", "sku_id"]), "order_no + sku_id");
  assert.equal(formatGrainKeys([]), "");
});

console.log("\n[校验：写路径明确拒绝]");
const available = new Set(["order_id", "order_no", "sku_id", "amount"]);
test("合法单列", () => {
  assert.deepEqual(validateGrainKeys(["order_id"], available), { keys: ["order_id"] });
});
test("合法复合键，保留勾选顺序（不被排序）", () => {
  assert.deepEqual(validateGrainKeys(["sku_id", "order_no"], available), { keys: ["sku_id", "order_no"] });
});
test("空数组 → 拒绝（清除应走显式分支）", () => {
  assert.ok(validateGrainKeys([], available).err);
});
test("不是数组 → 拒绝", () => {
  assert.ok(validateGrainKeys("order_id", available).err);
  assert.ok(validateGrainKeys(null, available).err);
});
test("包含不存在或已停用的列 → 拒绝并点名", () => {
  const r = validateGrainKeys(["order_id", "ghost"], available);
  assert.ok(r.err);
  assert.match(r.err!, /ghost/);
  assert.doesNotMatch(r.err!, /order_id/);
});
test("重复列 → 拒绝", () => {
  assert.ok(validateGrainKeys(["order_id", "order_id"], available).err);
});
test("首尾空白被去掉", () => {
  assert.deepEqual(validateGrainKeys([" order_id "], available), { keys: ["order_id"] });
});
test("只有空串 / 非字符串 → 视为没选", () => {
  assert.ok(validateGrainKeys(["", "  "], available).err);
  assert.ok(validateGrainKeys([1, 2], available).err);
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
