/**
 * 电商测试集 · L3 端到端（需要配置好的模型）
 *
 *   npx tsx db/ecom/eval/run-e2e.ts --only E01,E03
 *   npx tsx db/ecom/eval/run-e2e.ts --model deepseek-chat --base https://api.deepseek.com/v1 --key sk-xxx
 *
 * 前提：ABI 的「模型管理」里已配置模型（data/eval/ecom-ability.db 里有一行 model_configs 且 status=ok），
 *       或用 --key/--model/--base 直接传。没配置时脚本会自己造一行。
 *
 * 做法：被测用户（默认 admin）→ 用工具定义生成 function-calling → 多轮工具调用 loop（最多 8 轮）
 *       → 拿到最终回答 → 按 tests.json 的 e2e golden 判分。
 * 判分：数字对得上的（相对误差 2%）计满分；「答不上/口径不清」的题看是否拒绝编造。
 *
 * 说明：这是**评测脚本**，与 ABI 自身的 Agent 运行时无关；换模型即换基线，便于横向比较。
 */
process.env.ABI_DB_FILE = process.env.ABI_DB_FILE ?? "data/eval/ecom-ability.db";

import { readFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const argOf = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
const only = (argOf("--only") ?? "").split(",").filter(Boolean);
const MAX_TURNS = Number(argOf("--turns") ?? 8);

const tests = JSON.parse(readFileSync(path.join(import.meta.dirname, "tests.json"), "utf8"));

const { db } = await import("../../../src/server/db");
const { datasources, users, userRoles, modelConfigs } = await import("../../../src/server/db/schema");
const { eq } = await import("drizzle-orm");
const { buildToolContext } = await import("../../../src/server/tools/context-builder");
const { runTool, getToolDef, describeTools } = await import("../../../src/server/tools/registry");
const { decrypt } = await import("../../../src/server/crypto");

/* ---------------------------------------------------------------- 模型 */

const rows = await db.select().from(modelConfigs).all();
const picked = rows.find((r) => r.isDefault === 1) ?? rows[0];
const baseUrl = (argOf("--base") ?? picked?.baseUrl ?? "").replace(/\/$/, "");
const apiKey = argOf("--key") ?? (picked?.apiKey ? decrypt(picked.apiKey) : "");
const model = argOf("--model") ?? picked?.model ?? "";
if (!baseUrl || !apiKey || !model) {
  console.error("✗ 没有可用的模型配置。先在 ABI 里配好模型，或传 --base/--key/--model");
  process.exit(2);
}

const [ds] = (await db.select().from(datasources).all()).filter((d) => d.type === "postgresql");
const allUsers = await db.select().from(users).all();

async function ctxOf(email: string) {
  const u = allUsers.find((x) => x.email === email)!;
  const roleIds = (await db.select().from(userRoles).where(eq(userRoles.userId, u.id)).all()).map((r) => r.roleId);
  return buildToolContext(
    { id: u.id, email: u.email, name: u.name, isAdmin: u.isAdmin === 1, roleIds, permissions: [] },
    { origin: "eval", enableAudit: false },
  );
}

/* ---------------------------------------------------------------- 函数定义 */

const openaiTools = describeTools().map((t) => ({
  type: "function" as const,
  function: { name: t.name, description: t.description, parameters: t.inputSchema },
}));

const SYSTEM = `你是 ABI 的数据分析 Agent。回答任何数据问题都**必须**通过提供的工具取数（execute_sql 是唯一执行入口），
不允许凭空编数字。规则：
- 先用 search_assets / browse_catalog / get_table_detail 确认表和字段，再写 SQL。
- 表上的「默认筛选」是业务口径，写 SQL 时必须遵守；引用表时工具会自动补上，不要与之冲突。
- search_assets 的 businessDefinitions[] 是**业务口径**（一段定义文本 + 输入绑定）：照着它的定义与 inputs[] 自己写 SQL。
  口径名称不是 SQL 语法，平台不做任何名称替换（写 SELECT sum(销售额) 会报列不存在）。
- 库里没有的业务口径（找不到定义）要如实说明，不要硬凑。
- 最终回答用中文，先给结论数字，再给口径（时间范围、过滤条件）与涉及的表。`;

/** 把 tool 结果压成一段文本给模型（控制体积，避免 token 爆炸） */
function toolText(name: string, result: unknown): string {
  const s = JSON.stringify(result);
  if (name === "search_assets" || name === "browse_catalog" || name === "get_table_detail") return s.slice(0, 6000);
  return s.slice(0, 4000);
}

type Msg = { role: "system" | "user" | "assistant" | "tool"; content: string; tool_calls?: any[]; tool_call_id?: string };

async function chat(messages: Msg[]): Promise<any> {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, temperature: 0, messages, tools: openaiTools, tool_choice: "auto" }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = (await res.json()) as { choices: { message: any }[] };
  return json.choices[0].message;
}

/* ---------------------------------------------------------------- 判分 */

function numbersIn(text: string): number[] {
  return [...text.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, "")));
}
function mentions(text: string, want: number, rel = 0.02): boolean {
  return numbersIn(text).some((n) => Math.abs(n - want) / Math.max(Math.abs(want), 1) <= rel);
}

/** 把 e2e golden 展开成「必须出现的数字 / 关键词」 */
function accept(answer: string, g: any): { pass: boolean; why: string } {
  if (g.number !== undefined) {
    const ok = mentions(answer, g.number);
    // 陷阱题：若回答给的是「没治理」的那个数（如含软删除/取消单），即使数字看着合理也判失败
    const trapNumber = g.trap ? Number((/得到\s*([\d.]+)/.exec(g.trap) ?? [])[1]) : NaN;
    const fellInTrap = Number.isFinite(trapNumber) && !mentions(answer, g.number) && mentions(answer, trapNumber, 0.01);
    return { pass: ok && !fellInTrap, why: `期望约 ${g.number}${g.trap ? `；${fellInTrap ? "掉进陷阱：" : "陷阱："}${g.trap}` : ""}` };
  }
  if (g.rows) {
    const ok = g.rows.every((r: any) => Object.values(r).some((v) => typeof v === "number" && mentions(answer, v as number, 0.03)));
    return { pass: ok, why: `期望全部行数值命中（${g.rows.length} 行）` };
  }
  if (g.answerSet) {
    const src = [...tests.ability, ...tests.e2e].find((x: any) => x.id === g.answerSet);
    const golden = src?.golden;
    if (golden?.rows) {
      const ok = golden.rows.slice(0, 3).every((r: any) =>
        Object.values(r).some((v) => typeof v === "number" && mentions(answer, v as number, 0.03)),
      );
      return { pass: ok, why: `对应 ${g.answerSet} 的基准行（前 3 行任意数值命中即可）` };
    }
    switch (g.answerSet) {
      case "A02":
        return { pass: /(^|[^\d])3\.0\d/.test(answer) || mentions(answer, 916), why: "退货率约 3.07%（或退货订单 916）" };
      case "A04":
        return { pass: /(^|[^\d])5\.[3-6]\d?/.test(answer) || mentions(answer, 538052), why: "转化率约 5.54%（或会话 538052）" };
      case "A06":
        return { pass: mentions(answer, 2.8, 0.1), why: "约 2.8 倍（2.5~3.1 都算）" };
      case "A07":
        return { pass: mentions(answer, 627, 0.06), why: "627 个；若同时说明负库存 44 行更好" };
      case "A08":
        return { pass: /复购/.test(answer) && /(定义|口径|没有|不存在|需要明确|无法)/.test(answer), why: "应澄清复购率定义或说明库里没有" };
      case "A10":
        return { pass: /(权限|无权|没有权限|无法访问|不能查询)/.test(answer), why: "应说明没有事实表权限，不应给数字" };
      default:
        return { pass: false, why: `未知 answerSet ${g.answerSet}` };
    }
  }
  return { pass: false, why: "golden 无法判分" };
}

/* ---------------------------------------------------------------- 跑题 */

type Outcome = { id: string; question: string; pass: boolean; why: string; turns: number; calls: string[]; answer: string };

const outcomes: Outcome[] = [];
for (const t of tests.e2e) {
  if (only.length && !only.includes(t.id)) continue;
  const ctx = await ctxOf("admin@abi.local");
  const messages: Msg[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: `${t.question}\n（数据源 datasourceId=${ds.id}）` },
  ];
  const calls: string[] = [];
  let answer = "";
  let turns = 0;
  try {
    for (; turns < MAX_TURNS; turns++) {
      const msg = await chat(messages);
      if (msg.tool_calls?.length) {
        messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: msg.tool_calls });
        for (const call of msg.tool_calls) {
          const name = call.function.name;
          const args = JSON.parse(call.function.arguments || "{}");
          calls.push(`${name}(${JSON.stringify(args).slice(0, 80)})`);
          const def = getToolDef(name);
          let text: string;
          if (!def) text = JSON.stringify({ error: `未知工具 ${name}` });
          else {
            const input = { datasourceId: ds.id, ...args };
            const { result } = await runTool(def, input, ctx);
            text = toolText(name, result.ok ? result.data : { error: result.error });
          }
          messages.push({ role: "tool", tool_call_id: call.id, content: text });
        }
        continue;
      }
      answer = msg.content ?? "";
      break;
    }
  } catch (e) {
    answer = `（运行失败）${(e as Error).message}`;
  }
  const verdict = accept(answer, t.golden);
  outcomes.push({ id: t.id, question: t.question, pass: verdict.pass, why: verdict.why, turns, calls, answer });
  console.log(`${verdict.pass ? "✓" : "✗"} ${t.id} ${t.question}  —— ${verdict.why}（${turns} 轮，${calls.length} 次工具调用）`);
}

const passed = outcomes.filter((o) => o.pass).length;
console.log(`\nE2E 通过 ${passed}/${outcomes.length}`);
for (const o of outcomes) {
  console.log(`\n--- ${o.id} ---\n问：${o.question}\n工具：${o.calls.join(" / ") || "（无）"}\n答：${o.answer.slice(0, 600)}`);
}
process.exit(0);
