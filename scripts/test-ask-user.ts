/**
 * 内置 Agent 的提问能力（ask_user）· 离线单测（无需 LLM / 数据库）
 *
 *   npx tsx scripts/test-ask-user.ts
 *
 * 覆盖：
 *   - **不进 MCP**：`ALL_TOOLS` / tools/list 里没有 ask_user（外部 Agent 自带提问能力，暴露会冲突）
 *   - 工具只有内置 Agent 注册：`abiToolsExtension` 在 ctx.ask 缺失时不注册 ask_user
 *   - 状态机：提问 → 答复 / 超时 / 中止 / 本轮结束 / 无人可问 / 连续提问上限 / 并发只允许一个
 *   - 答复幂等：同一个问题第二次提交返回 false
 *   - 提示词里写了「能查到的不问」
 */
import assert from "node:assert/strict";
import { ALL_TOOLS, describeTools, toolNames } from "../src/server/tools/registry";
import {
  askUser,
  askUserInput,
  closeAskSession,
  getPendingQuestion,
  registerAskSession,
  resetAskSessions,
  submitAnswer,
  type AskSink,
  type QuestionEvent,
} from "../src/server/agent/ask-user";
import { adaptAskUserTool, abiToolsExtension } from "../src/server/agent/pi-tools";
import { buildAgentSystemPrompt } from "../src/server/agent/system-prompt";
import type { ToolContext } from "../src/server/tools/context";
import type { SessionUser } from "../src/server/auth";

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

/** 记录 sink 收到的事件，便于断言「UI 收到了什么」 */
function makeSink() {
  const questions: QuestionEvent[] = [];
  const answers: { id: string; answer: string }[] = [];
  const closed: { id: string; reason: string }[] = [];
  const sink: AskSink = {
    onQuestion: (q) => questions.push(q),
    onAnswer: (id, answer) => answers.push({ id, answer }),
    onClose: (id, reason) => closed.push({ id, reason }),
  };
  return { sink, questions, answers, closed };
}

const asUser = { id: "u1", name: "测试用户", isAdmin: false } as SessionUser;

/* ================================================================== 不暴露给 MCP */

console.log("\n[MCP 暴露面]");

await test("ALL_TOOLS 里没有 ask_user（MCP tools/list 看不到它）", () => {
  assert.equal(toolNames().includes("ask_user"), false);
  assert.ok(ALL_TOOLS.every((t) => t.name !== "ask_user"), "ask_user 不能出现在 MCP 工具注册表里");
});

await test("tools/list 的描述里没有 ask_user 的 schema", () => {
  const described = describeTools().map((t) => t.name);
  assert.ok(!described.includes("ask_user"), `MCP 描述了 ask_user：${described.join(",")}`);
  // 8 个数据工具仍在
  for (const name of ["list_datasources", "execute_sql", "export_data"]) {
    assert.ok(described.includes(name), `MCP 丢了 ${name}`);
  }
});

await test("没有提问通道时，Pi 扩展不注册 ask_user", () => {
  const registered: string[] = [];
  const pi = { registerTool: (t: { name: string }) => registered.push(t.name) } as never;
  const ctx = { user: asUser } as ToolContext; // 无 ask
  abiToolsExtension(ctx)(pi);
  assert.equal(registered.includes("ask_user"), false);
  assert.ok(registered.length >= 8, "ABI 数据工具应当仍然全部注册");
});

await test("有提问通道时，Pi 扩展额外注册 ask_user", () => {
  const registered: string[] = [];
  const pi = { registerTool: (t: { name: string }) => registered.push(t.name) } as never;
  const ctx = { user: asUser, ask: async () => ({ status: "unanswered" as const, reason: "unavailable" as const, message: "" }) };
  abiToolsExtension(ctx as unknown as ToolContext)(pi);
  assert.ok(registered.includes("ask_user"));
});

await test("ask_user 工具的入参 schema 能转成 JSON Schema（Pi 侧不会不可用）", () => {
  const tool = adaptAskUserTool({ user: asUser } as ToolContext);
  const schema = tool.parameters as { properties?: Record<string, unknown> };
  assert.ok(schema.properties?.question, "缺少 question 参数");
  assert.ok(schema.properties?.options, "缺少 options 参数");
});

/* ================================================================== 状态机 */

console.log("\n[提问状态机]");

await test("提问 → 答复：工具拿到用户的回答与选项序号", async () => {
  resetAskSessions();
  const { sink, questions } = makeSink();
  const session = registerAskSession("conv_a", sink);

  const pending = askUser(session, askUserInput.parse({ question: "按哪个月份统计？", options: ["本月", "上月"] }), {
    sessionId: "conv_a",
    turnId: "turn_1",
  });
  assert.equal(questions.length, 1, "应当立刻推一个问题给 UI");
  assert.deepEqual(questions[0].options, ["本月", "上月"]);
  assert.equal(getPendingQuestion("conv_a")?.id, questions[0].id);

  assert.equal(submitAnswer("conv_a", questions[0].id, "上月", "turn_1"), true);
  const out = await pending;
  assert.equal(out.status, "answered");
  if (out.status === "answered") {
    assert.equal(out.answer, "上月");
    assert.equal(out.index, 1, "选项序号应指向第二个");
  }
  assert.equal(getPendingQuestion("conv_a"), undefined, "答完就不该再有待答问题");
});

await test("同一个问题不能被答两次", async () => {
  resetAskSessions();
  const { sink, questions } = makeSink();
  const session = registerAskSession("conv_b", sink);
  const pending = askUser(session, { question: "选哪个库？" }, { sessionId: "conv_b", turnId: "t" });
  const id = questions[0].id;
  assert.equal(submitAnswer("conv_b", id, "A"), true);
  await pending;
  assert.equal(submitAnswer("conv_b", id, "B"), false);
});

await test("答错会话 / 答错轮次都交不上去", async () => {
  resetAskSessions();
  const { sink, questions } = makeSink();
  const session = registerAskSession("conv_c", sink);
  const pending = askUser(session, { question: "x" }, { sessionId: "conv_c", turnId: "turn_x" });
  const id = questions[0].id;
  assert.equal(submitAnswer("conv_other", id, "y"), false);
  assert.equal(submitAnswer("conv_c", id, "y", "turn_other"), false);
  closeAskSession(session);
  const out = await pending;
  assert.equal(out.status, "unanswered");
});

await test("本轮结束：等待中的提问立刻返回 run_ended，并向 UI 推 close", async () => {
  resetAskSessions();
  const { sink, closed } = makeSink();
  const session = registerAskSession("conv_d", sink);
  const pending = askUser(session, { question: "还查吗" }, { sessionId: "conv_d", turnId: "t" });
  closeAskSession(session);
  const out = await pending;
  assert.equal(out.status, "unanswered");
  if (out.status === "unanswered") assert.equal(out.reason, "run_ended");
  assert.equal(closed.length, 1, "UI 应当收到 close，卡片才不会一直转圈");
});

await test("用户中止（停止按钮）：返回 aborted，且不再等待", async () => {
  resetAskSessions();
  const { sink, closed } = makeSink();
  const session = registerAskSession("conv_e", sink);
  const ac = new AbortController();
  const pending = askUser(session, { question: "确认导出？" }, { sessionId: "conv_e", turnId: "t", signal: ac.signal });
  ac.abort();
  const out = await pending;
  assert.equal(out.status, "unanswered");
  if (out.status === "unanswered") assert.equal(out.reason, "aborted");
  assert.equal(closed.at(-1)?.reason, "aborted");
});

await test("没有交互会话（无 conversationId）：直接告诉模型问不了，不挂起", async () => {
  const out = await askUser(null, { question: "?" }, { sessionId: null, turnId: null });
  assert.equal(out.status, "unanswered");
  if (out.status === "unanswered") assert.equal(out.reason, "unavailable");
});

await test("同一会话同时只允许一个问题（并发第二个直接拒绝）", async () => {
  resetAskSessions();
  const { sink } = makeSink();
  const session = registerAskSession("conv_f", sink);
  const first = askUser(session, { question: "第一个" }, { sessionId: "conv_f", turnId: "t" });
  const second = await askUser(session, { question: "第二个" }, { sessionId: "conv_f", turnId: "t" });
  assert.equal(second.status, "unanswered");
  closeAskSession(session);
  await first;
});

await test("连续提问上限：超过 3 次后拒绝，并给出可执行的说明", async () => {
  resetAskSessions();
  const { sink, questions } = makeSink();
  const session = registerAskSession("conv_g", sink);
  for (let i = 0; i < 3; i++) {
    const p = askUser(session, { question: `第 ${i + 1} 问` }, { sessionId: "conv_g", turnId: "t" });
    submitAnswer("conv_g", questions[i].id, `答 ${i + 1}`);
    const out = await p;
    assert.equal(out.status, "answered");
  }
  const over = await askUser(session, { question: "第 4 问" }, { sessionId: "conv_g", turnId: "t" });
  assert.equal(over.status, "unanswered");
  if (over.status === "unanswered") assert.match(over.message, /不能再问了/);
});

await test("旧一轮晚结束时，不会把问题塞进新一轮的 UI", async () => {
  resetAskSessions();
  const oldSink = makeSink();
  const oldSession = registerAskSession("conv_h", oldSink.sink);
  oldSession.runId = "run_old";
  const oldPending = askUser(oldSession, { question: "旧问题" }, { sessionId: "conv_h", turnId: "t_old" });

  // 新一轮开始：登记新会话，旧等待应当被结束
  const newSink = makeSink();
  const newSession = registerAskSession("conv_h", newSink.sink);
  newSession.runId = "run_new";
  const out = await oldPending;
  assert.equal(out.status, "unanswered");
  assert.equal(newSink.questions.length, 0, "新一轮的 UI 不应收到任何问题");
  assert.equal(getPendingQuestion("conv_h"), undefined);
});

await test("问题 id 在多次提问之间不重复", async () => {
  resetAskSessions();
  const { sink, questions } = makeSink();
  const session = registerAskSession("conv_i", sink);
  for (let i = 0; i < 2; i++) {
    const p = askUser(session, { question: `q${i}` }, { sessionId: "conv_i", turnId: "t" });
    submitAnswer("conv_i", questions[i].id, "ok");
    await p;
  }
  assert.notEqual(questions[0].id, questions[1].id);
});

/* ================================================================== 提示词 */

console.log("\n[提示词纪律]");

await test("提示词说明 ask_user 是最后手段，平台能查到的不问", () => {
  const prompt = buildAgentSystemPrompt({ user: asUser, today: "2026-01-01" });
  assert.ok(prompt.includes("ask_user"), "提示词应当提到 ask_user");
  assert.match(prompt, /能查到.*不问/, "必须写明「平台能查到的不问」");
  assert.match(prompt, /假设/, "必须写明「能推断就先按默认继续并把假设写进结论」");
});

await test("提示词带上管理员配置的行数与看板日期限制", () => {
  const ask = buildAgentSystemPrompt({ user: asUser, today: "2026-01-01", queryMaxRows: 250 });
  assert.match(ask, /单次查询最多返回 250 行/);
  assert.doesNotMatch(ask, /单次查询最多返回 1000 行/);
  const chart = buildAgentSystemPrompt({
    user: asUser,
    mode: "chart",
    today: "2026-01-01",
    queryMaxRows: 250,
    dashboardDefaultDatePreset: "last_7d",
    dashboardMaxDateSpanDays: 30,
  });
  assert.match(chart, /单图最多 250 行/);
  assert.match(chart, /日期筛选一次跨度最长 30 天/);
  assert.match(chart, /看板默认日期范围为 last_7d/);
});

/* ================================================================== 汇总 */

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
