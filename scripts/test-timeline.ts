/**
 * 会话时间线顺序的测试：npx tsx scripts/test-timeline.ts
 *
 * 回归的 bug：澄清轮的卡片出现在它对应的提问**上面**，
 * 刷新历史后看起来像「还没提问就先问你用哪张表」。
 *
 * 两个层面：
 *   1. 服务端：同一轮的提问与回答必须在同一次插入里按先后落库（seq 相邻且提问在前）
 *   2. 前端：读序修复把「回答 → 提问」的旧轮次调回「提问 → 回答」
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) {
    failed++;
    const msg = (e as Error).message;
    console.error(`  ✗ ${name}\n    ${msg.length > 300 ? `${msg.slice(0, 300)}…` : msg}`);
  }
}

const root = join(import.meta.dirname, "..");
const askSrc = readFileSync(join(root, "src/server/semantic/ask.ts"), "utf8");
const routeSrc = readFileSync(join(root, "src/app/api/ask/route.ts"), "utf8");
const wsSrc = readFileSync(join(root, "src/app/(console)/ask/ask-workspace.tsx"), "utf8");

console.log("\n[服务端：提问与回答同批落库]");

test("persistAssistant 支持带上本轮提问，并在一次 values 里按先后写入", () => {
  const fn = askSrc.slice(askSrc.indexOf("async function persistAssistant("));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  assert.match(body, /userText\?: string/);
  assert.match(body, /seq: base \}/, "用户提问占用 base");
  assert.match(body, /seq: base \+ \(userMessageId \? 1 : 0\)/, "助手回答排在提问之后");
  assert.ok(body.includes("values(["), "两条消息必须在同一次插入里，而不是两次独立写");
});

test("澄清分支把提问与卡片一起写入（不再只写卡片）", () => {
  // 召回阶段的澄清预判
  assert.match(askSrc, /title: "需要你确认用哪张表"[\s\S]{0,300}?\}, userTextFor\(conversationId!\)\)/);
  // 模型要求澄清
  assert.match(askSrc, /title: "需要澄清"[\s\S]{0,300}?\}, userTextFor\(conversationId!\)\)/);
});

test("所有落库路径都会带上待写的提问（成功 / 失败 / 拦截 / 直接回答）", () => {
  const failureCalls = askSrc.match(/persistFailure\(conversationId!, payload as AskResult & \{ status: "(blocked|error)" \}, userTextFor\(conversationId!\)\)/g) ?? [];
  assert.ok(failureCalls.length >= 7, `失败/拦截分支应全部带上提问，实际 ${failureCalls.length}`);
  assert.match(askSrc, /persistAssistant\(conversationId!, payload as AskResult, userTextFor\(conversationId!\)\)/);
  assert.match(askSrc, /persistAssistant\(conversationId, payload, userTextFor\(conversationId!?\)\)/, "answerDirectly 的直接回答分支");
  // 待写文本只会被取走一次
  assert.match(askSrc, /userTextPending = null;/);
});

test("API 不再预写用户消息（那是顺序错位的根因）", () => {
  assert.ok(!/persistUserMessage\(/.test(routeSrc), "route 里不能再先落用户消息");
  assert.match(routeSrc, /storedQuestion: storedText/);
});

test("答复耗时仍按本轮开始时间算，不被落库顺序拖长", () => {
  assert.match(askSrc, /startedAt\?: number;/);
  assert.match(askSrc, /createdAt: r\.startedAt != null \? Math\.floor\(r\.startedAt \/ 1000\) : nowSeconds\(\)/);
});

console.log("\n[前端：读序修复]");

/*
 * 把 repairTimeline 从 tsx 源码里取出来直接跑（纯函数，不依赖 React）。
 * 避免为了一行断言在测试里引入前端运行时。
 */
function loadRepair(): (items: unknown[]) => unknown[] {
  const start = wsSrc.indexOf("function repairTimeline(");
  assert.ok(start > 0, "找不到 repairTimeline");
  const end = wsSrc.indexOf("\n}\n", start) + 3;
  // 去掉 TS 类型标注，只留下运行时所需的函数体
  const code = wsSrc
    .slice(start, end)
    .replace(/const out: ChatItem\[\] =/g, "const out =")
    .replace(/\(items: ChatItem\[\]\): ChatItem\[\] \{/g, "(items) {");
  // eslint-disable-next-line no-new-func
  return new Function(`${code}\nreturn repairTimeline;`)() as (items: unknown[]) => unknown[];
}

type Item = { kind: "user" | "assistant"; id: string; text?: string; result?: { question?: string } };
const u = (id: string, text: string): Item => ({ kind: "user", id, text });
const a = (id: string, question?: string): Item => ({ kind: "assistant", id, result: { question } });
const ids = (items: unknown[]) => (items as Item[]).map((i) => i.id);
const repairTimeline = loadRepair();

test("真实故障：澄清卡片排在提问之前 → 修复为提问在前", () => {
  const q = "按日期时点字典关联，看日前出清电价、出清电量与新能源出力预测";
  const out = repairTimeline([a("card", q), u("u1", q)]);
  assert.deepEqual(ids(out), ["u1", "card"]);
});

test("澄清续问（作答后的问题文本以原问题开头）也能对回原位", () => {
  const q = "看日前出清电价";
  const out = repairTimeline([a("card", q), u("u2", `${q}（public_da_ne_load_forecast）`)]);
  assert.deepEqual(ids(out), ["u2", "card"]);
});

test("正常顺序不动", () => {
  const q = "上月销售额";
  assert.deepEqual(ids(repairTimeline([u("u1", q), a("a1", q)])), ["u1", "a1"]);
});

test("问题是另一件事时不乱挪", () => {
  assert.deepEqual(ids(repairTimeline([a("a1", "上月销售额"), u("u1", "本月退货率")])), ["a1", "u1"]);
});

test("多轮混排：只调整真正错位的那一轮", () => {
  const q1 = "问题一";
  const q2 = "问题二";
  const out = repairTimeline([u("u1", q1), a("a1", q1), a("card2", q2), u("u2", q2), a("a2", q2)]);
  assert.deepEqual(ids(out), ["u1", "a1", "u2", "card2", "a2"]);
});

test("历史还原会经过读序修复", () => {
  assert.match(wsSrc, /setItems\(repairTimeline\(chats\)\)/);
});

test("在只读的历史澄清卡片上作答时，把问题补回去", () => {
  assert.match(wsSrc, /const precededByQuestion = idx > 0 && items\[idx - 1\]\?\.kind === "user";/);
  assert.match(wsSrc, /submit\(result\.question, ans, \{ appendQuestion: !precededByQuestion \}\)/);
});

if (failed > 0) {
  console.error(`\n${failed} 个用例失败，${passed} 个通过`);
  process.exit(1);
}
console.log(`\n全部通过（${passed}）`);
