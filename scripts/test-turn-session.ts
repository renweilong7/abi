/**
 * 轮次会话复用 + 上下文落库 · 离线单测（无需 LLM / 数据库连接）
 *
 *   npx tsx scripts/test-turn-session.ts
 *
 * 覆盖本次修复的核心语义（对应「模型重复提问」的线上 bug）：
 *   1. `ask_user` 挂着时 `session.prompt()` 不返回 —— 这是「作答能唤醒同一轮」的前提
 *   2. 作答后同一个 session 继续，**模型在 toolResult 里看到答案**，不再重复提问
 *   3. 消息可序列化落库、可反序列化重建 session（跨进程恢复）
 *   4. 进程内会话登记表：登记 / 取用 / 释放 / 按 turnId 定位
 *   5. 轮次登记表按 turnId 结束（同一会话的下一轮不会覆盖上一轮的落库）
 *
 * 用假 provider（`agent.streamFunction`）驱动，不消耗真实 token。
 */
import assert from "node:assert/strict";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import {
  registerLiveSession,
  getLiveSession,
  releaseLiveSession,
  hasLiveSession,
  resetLiveSessions,
} from "../src/server/agent/turn-session";
import {
  serializeMessages,
  deserializeMessages,
  buildSessionManagerFromMessages,
} from "../src/server/agent/turn-session-store";
import {
  openTurnBus,
  publishTurnEvent,
  subscribeTurn,
  hasTurnBus,
  endTurnBus,
  releaseTurnBus,
  resetTurnBuses,
} from "../src/server/agent/turn-bus";
import type { TaskStreamEvent } from "../src/server/agent/run-stream";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}`);
    console.log(`    ${(e as Error).message}`);
  }
}

/** 造一个能被 session 消费的假流：第 1 次要求调 ask_user，第 2 次给出结论 */
function makeFakeStream() {
  const captured: { messages: unknown[] }[] = [];
  let call = 0;
  const stream = (_model: unknown, context: { messages?: unknown[] }) => {
    call += 1;
    captured.push({ messages: JSON.parse(JSON.stringify(context.messages ?? [])) });
    const first = call === 1;
    const content = first
      ? [
          { type: "text", text: "我需要确认一下。" },
          {
            type: "toolCall",
            id: "call_1",
            name: "list_datasources",
            input: {},
            arguments: {},
          },
        ]
      : [{ type: "text", text: "结论：已按你的回答完成。" }];
    const message = {
      role: "assistant",
      content,
      stopReason: first ? "toolUse" : "endTurn",
      usage: { input: 1, output: 1 },
      timestamp: Date.now(),
    };
    return {
      [Symbol.asyncIterator]() {
        let done = false;
        return {
          async next() {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value: { type: "final", message } };
          },
        };
      },
      result: async () => message,
    };
  };
  return { stream, captured, calls: () => call };
}

/** 造一个带「会挂起等待外部 resolve」工具的 session */
async function makeSession(streamFn: unknown, answerRef: { resolve?: () => void }) {
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    systemPromptOverride: () => "test",
    appendSystemPromptOverride: () => [],
    extensionFactories: [
      ((pi: { registerTool: (t: unknown) => void }) => {
        pi.registerTool({
          name: "list_datasources",
          label: "ds",
          description: "list datasources; pauses until the user answers",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            // 模拟 ask_user：一直挂着，直到测试显式 resolve
            await new Promise<void>((resolve) => {
              answerRef.resolve = resolve;
            });
            return {
              content: [{ type: "text", text: JSON.stringify({ status: "answered", answer: "商品维度" }) }],
              details: {},
            };
          },
        });
      }) as never,
    ],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerProvider("fake", {
    name: "fake",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "x",
    models: [
      {
        id: "fake-model",
        name: "fake",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  } as never);
  const model = modelRuntime.getModel("fake", "fake-model");

  const { session } = await createAgentSession({
    resourceLoader,
    modelRuntime,
    model: model as never,
    // 隔离：不写 ~/.pi 下的会话文件 / 设置（测试环境可能不可写，也不该污染本机）
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
    excludeTools: [],
  });
  (session as unknown as { agent: { streamFunction: unknown } }).agent.streamFunction = streamFn;
  return session;
}

/* ---------------------------------------------------------------- 核心语义 */

await test("ask_user 挂着时 prompt 不返回：作答可以唤醒同一轮（不重开会话）", async () => {
  const fake = makeFakeStream();
  const answerRef: { resolve?: () => void } = {};
  const session = await makeSession(fake.stream, answerRef);
  try {
    let settled = false;
    const running = session.prompt("帮我查退货率").then(() => {
      settled = true;
    });

    // 等工具真正挂住
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(settled, false, "工具有未决调用时 session.prompt() 不该返回");
    assert.equal(session.isIdle, false, "此时 session 应处于非空闲");

    // 作答：resolve 挂着的工具
    assert.ok(answerRef.resolve, "工具应已进入等待");
    answerRef.resolve!();
    await running;

    assert.equal(settled, true, "作答后 prompt 应结束");
    assert.equal(fake.calls(), 2, "应只发生两次模型调用（提问 + 给结论），没有重开会话");

    // 关键断言：第二次模型调用能看到「用户的回答」
    const second = JSON.stringify(fake.captured[1].messages);
    assert.ok(second.includes("商品维度"), "模型必须看到用户的回答（这正是过去丢失导致重复提问的部分）");
  } finally {
    session.dispose();
  }
});

await test("同一 session 的消息在作答后完整保留（含 toolResult）", async () => {
  const fake = makeFakeStream();
  const answerRef: { resolve?: () => void } = {};
  const session = await makeSession(fake.stream, answerRef);
  try {
    const running = session.prompt("帮我查退货率");
    await new Promise((r) => setTimeout(r, 200));
    answerRef.resolve!();
    await running;

    const roles = session.messages.map((m) => (m as { role: string }).role);
    assert.ok(roles.includes("user"), "应含用户消息");
    assert.ok(roles.includes("assistant"), "应含助手消息");
    assert.ok(roles.includes("toolResult"), "应含工具结果（ask_user 的作答以它承载）");
  } finally {
    session.dispose();
  }
});

/* ---------------------------------------------------------------- 落库与恢复 */

await test("消息可序列化 / 反序列化，坏数据不抛错", () => {
  const messages = [
    { role: "user", content: "问题", timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "回答" }], timestamp: 2 },
    { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "数据" }], timestamp: 3 },
  ];
  const raw = serializeMessages(messages);
  const back = deserializeMessages(raw);
  assert.equal(back.length, 3, "三条消息都应保留");
  assert.deepEqual(back.map((m) => m.role), ["user", "assistant", "toolResult"]);

  // 坏数据：一律空数组，不抛
  assert.deepEqual(deserializeMessages("not json"), []);
  assert.deepEqual(deserializeMessages(""), []);
  assert.deepEqual(deserializeMessages("{}"), []);
  assert.deepEqual(deserializeMessages(null), []);
});

await test("恢复出来的 session 能看到历史（含用户此前的回答）", async () => {
  const messages = [
    { role: "user", content: "帮我建关联关系", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "具体指哪种？" }],
      stopReason: "endTurn",
      usage: { input: 1, output: 1 },
      timestamp: 2,
    },
    { role: "user", content: "表间 JOIN 关系", timestamp: 3 },
  ];
  const sm = buildSessionManagerFromMessages(process.cwd(), messages);
  assert.ok(sm.getEntryCount() === 3, `恢复的条目数应为 3，实际 ${sm.getEntryCount()}`);
  const ctx = sm.buildContextEntries();
  assert.equal(ctx.length, 3, "上下文条目数应与会话消息数一致");
});

await test("空消息恢复时得到空上下文（等价于全新会话）", () => {
  const sm = buildSessionManagerFromMessages(process.cwd(), []);
  assert.equal(sm.buildContextEntries().length, 0);
});

/* ---------------------------------------------------------------- 登记表 */

await test("进程内会话登记：登记 / 取用 / 释放 / 按 turnId 定位", async () => {
  resetLiveSessions();
  const fake = makeFakeStream();
  const answerRef: { resolve?: () => void } = {};
  const session = await makeSession(fake.stream, answerRef);
  try {
    registerLiveSession("turn_a", session);
    assert.equal(hasLiveSession("turn_a"), true);
    assert.equal(getLiveSession("turn_a")?.session, session);
    assert.equal(hasLiveSession("turn_b"), false, "未登记的轮次不应命中");

    releaseLiveSession("turn_a", session);
    assert.equal(hasLiveSession("turn_a"), false, "释放后不应再命中");
  } finally {
    resetLiveSessions();
  }
});

await test("释放只关自己那一份：被新一轮顶替时不误伤", async () => {
  resetLiveSessions();
  const fake1 = makeFakeStream();
  const fake2 = makeFakeStream();
  const a1: { resolve?: () => void } = {};
  const a2: { resolve?: () => void } = {};
  const s1 = await makeSession(fake1.stream, a1);
  const s2 = await makeSession(fake2.stream, a2);
  try {
    registerLiveSession("turn_x", s1);
    // 同一轮被新的 session 顶替（理论上不该发生，但要防御）
    registerLiveSession("turn_x", s2);
    // 旧的那份结束时来释放：不能把现在登记的 s2 关掉
    releaseLiveSession("turn_x", s1);
    assert.equal(getLiveSession("turn_x")?.session, s2, "当前登记应仍是 s2");
    assert.equal(hasLiveSession("turn_x"), true, "s2 仍在登记中");
  } finally {
    resetLiveSessions();
  }
});

/* ---------------------------------------------------------------- 事件总线 */

await test("总线：新订阅者先补历史，再跟实时（不重放流式文本增量）", () => {
  resetTurnBuses();
  const turnId = "turn_bus";
  openTurnBus(turnId);
  publishTurnEvent(turnId, { type: "step", step: { id: "s1" } } as unknown as TaskStreamEvent);
  publishTurnEvent(turnId, { type: "text", delta: "流式片段" } as unknown as TaskStreamEvent);
  publishTurnEvent(turnId, { type: "step", step: { id: "s2" } } as unknown as TaskStreamEvent);

  const got: string[] = [];
  const unsubscribe = subscribeTurn(turnId, (e) => got.push(String((e as { type: string }).type)));

  assert.deepEqual(got, ["step", "step"], "补历史应只含非瞬态事件");
  assert.ok(!got.includes("text"), "流式文本增量不应重放（否则正文会重复）");

  // 实时：直接到达
  publishTurnEvent(turnId, { type: "done", status: "success" } as unknown as TaskStreamEvent);
  assert.deepEqual(got, ["step", "step", "done"]);

  unsubscribe();
  resetTurnBuses();
});

await test("总线：多个订阅者各自拿到同一份事件；一个断开不影响另一个", () => {
  resetTurnBuses();
  const turnId = "turn_multi";
  openTurnBus(turnId);
  publishTurnEvent(turnId, { type: "step", step: { id: "s1" } } as unknown as TaskStreamEvent);

  const a: string[] = [];
  const b: string[] = [];
  const unA = subscribeTurn(turnId, (e) => a.push(String((e as { type: string }).type)));
  const unB = subscribeTurn(turnId, (e) => {
    b.push(String((e as { type: string }).type));
    if (b.length > 1) throw new Error("模拟连接已断");
  });

  publishTurnEvent(turnId, { type: "phase", phase: { phase: "p1" } } as unknown as TaskStreamEvent);
  publishTurnEvent(turnId, { type: "done", status: "success" } as unknown as TaskStreamEvent);

  assert.deepEqual(a, ["step", "phase", "done"], "健康的订阅者应拿到全部事件");
  assert.deepEqual(b, ["step", "phase"], "抛错的订阅者只是收不到后续，不影响别人");

  unA();
  unB();
  resetTurnBuses();
});

await test("总线：结束时通知订阅者收流；结束后不再接受新事件", () => {
  resetTurnBuses();
  const turnId = "turn_end";
  openTurnBus(turnId);
  let ended = false;
  subscribeTurn(turnId, () => undefined, () => {
    ended = true;
  });

  endTurnBus(turnId);
  assert.equal(ended, true, "结束时应通知订阅者");
  assert.equal(hasTurnBus(turnId), false, "结束后不应再视为可挂接");

  // 结束后发布：不应再广播
  const after: string[] = [];
  subscribeTurn(turnId, (e) => after.push(String((e as { type: string }).type)));
  publishTurnEvent(turnId, { type: "step", step: { id: "s9" } } as unknown as TaskStreamEvent);
  assert.deepEqual(after, [], "已结束的轮次不应再补历史或广播");

  releaseTurnBus(turnId);
  resetTurnBuses();
});

await test("总线：订阅一个不存在的轮次会立刻收到结束回调（前端据此收流）", () => {
  resetTurnBuses();
  let ended = false;
  subscribeTurn("turn_missing", () => undefined, () => {
    ended = true;
  });
  assert.equal(ended, true, "没有可跟的轮次时应立刻收流，而不是挂着等");
});

/* ---------------------------------------------------------------- 汇总 */

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
