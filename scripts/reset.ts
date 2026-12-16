/**
 * 清空平台元数据库（PostgreSQL）并重建空 schema。
 *
 * 只保留表结构、内置角色与基线业务域；不会创建任何用户或数据源。
 * 清空后请用 `npm run admin:create -- --email <邮箱>` 创建管理员。
 *
 * 这是唯一会丢失配置的入口，因此默认要求交互确认；自动化场景可传 --yes。
 * 平台库的连接串来自 ABI_DB_URL。
 */
import { createInterface } from "node:readline/promises";
import { Client } from "pg";

const SCHEMA = (process.env.ABI_DB_SCHEMA ?? "public").trim();

async function main() {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(SCHEMA)) throw new Error(`ABI_DB_SCHEMA 不是合法标识符：${SCHEMA}`);
  if (!process.env.ABI_DB_URL && !process.env.DATABASE_URL) {
    throw new Error("需要 ABI_DB_URL（PostgreSQL 平台库连接串），例如 postgres://abi:...@127.0.0.1:5432/abi");
  }

  if (!process.argv.includes("--yes")) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = await rl.question(
      `⚠ 将清空平台元数据库（schema=${SCHEMA}），所有用户、数据源、权限、指标等配置都会丢失。\n  确认重建？输入 yes 继续：`,
    );
    rl.close();
    if (ans.trim().toLowerCase() !== "yes") {
      console.log("已取消，数据未改动。");
      return;
    }
  }

  const conn = new Client({
    connectionString: process.env.ABI_DB_URL ?? process.env.DATABASE_URL,
    options: `-c search_path=${SCHEMA}`,
  });
  await conn.connect();
  try {
    // 平台库是专用库；按 schema 整体重建，避免逐个表 TRUNCATE 时漏表
    await conn.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await conn.query(`CREATE SCHEMA "${SCHEMA}"`);
    if (SCHEMA === "public") {
      // 与 Postgres 初始化时 public 的默认 USAGE 权限保持一致
      await conn.query("GRANT USAGE ON SCHEMA public TO PUBLIC");
    }

    // 重建空库结构 + 内置角色 / 基线业务域；不建任何用户或数据源
    const { ensureSchema } = await import("../src/server/db/ddl");
    await ensureSchema((sql) => conn.query(sql));
  } finally {
    await conn.end();
  }

  const { migrate } = await import("../src/server/db/migrate");
  const { closeDb } = await import("../src/server/db");
  await migrate();
  await closeDb();

  console.log("平台库已清空并重建（无用户、无数据源）。");
  console.log("创建管理员：npm run admin:create -- --email you@example.com");
  console.log("Docker 环境：docker compose exec app npm run admin:create -- --email you@example.com");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
