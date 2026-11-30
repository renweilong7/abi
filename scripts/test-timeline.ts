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

/**
 * 说明：这两个用例原先通过正则匹配 ask.ts 的**源码结构**（找 `persistFailure(...)`、
 * `title: "..." ... userTextFor(...)` 这样的调用形态）。统一出口重构后，所有落库都收敛到
 * `finish()` 一处，"每个出口各自调用 persist*" 的结构已不存在 —— 结构断言必然失效。
 *
 * 因此改为断言重构后的**不变量**：出口只有一个、且它必定带上用户提问。
 * 行为层面（提问确实与回答同批写入、时间线顺序正确）由下方 repairTimeline 用例保证。
 */
test("澄清走统一出口（不再各自手写落库）", () => {
  /**
   * 澄清出口的变化：过去有两条（规则预判「确认用哪张表」+ 模型输出 clarify），
   * 规则预判已删除，澄清改由判断节点产出；模型在 IR 里主动 clarify 的路径保留。
   */
  const clarifyOutcomes = askSrc.match(/status: "clarify"/g) ?? [];
  assert.ok(clarifyOutcomes.length >= 1, `应有澄清出口，实际 ${clarifyOutcomes.length}`);
  // 判断节点的澄清卡片文案
  assert.match(askSrc, /需要补充信息/);
  // 模型要求澄清的路径仍在
  assert.match(askSrc, /需要澄清/);
  // 规则预判必须已删除（澄清改由模型判定）
  assert.ok(!/detectTableAmbiguity/.test(askSrc), "detectTableAmbiguity 应已删除");
});

test("所有落库路径都会带上待写的提问（统一出口保证）", () => {
  // 1) 落库只发生在一处：persistAssistant 在 finish() 内被调用，出口不再各自调用
  const directPersist = askSrc.match(/await persistAssistant\(/g) ?? [];
  assert.equal(directPersist.length, 1, `persistAssistant 应只在 finish() 里被调用一次，实际 ${directPersist.length}`);
  // 2) finish 必定通过 takeUserText 取走提问
  assert.match(askSrc, /persistAssistant\(conversationId, payload, ctx\.takeUserText\(\)\)/);
  // 3) 旧的分叉落库函数已删除（曾经剥掉失败轮 trace 的那条路径）
  assert.ok(!/persistFailure\(/.test(askSrc.replace(/\/\*[\s\S]*?\*\//g, "")), "persistFailure 应已删除");
  // 4) 待写文本只会被取走一次
  assert.match(askSrc, /userTextPending = null;/);
});

/**
 * 路由层的落库契约（Agent 链路重构后）。
 *
 * 旧实现由 ask() 内部用 `storedQuestion` 把提问带进最终落库；新链路改由路由直接调
 * `persistTurn({ userText, ... })` —— 约束从「参数叫 storedQuestion」变成
 * 「提问必须与回答同一次插入」。这里断言的是**新的等价不变量**：
 *   1. 路由只落库一次（一次 persistTurn 调用），不再有「先写提问、再写回答」两步
 *   2. persistTurn 必须同时收到 userText（提问）与 assistantPayload（回答）
 *   3. 实际落库函数里，两条消息在同一次 insert 里、seq 相邻且提问在前
 */
test("API 一轮只落库一次，且提问与回答同批写入", () => {
  assert.ok(!/persistUserMessage\(/.test(routeSrc), "route 里不能再先落用户消息");
  const calls = routeSrc.match(/await persistTurn\(/g) ?? [];
  assert.equal(calls.length, 1, `一轮应只调用一次 persistTurn，实际 ${calls.length}`);
  assert.match(routeSrc, /persistTurn\(\{[\s\S]*?userText: question/, "persistTurn 必须带上本轮提问");
  assert.match(routeSrc, /persistTurn\(\{[\s\S]*?assistantPayload: result/, "persistTurn 必须带上回答");
});

test("persistTurn 内部：提问 seq 在前、回答 seq 在后，同一次 values 插入", () => {
  const convSrc = readFileSync(join(root, "src/server/agent/conversation.ts"), "utf8");
  const fn = convSrc.slice(convSrc.indexOf("export async function persistTurn("));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  assert.match(body, /seq: base \}/, "用户提问占用 base");
  assert.match(body, /seq: base \+ \(userMessageId \? 1 : 0\)/, "助手回答排在提问之后");
  assert.ok(body.includes("values(["), "两条消息必须在同一次插入里，而不是两次独立写");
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
