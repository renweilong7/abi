/** 看板服务端并发闸门的单测（不依赖数据库/LLM） */
import assert from "node:assert/strict";

process.env.ABI_DASHBOARD_MAX_PER_USER = "10";
process.env.ABI_DASHBOARD_MAX_PER_DATASOURCE = "2";
process.env.ABI_DASHBOARD_QUEUE_TIMEOUT_MS = "300";
process.env.ABI_DASHBOARD_MAX_QUEUE = "50";

const { acquireChartSlot } = await import("../src/server/dashboard/limiter");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const user = "u_limiter_test";

// 同一数据源同时只能跑 2 个；第三个排队
const r1 = await acquireChartSlot({ userId: user, datasourceId: "ds1" });
const r2 = await acquireChartSlot({ userId: user, datasourceId: "ds1" });
let thirdDone = false;
const p3 = acquireChartSlot({ userId: user, datasourceId: "ds1" }).then((release) => {
  thirdDone = true;
  return release;
});
await sleep(20);
assert.equal(thirdDone, false, "第三个查询应该等待");
r1();
const r3 = await p3;
assert.equal(thirdDone, true, "释放一个槽位后第三个查询应放行");

// 另一个数据源不受 ds1 的配额影响
const b1 = await acquireChartSlot({ userId: user, datasourceId: "ds2" });
const b2 = await acquireChartSlot({ userId: user, datasourceId: "ds2" });
let timedOut: unknown;
const p4 = acquireChartSlot({ userId: user, datasourceId: "ds2" }).catch((e) => {
  timedOut = e;
  return null;
});
await sleep(400);
await p4;
assert.equal((timedOut as { code?: string } | undefined)?.code, "busy");

for (const release of [r2, r3, b1, b2]) release();
// 释放后容量应恢复
const again = await acquireChartSlot({ userId: user, datasourceId: "ds1" });
again();

console.log("  ✓ 看板并发闸门");
