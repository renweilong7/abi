/**
 * 治理提案在对话流里的**轮次状态机**测试
 *
 *   npx tsx scripts/test-govern-ui-state.ts
 *
 * 覆盖「提案等待 vs 执行中」这条状态链。它对应一个真实 bug：`propose_governance`
 * 被调用后卡片出现了，但摘要行一直显示「执行中」并转圈 —— 因为轮次状态从未切到 `waiting`。
 *
 * 同时覆盖**回退**：`ask_user` 靠 `question_closed` 把 `waiting` 退回 `running`，
 * 提案没有等价的事件，靠 `upsertProposal` 从事实重算。不回退的话，
 * 取消提案后界面会永远卡在「等你确认」。
 *
 * 这里只测纯函数（`deriveWaitingStatus` / `upsertProposal` / `awaitingLabel`），
 * 不渲染 React：状态推导是 bug 的真正所在，把它测穿比截图更有价值。
 */
import assert from "node:assert/strict";

const { deriveWaitingStatus, upsertProposal } = await import(
  "../src/app/(console)/chat/use-conversation-stream"
);
const { awaitingLabel } = await import("../src/app/(console)/chat/conversation-stream");
const { groupProposalOps, isBatchProposal } = await import("../src/app/(console)/chat/proposal-groups");
import type { ProposalOp, ProposalView, TurnItem, TurnQuestion } from "../src/app/(console)/chat/chat-types";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

/** 一条正在执行的轮次 */
function turn(patch: Partial<TurnItem> = {}): TurnItem {
  return {
    turnId: "turn_1",
    seq: 1,
    question: "帮我完善公有数据业务域",
    status: "running",
    phases: [],
    steps: [],
    outcome: {},
    trace: [],
    streamText: "",
    durationMs: 0,
    startedAt: Date.now(),
    ...patch,
  };
}

function proposal(status: ProposalView["status"], id = "prop_1"): ProposalView {
  return {
    id,
    conversationId: "conv_1",
    turnId: "turn_1",
    title: "停用技术列",
    summary: "s",
    status,
    operations: [],
    preview: {
      headline: "",
      counts: { tables: 0, columns: 0, domains: 0, datasources: 0 },
      conflictCount: 0,
      skippedAlreadyMatchedCount: 0,
      warnings: [],
    },
    userEdits: {},
    errorMessage: "",
    createdAt: 0,
    resolvedAt: null,
    revertedAt: null,
    canApprove: true,
  };
}

function question(patch: Partial<TurnQuestion> = {}): TurnQuestion {
  return { id: "q_1", turnId: "turn_1", question: "用哪个库？", allowCustom: true, kind: "clarify", ...patch };
}

console.log("\n[轮次状态：提案等待 = waiting，不是 running]");

await test("pending 提案让轮次进入 waiting（修复「一直转圈」）", () => {
  const t = turn({ proposals: [proposal("pending")] });
  assert.equal(deriveWaitingStatus(t), "waiting");
});

await test("applying 也算等待（正在写库，用户仍不该看到「可以输入」的假象）", () => {
  assert.equal(deriveWaitingStatus(turn({ proposals: [proposal("applying")] })), "waiting");
});

await test("没有提案、没有提问 → running", () => {
  assert.equal(deriveWaitingStatus(turn()), "running");
});

await test("终态不被覆盖：aborted 的轮次即使还挂着 pending 提案也保持 aborted", () => {
  for (const s of ["success", "error", "aborted"] as const) {
    assert.equal(deriveWaitingStatus(turn({ status: s, proposals: [proposal("pending")] })), s);
  }
});

console.log("\n[回退：提案处理掉之后必须能退回 running]");

await test("upsertProposal(pending) → waiting", () => {
  const t = upsertProposal(turn(), proposal("pending"));
  assert.equal(t.status, "waiting");
  assert.equal(t.proposals?.length, 1);
});

await test("取消后（rejected）→ 退回 running（否则会永远卡在「等你确认」）", () => {
  const waiting = upsertProposal(turn(), proposal("pending"));
  const after = upsertProposal(waiting, proposal("rejected"));
  assert.equal(after.status, "running", "取消之后模型会接着写总结，状态必须回到 running");
});

await test("应用后（applied）→ 退回 running", () => {
  const waiting = upsertProposal(turn(), proposal("pending"));
  assert.equal(upsertProposal(waiting, proposal("applied")).status, "running");
});

await test("撤销后（reverted 是终态提案）同样不再 waiting", () => {
  assert.equal(upsertProposal(turn(), proposal("reverted")).status, "running");
});

console.log("\n[与 ask_user 共存：两个等待源各管各的]");

await test("问题已答、提案仍 pending → 仍然 waiting（不能因为答完问题就开工）", () => {
  const t = turn({
    questions: [question({ answer: "商丘库" })],
    proposals: [proposal("pending")],
  });
  assert.equal(deriveWaitingStatus(t), "waiting");
});

await test("问题待答、提案已取消 → 仍然 waiting（等回答）", () => {
  const t = turn({ questions: [question()], proposals: [proposal("rejected")] });
  assert.equal(deriveWaitingStatus(t), "waiting");
});

await test("两者都待 → waiting，文案提示两件事都要做", () => {
  const t = turn({ questions: [question()], proposals: [proposal("pending")] });
  assert.equal(deriveWaitingStatus(t), "waiting");
  assert.equal(awaitingLabel(t), "待你回答与确认");
});

await test("关闭的问题（closedReason）不算等待", () => {
  const t = turn({ questions: [question({ closedReason: "timeout" })] });
  assert.equal(deriveWaitingStatus(t), "running");
});

console.log("\n[卡片文案：用户要知道自己该做什么]");

await test("只有提案 → 「等你确认提案」；只有问题 → 「等你回答」", () => {
  assert.equal(awaitingLabel(turn({ proposals: [proposal("pending")] })), "等你确认提案");
  assert.equal(awaitingLabel(turn({ questions: [question()] })), "等你回答");
});

await test("同一轮多份提案：任意一份还在 pending 就是 waiting", () => {
  const t = turn({ proposals: [proposal("applied", "prop_a"), proposal("pending", "prop_b")] });
  assert.equal(deriveWaitingStatus(t), "waiting");
  // 两份都处理完才回到 running
  const done = turn({ proposals: [proposal("applied", "prop_a"), proposal("rejected", "prop_b")] });
  assert.equal(deriveWaitingStatus(done), "running");
});

await test("同一轮多份提案：upsert 只覆盖同 id 的那一份，不丢其他的", () => {
  let t = turn();
  t = upsertProposal(t, proposal("pending", "prop_a"));
  t = upsertProposal(t, proposal("pending", "prop_b"));
  assert.equal(t.proposals?.length, 2, "两份提案都要在");
  t = upsertProposal(t, proposal("applied", "prop_a"));
  assert.equal(t.proposals?.length, 2, "更新一份不应丢掉另一份");
  assert.equal(t.proposals?.find((p) => p.id === "prop_a")?.status, "applied");
  assert.equal(t.proposals?.find((p) => p.id === "prop_b")?.status, "pending");
  assert.equal(t.status, "waiting", "prop_b 仍 pending，轮次仍应 waiting");
});

console.log("\n[批量提案分组：一堆配置卡不能直接铺在聊天里]");

function op(patch: Partial<ProposalOp> & Pick<ProposalOp, "opIndex" | "op" | "label">): ProposalOp {
  return { items: [], skippedAlreadyMatched: 0, ...patch };
}

function item(id: string, conflict = false) {
  return {
    itemId: id,
    tableName: "t_order",
    diffs: [],
    ...(conflict ? { conflict: { level: "warn" as const, reasons: ["被引用"] } } : {}),
  };
}

await test("20 个同类型目标级操作归成 1 组（不是 20 张卡）", () => {
  const ops = Array.from({ length: 20 }, (_, i) =>
    op({
      opIndex: i,
      op: "table.set_grain",
      label: `配置业务粒度 t_${i}`,
      target: {
        targetId: `obj_${i}`,
        entityType: "table",
        label: `t_${i}`,
        before: { grain: "" },
        after: { grain: "id" },
        diffs: [{ field: "grain", before: "", after: "id" }],
      },
    }),
  );
  assert.equal(isBatchProposal(ops), true);
  const groups = groupProposalOps(ops);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.label, "业务粒度");
  assert.equal(groups[0]!.targetOps.length, 20);
  assert.equal(groups[0]!.changeCount, 20);
});

await test("同类型的多批明细合并成一组并按 itemId 区分", () => {
  const ops = [
    op({
      opIndex: 0,
      op: "column.batch_patch",
      label: "6 个字段取消召回",
      items: Array.from({ length: 6 }, (_, i) => item(`0:${i}`)),
    }),
    op({
      opIndex: 1,
      op: "column.batch_patch",
      label: "3 个字段取消召回",
      items: Array.from({ length: 3 }, (_, i) => item(`1:${i}`)),
    }),
  ];
  assert.equal(isBatchProposal(ops), true, "9 条明细属于批量");
  const groups = groupProposalOps(ops);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.itemCount, 9);
  assert.equal(groups[0]!.items[0]!.item.itemId, "0:0");
  assert.equal(groups[0]!.ops.length, 2);
});

await test("冲突明细排在组内最前，并正确计数", () => {
  const ops = [
    op({
      opIndex: 0,
      op: "column.batch_patch",
      label: "字段配置",
      items: [item("0:ok"), item("0:conflict", true), item("0:ok2")],
    }),
  ];
  const groups = groupProposalOps(ops);
  assert.equal(groups[0]!.conflictCount, 1);
  assert.equal(groups[0]!.items[0]!.item.itemId, "0:conflict");
});

await test("不同类型分开成组；小提案不走批量折叠", () => {
  const domainOp = op({
    opIndex: 0,
    op: "domain.update",
    label: "完善业务域「销售」",
    target: {
      targetId: "dom_1",
      entityType: "domain",
      label: "销售",
      before: { description: "旧" },
      after: { description: "新" },
      diffs: [{ field: "description", before: "旧", after: "新" }],
    },
  });
  const grainOp = op({
    opIndex: 1,
    op: "table.set_grain",
    label: "配置业务粒度 t_order",
    target: {
      targetId: "obj_1",
      entityType: "table",
      label: "t_order",
      before: { grain: "" },
      after: { grain: "id" },
      diffs: [{ field: "grain", before: "", after: "id" }],
    },
  });
  assert.equal(isBatchProposal([domainOp, grainOp]), false);
  const groups = groupProposalOps([domainOp, grainOp]);
  assert.equal(groups.length, 2);
  assert.equal(groups[1]!.label, "业务粒度");
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed, 0 skipped`);
process.exit(failed === 0 ? 0 : 1);
