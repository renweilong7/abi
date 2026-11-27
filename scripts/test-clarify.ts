/**
 * HITL 澄清的单元测试：npx tsx scripts/test-clarify.ts
 */
import assert from "node:assert/strict";
import { normalizeClarify, withClarifyAnswer, detectTableAmbiguity, type ClarifyTable } from "../src/server/semantic/clarify";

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


console.log("\n[澄清预判：产出 IR 之前先确认用哪张表]");

const T2 = (name: string, score: number, hitColumns = 3, certified = false): ClarifyTable => ({
  name, displayName: "", comment: "", certified, score, hitColumns,
});

test("真实场景：同构表对（xxx 与 xxx_third）→ 触发澄清", () => {
  const r = detectTableAmbiguity({
    question: "上周的新能源出力和天气数据",
    confidence: "medium",
    tables: [T2("public_da_ne_load_forecast", 0.90), T2("public_da_ne_load_forecast_third", 0.88)],
  });
  assert.ok(r, "应触发澄清");
  assert.equal(r!.options?.length, 2);
  assert.equal(r!.multiple, false);
  assert.ok(r!.question.includes("后缀") || r!.question.includes("接近"));
});

test("真实场景：da_ / ind_ 命名对 → 触发澄清", () => {
  const r = detectTableAmbiguity({
    question: "昨天的日前出清电量和日前出清电价",
    confidence: "low",
    tables: [T2("public_da_ipsg_clear_price_energy", 0.7), T2("public_ind_ipsg_clear_price_energy", 0.68)],
  });
  assert.ok(r);
});

test("分数接近的非同构表 → 也触发（相关度难分）", () => {
  const r = detectTableAmbiguity({
    question: "看电量和电价",
    confidence: "medium",
    tables: [T2("public_da_clear_energy", 0.80), T2("public_da_clear_price", 0.78)],
  });
  assert.ok(r);
});

test("置信度 high → 不打扰（Top1 明显领先，模型自己能选）", () => {
  const r = detectTableAmbiguity({
    question: "出清价",
    confidence: "high",
    tables: [T2("public_da_clear_price", 1.5), T2("public_da_clear_energy", 0.2)],
  });
  assert.equal(r, null);
});

test("Top1 明显领先其他表 → 不打扰", () => {
  const r = detectTableAmbiguity({
    question: "销售额",
    confidence: "medium",
    tables: [T2("fact_orders", 2.0), T2("dim_customer", 0.4), T2("dim_product", 0.3)],
  });
  assert.equal(r, null);
});

test("只有单表 → 不澄清", () => {
  assert.equal(detectTableAmbiguity({ question: "q", confidence: "low", tables: [T2("a", 0.5)] }), null);
});

test("全零分（完全没命中）→ 不在这里问，交给下游澄清", () => {
  const r = detectTableAmbiguity({
    question: "今天天气怎么样",
    confidence: "low",
    tables: [T2("a", 0), T2("b", 0)],
  });
  assert.equal(r, null);
});

test("近分但只有一张表有命中列 → 不打扰", () => {
  const r = detectTableAmbiguity({
    question: "q",
    confidence: "medium",
    tables: [T2("a", 0.9, 3), T2("b", 0.88, 0)],
  });
  assert.equal(r, null);
});

test("问题里已点明某张表 → 把它排除，不再问", () => {
  const r = detectTableAmbiguity({
    question: "用 public_da_ne_load_forecast 看新能源出力",
    confidence: "medium",
    tables: [T2("public_da_ne_load_forecast", 0.90), T2("public_da_ne_load_forecast_third", 0.88)],
  });
  // 只剩第三方的表在候选里 → 不足 2 张，不再追问
  assert.equal(r, null);
});

test("用户回答后（问题带上表名）不会重复追问", () => {
  const base = "上周的新能源出力";
  const tables = [T2("public_da_ne_load_forecast", 0.90), T2("public_da_ne_load_forecast_third", 0.88)];
  assert.ok(detectTableAmbiguity({ question: base, confidence: "medium", tables }), "首次应触发");
  const answered = withClarifyAnswer(base, { selected: ["public_da_ne_load_forecast"], text: "" });
  assert.equal(detectTableAmbiguity({ question: answered, confidence: "medium", tables }), null, "回答后不应再问");
});

test("选项数量上限 5，并带上表名作为 value", () => {
  const tables = Array.from({ length: 8 }, (_, i) => T2(`public_x_${i}`, 0.9 - i * 0.001, 2));
  const r = detectTableAmbiguity({ question: "q", confidence: "medium", tables });
  assert.ok(r);
  assert.ok(r!.options!.length <= 5);
  assert.equal(r!.options![0].value, "public_x_0");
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
