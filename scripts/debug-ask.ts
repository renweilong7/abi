/**
 * 问数链路单次调试脚本（配合 .vscode/launch.json「调试问数链路」使用）
 *
 * 为什么要有它：走 HTTP 调 /api/ask 时，一次提问要经过 Next 的 Route Handler、
 * 中间件和登录态校验，断点会先在框架代码里停好几次，而且每个阶段都要等网络往返。
 * 这个脚本直接调用 `ask()`，一次运行就把整条链路走完，断点只落在业务代码里。
 *
 * 用法：
 *   npx tsx scripts/debug-ask.ts "上周的订单量"
 *   npx tsx scripts/debug-ask.ts "按区域看销售额" --ds ds_xxx
 *
 * 前置条件：
 *   - 已有可用模型（环境变量 ABI_LLM_* 或「模型管理」里配置过）
 *   - 数据库里已有用户与数据源（npm run db:seed）
 *   - ABI_SECRET 与 dev server 一致（否则解密数据源密码 / 模型 Key 会失败）
 */
import { db } from "@/server/db";
import { datasources, users, userRoles, roles } from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { ask } from "@/server/semantic/ask";
import type { SessionUser } from "@/server/auth";
import type { Permission } from "@/server/validation";

/** 构造一个与会话一致的 SessionUser（不经过 cookies） */
async function loadUser(email?: string): Promise<SessionUser> {
  const rows = email
    ? await db.select().from(users).where(eq(users.email, email)).limit(1)
    : (await db.select().from(users).where(eq(users.isAdmin, 1)).limit(1));
  const u = rows[0];
  if (!u) {
    throw new Error(`找不到用户${email ? ` ${email}` : "（管理员）"}，先跑一次 npm run db:seed`);
  }
  const links = await db.select().from(userRoles).where(eq(userRoles.userId, u.id));
  const roleIds = links.map((l) => l.roleId);
  const perms: string[] = [];
  if (roleIds.length > 0) {
    for (const r of await db.select().from(roles).where(inArray(roles.id, roleIds))) {
      try {
        perms.push(...(JSON.parse(r.permissions) as string[]));
      } catch {
        /* 忽略坏权限串 */
      }
    }
  }
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    isAdmin: u.isAdmin === 1,
    roleIds,
    permissions: Array.from(new Set(perms)) as Permission[],
  };
}

async function pickDatasource(id?: string): Promise<string> {
  if (id) return id;
  const all = await db.select().from(datasources);
  if (all.length === 0) throw new Error("还没有数据源，先在平台里接入一个");
  if (all.length > 1) {
    console.log(`有 ${all.length} 个数据源，默认用第一个；可用 --ds 指定：`);
    for (const d of all) console.log(`  ${d.id}  ${d.name}  (${d.type})`);
  }
  return all[0].id;
}

async function main() {
  const argv = process.argv.slice(2);
  const question = argv.find((a) => !a.startsWith("--"));
  if (!question) {
    console.error('用法：npx tsx scripts/debug-ask.ts "你的问题" [--ds <datasourceId>] [--user <email>]');
    process.exit(1);
  }
  const dsArg = argv.includes("--ds") ? argv[argv.indexOf("--ds") + 1] : undefined;
  const userArg = argv.includes("--user") ? argv[argv.indexOf("--user") + 1] : undefined;

  const user = await loadUser(userArg);
  const datasourceId = await pickDatasource(dsArg);

  console.log(`\n用户：${user.name} <${user.email}>${user.isAdmin ? "（管理员）" : ""}`);
  console.log(`数据源：${datasourceId}`);
  console.log(`问题：${question}\n`);

  const started = Date.now();
  // ⬇️ 想要逐步跟链路时，在这一行打普通断点即可（而不是到 ask.ts 里追）
  const result = await ask({ user, question, datasourceId });

  console.log("=".repeat(60));
  console.log(`status      : ${result.status}`);
  console.log(`耗时        : ${result.durationMs ?? Date.now() - started} ms`);
  console.log(`模型        : ${result.model ?? "-"}`);
  console.log(`tokens      : ${result.tokens ?? 0}`);
  console.log(`召回表      : ${result.context?.tables.map((t) => t.name).join("、") || "-"}`);
  console.log(`指标        : ${result.context?.metrics.map((m) => m.name).join("、") || "-"}`);
  if (result.context?.notes?.length) console.log(`说明        : ${result.context.notes.join("；")}`);
  if (result.sql) console.log(`\n--- 模型 SQL ---\n${result.sql}`);
  if (result.guardedSql && result.guardedSql !== result.sql) console.log(`\n--- 实际执行 SQL ---\n${result.guardedSql}`);
  if (result.error) console.log(`\n错误        : ${result.error}`);
  if (result.reply) console.log(`\n回复        : ${result.reply}`);
  if (result.rows) {
    console.log(`\n--- 结果 ${result.rowCount} 行（前 5 行）---`);
    console.table(result.rows.slice(0, 5));
  }
  if (result.trace) {
    console.log(`\n--- 轨迹（${result.trace.twoStage ? "两阶段" : "单阶段"}，共 ${result.trace.totalMs} ms）---`);
    for (const s of result.trace.spans) {
      const tok = s.tokens ? ` · ${s.tokens} tok` : "";
      console.log(`  ${String(s.startMs).padStart(6)}ms  ${s.kind.padEnd(9)} ${s.status.padEnd(7)} ${String(s.durationMs).padStart(6)}ms${tok}  ${s.summary ?? ""}`);
    }
  }
  console.log("=".repeat(60) + "\n");

  process.exit(result.status === "success" ? 0 : 2);
}

main().catch((e) => {
  console.error("\n调试脚本失败：", e);
  process.exit(1);
});
