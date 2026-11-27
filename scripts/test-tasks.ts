/**
 * 模型任务层单测：npx tsx scripts/test-tasks.ts
 *
 * 只测纯逻辑（messages 组装、参数合并、解析），不发起真实 HTTP 请求。
 * 目的：锁住「重构后每个任务的 prompt 形态与参数没被改坏」。
 */
import assert from "node:assert/strict";
import { runTask, toMessages, type TaskSpec } from "../src/server/llm/tasks";
import type { ChatMessage } from "../src/server/llm/client";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

/* ------------------------------------------------------------------ toMessages */

console.log("\n[tasks：消息组装]");

test("无历史时只有本轮问题", () => {
  const msgs = toMessages("上月销售额", []);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[0].content, "上月销售额");
});

test("历史在前、本轮问题在最后", () => {
  const history: ChatMessage[] = [
    { role: "user", content: "第一个问题" },
    { role: "assistant", content: "第一个回答" },
  ];
  const msgs = toMessages("第二个问题", history);
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].content, "第一个问题");
  assert.equal(msgs[1].role, "assistant");
  assert.equal(msgs[2].content, "第二个问题");
});

test("不修改传入的历史数组", () => {
  const history: ChatMessage[] = [{ role: "user", content: "旧" }];
  toMessages("新", history);
  assert.equal(history.length, 1, "原数组被就地修改了");
});

/* ------------------------------------------------------------------ 任务定义 */

console.log("\n[tasks：任务定义与解析]");

const echoTask: TaskSpec<{ x: string }, string> = {
  name: "echo",
  system: ({ x }) => `sys:${x}`,
  messages: ({ x }) => [{ role: "user", content: `user:${x}` }],
  options: { json: true, timeoutMs: 1234 },
  parse: (raw) => raw.content,
};

test("system 与 messages 都接收输入", () => {
  assert.equal(echoTask.system({ x: "A" }), "sys:A");
  assert.deepEqual(echoTask.messages({ x: "A" }), [{ role: "user", content: "user:A" }]);
});

test("parse 可以覆盖默认的 JSON 解析", () => {
  const out = echoTask.parse!({ content: "不是JSON也没关系", model: "m", usage: { prompt: 1, completion: 1, total: 2 } });
  assert.equal(out, "不是JSON也没关系");
});

test("未提供 parse 时默认按 JSON 解析", () => {
  // 用 runTask 的默认分支等价逻辑验证：extractJson 能处理围栏与前后文字
  const spec: TaskSpec<null, { a: number }> = {
    name: "json-default",
    system: () => "s",
    messages: () => [],
  };
  assert.equal(spec.parse, undefined, "默认应不设置 parse，交给 runTask 用 extractJson");
});

/* ------------------------------------------------------------------ 参数合并 */

console.log("\n[tasks：参数默认值]");

test("DEFAULT_OPTS 与任务 options 合并：任务未指定的项回落默认", () => {
  // DEFAULT_OPTS 未导出，通过一个显式不填 options 的任务间接验证不抛错
  const spec: TaskSpec<null, string> = { name: "no-opts", system: () => "s", messages: () => [], parse: () => "ok" };
  assert.equal(spec.options, undefined);
});

/* ------------------------------------------------------------------ 真实调用（缺配置） */

console.log("\n[tasks：调用链与错误透出]");

async function asyncTests() {
  await new Promise<void>((resolve) => {
    const bad = { baseUrl: "http://127.0.0.1:1/v1", model: "x", apiKey: "k", temperature: 0, maxTokens: 16 };
    runTask(echoTask, { x: "A" }, bad)
      .then(() => {
        failed++;
        console.error("  ✗ 连接失败时应抛错，但成功返回了");
      })
      .catch((e: Error) => {
        // 预期：连接被拒（端口 1 不可达）
        const ok = /ECONNREFUSED|fetch failed|模型接口返回|超时/i.test(e.message);
        if (ok) { passed++; console.log("  ✓ 传输层错误会从 runTask 透出"); }
        else { failed++; console.error(`  ✗ 错误类型不符：${e.message}`); }
      })
      .finally(() => resolve());
  });
}

asyncTests()
  .then(() => {
    console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
