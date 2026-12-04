/**
 * 会话流前端契约的单测（纯函数，无需浏览器 / LLM）
 *
 *   npx tsx scripts/test-turn-stream-frames.ts
 *
 * 覆盖实测 bug：一个会话里**第二轮之后**界面上不再实时出现工具调用，一直显示
 * 「正在规划…」，刷新一次才全部出现。
 *
 * 根因：新提问先插一张 `pending_*` 占位卡；`turn_start` 到达时，
 * 如果「换 id」与「贴到哪一轮」用的是同一个外部闭包变量，
 * `turn_start` 这一帧自己就会落空（卡片 id 永远停在占位值），
 * 之后每一帧都匹配不到 —— 实时事件全被丢。
 *
 * 这里把「落点」抽成纯函数（`createTurnCursor` / `patchTurn`），直接断言逐帧行为。
 */
import assert from "node:assert/strict";
import { createTurnCursor, drainFrames, patchTurn } from "../src/app/(console)/chat/turn-stream-frames";
import type { TurnItem, TurnStreamEvent } from "../src/app/(console)/chat/chat-types";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

const turn = (turnId: string, extra: Partial<TurnItem> = {}): TurnItem => ({
  turnId,
  seq: 1,
  question: "",
  status: "running",
  phases: [],
  steps: [],
  outcome: {},
  trace: [],
  streamText: "",
  durationMs: 0,
  startedAt: 0,
  ...extra,
});

const TRACE: Extract<TurnStreamEvent, { type: "trace" }> = {
  type: "trace",
  items: [{ id: "t1", kind: "tool", title: "execute_sql", status: "running", startMs: 10 }],
};

/* ================================================================== 落点 */

console.log("\n[落点：turn_start 之后事件贴到哪一轮]");

await test("首轮：占位 id 先收帧，turn_start 之后换成真 id", () => {
  const cursor = createTurnCursor("pending_1");
  let turns = [turn("pending_1")];

  // turn_start 之前的帧落在占位卡上（此时还不知道真 id，服务端一般只发心跳）
  turns = patchTurn(turns, [cursor.accept(TRACE), cursor.previousId], (t) => ({ ...t, trace: TRACE.items }));
  assert.equal(turns[0].trace.length, 1);

  // turn_start：换 id，并如实回报「切换前的旧 id」
  const id = cursor.accept({
    type: "turn_start",
    conversationId: "conv1",
    turnId: "turn_real",
    seq: 1,
    question: "q",
    input: { question: "q", datasourceId: "d", datasourceName: "d", datasourceType: "clickhouse" },
    startedAt: 1234,
  });
  assert.equal(id, "turn_real");
  assert.equal(cursor.previousId, "pending_1");

  // 关键：turn_start 自己必须落在「本地那张占位卡」上 —— 否则它的 id 永远不换
  turns = patchTurn(turns, [id, cursor.previousId], (t) => ({ ...t, turnId: "turn_real", startedAt: 1234 }));
  assert.equal(turns[0].turnId, "turn_real", "turn_start 必须把占位卡换成真 id");
  assert.equal(turns[0].startedAt, 1234, "startedAt 必须来自服务端（秒表基准）");

  // 之后的帧按真 id 落，不会再落空
  turns = patchTurn(turns, [cursor.accept(TRACE), cursor.previousId], (t) => ({ ...t, trace: TRACE.items }));
  assert.equal(turns[0].trace.length, 1, "之后的实时轨迹必须落到这一轮");
  assert.equal(cursor.current, "turn_real");
  assert.equal(cursor.previousId, "pending_1", "旧 id 始终可作为别名追认");
});

await test("第 N 轮（会话里已有历史）：同样能贴上，不会落到上一轮", () => {
  // 会话里已经有 first 这轮，第二轮插入占位卡
  let turns = [turn("turn_first", { status: "success" }), turn("pending_2")];
  const cursor = createTurnCursor("pending_2");
  const id = cursor.accept({
    type: "turn_start",
    conversationId: "conv1",
    turnId: "turn_second",
    seq: 2,
    question: "追问",
    input: { question: "追问", datasourceId: "d", datasourceName: "d", datasourceType: "clickhouse" },
    startedAt: 5000,
  });
  turns = patchTurn(turns, [id, cursor.previousId], (t) => ({ ...t, turnId: "turn_second" }));
  turns = patchTurn(turns, [cursor.accept(TRACE), cursor.previousId], (t) => ({ ...t, trace: TRACE.items, durationMs: 7 }));

  assert.equal(turns.length, 2, "不能多出第三张卡");
  assert.equal(turns[0].turnId, "turn_first");
  assert.equal(turns[0].trace.length, 0, "历史轮次不能被实时事件污染");
  assert.equal(turns[1].turnId, "turn_second");
  assert.equal(turns[1].trace.length, 1, "实时轨迹必须落到新一轮");
  assert.equal(turns[1].durationMs, 7);
});

await test("继续执行 / 接上已有轮次：id 一开始就是真 id，turn_start 不制造别名", () => {
  const cursor = createTurnCursor("turn_x");
  assert.equal(cursor.current, "turn_x");
  assert.equal(cursor.accept(TRACE), "turn_x");
  assert.equal(cursor.previousId, null, "没有换 id 时不应有别名（避免误伤同名占位卡）");
});

/* ================================================================== 帧解析 */

console.log("\n[帧解析]");

await test("半帧留到下一个 chunk 再拼，心跳帧被跳过", () => {
  const first = drainFrames(': ping\n\ndata: {"type":"text","delta":"你');
  assert.deepEqual(first.events, []);
  assert.ok(first.rest.includes("你"), "半帧必须留在缓冲区");

  const second = drainFrames(`${first.rest}好"}\n\n: ping\n\n`);
  assert.equal(second.events.length, 1);
  assert.deepEqual(second.events[0], { type: "text", delta: "你好" });
  assert.equal(second.rest, "");
});

await test("单帧 JSON 坏掉不影响后续帧", () => {
  const { events } = drainFrames('data: {oops}\n\ndata: {"type":"text","delta":"ok"}\n\n');
  assert.equal(events.length, 1);
});

await test("流结束时残留的尾帧也要处理（flush）", () => {
  const { events } = drainFrames('data: {"type":"done","status":"success","taskId":"t","durationMs":1}', true);
  // 尾帧也会被当成一帧处理：没有空行收尾的半帧在流结束时不算「又解析一遍」
  assert.equal(events.length, 1);
  assert.equal((events[0] as Extract<TurnStreamEvent, { type: "done" }>).status, "success");
});

/* ================================================================== patchTurn */

console.log("\n[patchTurn]");

await test("没有匹配的轮次时返回同一个数组引用（React 不重渲染）", () => {
  const turns = [turn("a")];
  assert.equal(patchTurn(turns, ["zzz", null, undefined], (t) => ({ ...t, durationMs: 1 })), turns);
});

await test("只改匹配的那几轮，其它轮次保持同引用", () => {
  const a = turn("a");
  const b = turn("b");
  const next = patchTurn([a, b], ["b"], (t) => ({ ...t, durationMs: 9 }));
  assert.equal(next[0], a, "未匹配的轮次不应被替换");
  assert.equal(next[1].durationMs, 9);
});

console.log(`\n通过 ${passed} / ${passed + failed}`);
process.exit(failed > 0 ? 1 : 0);
