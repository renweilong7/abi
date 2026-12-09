/**
 * L3 端到端评测 · Agent + 工具组合
 *
 *   npm run test:agent                       # 默认用例
 *   npm run test:agent -- "你的问题"           # 自定义问题
 *
 * 与旧 `ask.ts` 管线对比时看三件事（设计文档 §8 L3）：
 *   - 准确率：回答是否包含期望的关键数字
 *   - 工具调用次数：Agent 是否走了不必要的弯路
 *   - 总耗时
 *
 * 前置条件：库里至少有一个已扫描的数据源，且「模型管理」里配置了可用的 OpenAI 兼容模型。
 * 不满足时直接退出 0（评测本身不该让 CI 挂掉）。
 */
import { db } from "../src/server/db";
import { datasources, objects, users } from "../src/server/db/schema";
import { eq } from "drizzle-orm";
import { runAgent } from "../src/server/agent/sdk";
import type { SessionUser } from "../src/server/auth";

type Case = {
  name: string;
  question: string;
  /** 回答里应当出现的片段（任一命中即算通过） */
  expect: string[];
};

async function main() {
  const args = process.argv.slice(2);
  const [ds] = await db.select().from(datasources).limit(1);
  const [admin] = await db.select().from(users).where(eq(users.isAdmin, 1)).limit(1);
  const [sample] = ds ? await db.select().from(objects).where(eq(objects.datasourceId, ds.id)).limit(1) : [];
  if (!ds || !admin || !sample) {
    console.log("跳过：库里没有可用的数据源 / 管理员 / 表（先执行 npm run setup 与扫描）");
    return;
  }

  const user: SessionUser = { id: admin.id, email: admin.email, name: admin.name, isAdmin: true, roleIds: [], permissions: [] };

  const cases: Case[] =
    args.length > 0
      ? [{ name: "自定义问题", question: args.join(" "), expect: [] }]
      : [
          {
            name: "元数据问题：表有多少行",
            question: `数据库里 ${sample.name} 这张表有多少行？`,
            expect: [],
          },
          {
            name: "能力边界：问一个库里没有的资产",
            question: "查询火星殖民地的营收明细",
            expect: ["没有", "无法", "不存", "找不到", "没有相关", "缺"],
          },
        ];

  let pass = 0;
  for (const c of cases) {
    const startedAt = Date.now();
    const trace: string[] = [];
    const res = await runAgent({
      user,
      message: c.question,
      scope: { datasourceId: ds.id, datasourceName: ds.name },
      structuredOutput: false,
      onEvent: (e) => {
        if (e.type === "tool_start") trace.push(e.tool);
        if (e.type === "error") trace.push(`ERROR:${e.message.slice(0, 80)}`);
      },
    });
    const durationMs = Date.now() - startedAt;
    const ok =
      res.text.trim().length > 0 &&
      (c.expect.length === 0 || c.expect.some((k) => res.text.includes(k)));
    if (ok) pass++;

    console.log(`\n${ok ? "✓" : "✗"} ${c.name}`);
    console.log(`  问题：${c.question}`);
    console.log(`  工具调用 ${trace.length} 次：${trace.join(" → ") || "（无）"}`);
    console.log(`  耗时 ${durationMs}ms，模型 ${res.model}`);
    console.log(`  回答：${res.text.slice(0, 600).replace(/\n/g, " ")}`);
  }

  console.log(`\nL3 结果：${pass}/${cases.length} 通过`);
  if (pass < cases.length) process.exit(1);
}

main().catch((e) => {
  console.error("评测失败：", (e as Error).message);
  process.exit(1);
});
