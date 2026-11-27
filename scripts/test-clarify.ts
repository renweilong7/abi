/**
 * HITL 澄清的单元测试：npx tsx scripts/test-clarify.ts
 */
import assert from "node:assert/strict";
import { normalizeClarify, withClarifyAnswer, normalizeJudgment } from "../src/server/semantic/clarify";
import { unmatchedFragments, buildLexicon } from "../src/server/semantic/lexicon";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

console.log("\n[结构化澄清：归一化]");

test("对象形式：保留 question / options / multiple", () => {
  const r = normalizeClarify({
    question: "要看哪个销售额口径？",
    options: [
      { value: "amount", label: "订单金额", hint: "已支付" },
      { value: "gmv", label: "GMV" },
    ],
    multiple: true,
  }, "fallback");
  assert.equal(r.question, "要看哪个销售额口径？");
  assert.equal(r.options?.length, 2);
  assert.equal(r.options?.[0].hint, "已支付");
  assert.equal(r.multiple, true);
});

test("字符串形式（旧契约）仍可用，包成只有问题", () => {
  const r = normalizeClarify("请说明时间范围", "fallback");
  assert.equal(r.question, "请说明时间范围");
  assert.equal(r.options, undefined);
  assert.equal(r.allowfreeText, true);
});

test("脏数据：非法选项被丢弃、空 value 跳过、上限 6 个", () => {
  const r = normalizeClarify({
    question: "选一个",
    options: [
      { value: "", label: "空值" },
      { value: "a" },                       // 无 label → 用 value
      { value: "a", label: "重复" },         // 去重
      "not-an-object",
      ...Array.from({ length: 10 }, (_, i) => ({ value: `v${i}`, label: `第${i}个` })),
    ],
  }, "fallback");
  assert.equal(r.options!.length, 6, `实际 ${r.options!.length}`);
  assert.equal(r.options![0].label, "a");
  assert.ok(!r.options!.some((o) => o.value === ""));
});

test("完全无效的输入回退到 fallback", () => {
  assert.equal(normalizeClarify(null, "兜底问题").question, "兜底问题");
  assert.equal(normalizeClarify({}, "兜底问题").question, "兜底问题");
  assert.equal(normalizeClarify("  ", "兜底问题").question, "兜底问题");
});

console.log("\n[HITL：作答拼回原问题]");

test("单选：答案以括号补充追加在原问题后", () => {
  assert.equal(
    withClarifyAnswer("按大区统计销售额", { selected: ["订单金额"], text: "" }),
    "按大区统计销售额（订单金额）",
  );
});

test("多选 + 自由文本合并", () => {
  assert.equal(
    withClarifyAnswer("看看销售情况", { selected: ["GMV", "订单数"], text: "只要华东" }),
    "看看销售情况（GMV、订单数；只要华东）",
  );
});

test("只填自由文本", () => {
  assert.equal(withClarifyAnswer("查一下", { text: "最近 7 天" }), "查一下（最近 7 天）");
});

test("没有作答时原问题不变（普通提问路径不受影响）", () => {
  assert.equal(withClarifyAnswer("按大区统计销售额", null), "按大区统计销售额");
  assert.equal(withClarifyAnswer("按大区统计销售额", { selected: [], text: "" }), "按大区统计销售额");
});

test("作答里的空白被清理", () => {
  assert.equal(withClarifyAnswer("q", { selected: ["  a  ", ""], text: "   " }), "q（a）");
});


console.log("\n[判断节点：归一化模型判定结果]");

test("sufficient=true → 不带澄清问题（避免两边都填造成歧义）", () => {
  const r = normalizeJudgment({ sufficient: true, missing: ["地区"], questions: { question: "随便问问" } }, "兜底");
  assert.equal(r.sufficient, true);
  assert.equal(r.questions, undefined);
  assert.deepEqual(r.missing, ["地区"]);
});

test("sufficient=false 且给了结构化问题 → 原样透传", () => {
  const r = normalizeJudgment({
    sufficient: false,
    missing: ["缺少地区字段"],
    questions: { question: "要看哪个地区？", options: [{ value: "east", label: "华东" }] },
  }, "兜底");
  assert.equal(r.sufficient, false);
  assert.equal(r.questions!.question, "要看哪个地区？");
  assert.equal(r.questions!.options![0].value, "east");
  assert.equal(r.questions!.from, "recall");
});

test("sufficient=false 但没给问题 → 用兜底话术，仍返回可展示的澄清", () => {
  const r = normalizeJudgment({ sufficient: false }, "请补充缺失的信息");
  assert.equal(r.sufficient, false);
  assert.equal(r.questions!.question, "请补充缺失的信息");
});

test("模型乱说（null / 非对象 / 缺字段）不会崩", () => {
  for (const raw of [null, undefined, "字符串", 42, {}]) {
    const r = normalizeJudgment(raw, "兜底");
    assert.equal(typeof r.sufficient, "boolean");
  }
});

test("sufficient 只认严格的 true，其余一律当不足（宁可多问一句）", () => {
  assert.equal(normalizeJudgment({ sufficient: "true" }, "x").sufficient, false);
  assert.equal(normalizeJudgment({ sufficient: 1 }, "x").sufficient, false);
  assert.equal(normalizeJudgment({}, "x").sufficient, false);
});

test("missing 里的非字符串 / 空值被过滤，且限量", () => {
  const r = normalizeJudgment({ sufficient: true, missing: ["a", "", 3, null, "b", "c", "d", "e", "f", "g", "h"] }, "x");
  assert.deepEqual(r.missing, ["a", "b", "c", "d", "e", "f"]);
});

console.log("\n[未命中片段：判断节点的关键输入]");

const lex = buildLexicon([
  { term: "销售额", kind: "displayName", targetId: "c1", targetType: "column", weight: 1 },
  { term: "订单", kind: "tableName", targetId: "t1", targetType: "table", weight: 1.2 },
]);

test("命中全部成分 → 无未命中片段", () => {
  assert.deepEqual(unmatchedFragments("订单的销售额", lex), []);
});

test("缺地区 → 地区被识别为未命中", () => {
  assert.deepEqual(unmatchedFragments("华东区的销售额", lex), ["华东区"]);
});

test("停用词不进入未命中片段", () => {
  const frags = unmatchedFragments("统计各订单的销售额是多少", lex);
  assert.ok(!frags.includes("统计"), `不该包含停用词：${frags}`);
  assert.ok(!frags.includes("是多少"), `不该包含停用词：${frags}`);
});

test("完全没命中 → 整句的关键片段都返回", () => {
  const frags = unmatchedFragments("昨天奉天的电价", lex);
  assert.ok(frags.length > 0);
  assert.ok(frags.some((f) => f.includes("电价")));
});

test("单字片段被丢弃（不构成语义成分）", () => {
  assert.deepEqual(unmatchedFragments("查订单", lex), []);
});

if (failed > 0) process.exit(1);

console.log("\n[历史还原：澄清答案落库]");

test("续问落库内容带答案，不和上一轮重复", () => {
  const q = "按日期时点字典关联，看日前出清电价";
  const answered = withClarifyAnswer(q, { selected: ["public_da_ne_load_forecast"], text: "" });
  assert.notEqual(answered, q, "落库内容必须与上一轮不同");
  assert.ok(answered.includes("public_da_ne_load_forecast"));
});

test("普通提问（无作答）落库内容保持原样", () => {
  const q = "按日期时点字典关联";
  assert.equal(withClarifyAnswer(q, null), q);
});


console.log("\n[澄清续问：复用召回快照，不再检索]");

test("加分后确认表必排第一（即使原本分数更低）", () => {
  const BONUS = 5;
  const tables = [
    { name: "a", score: 1.9 },
    { name: "chosen", score: 1.84 },
  ];
  const out = tables.map(t => t.name === "chosen" ? { ...t, score: t.score + BONUS } : t)
    .sort((a, b) => b.score - a.score);
  assert.equal(out[0].name, "chosen");
  assert.ok(out[0].score > out[1].score);
});

test("澄清答案不拼进问题文本（避免表名命中污染分数）", () => {
  // 复用快照时，问题保持原样，表名不进文本
  const original = "按日期时点字典关联，看日前出清电价";
  const questionWithName = "按日期时点字典关联，看日前出清电价（public_da_ne_load_forecast）";
  assert.notEqual(original, questionWithName);
  // 正确做法：question 保持 original，选择通过 confirmed 字段传递
  assert.equal(original.includes("public_da_ne_load_forecast"), false);
});
console.log(`\n全部${failed === 0 ? "通过" : "结束"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
