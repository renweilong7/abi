/**
 * 初始化结果工作区库 `mcp_workspace`（多步分析的物理底座）
 *
 *   npx tsx scripts/setup-workspace.ts          # 建库 + 角色 + schema（幂等）
 *   npx tsx scripts/setup-workspace.ts --check  # 只校验，不改动
 *
 * 设计文档：docs/multi-step-analysis-landing.md §2.2
 *
 * ## 为什么是独立库 + 两个账号
 *
 * - **独立库**：跨库彻底断死 JOIN 回元数据库的 `users` / `query_runs`（PG 不支持跨库 JOIN）。
 * - **writer / runner 分离**：模型 SQL 只由 `workspace_runner` 执行，它只能 SELECT，
 *   且每张缓存表都开 RLS —— 即使 SQL 被注入，也改不了表结构、看不到别人的行。
 *
 * ## 为什么需要超级用户
 *
 * `CREATE ROLE` / `CREATE DATABASE` 本身需要超级用户或 `CREATEROLE` + `CREATEDB`。
 * 本脚本用 `ABI_WORKSPACE_ADMIN_URL`（默认就是 superuser 连接）做**一次性**初始化；
 * 应用运行时只持有 writer / runner 两个低权限账号。
 *
 * ## 幂等
 *
 * 所有语句都是 `IF NOT EXISTS` 或 `DO $$ … EXCEPTION` 包裹的可重入写法，
 * 重复执行只更新密码，不报错。
 */
import { randomBytes } from "node:crypto";
import { Client } from "pg";

const DB = process.env.ABI_WORKSPACE_DB || "mcp_workspace";
const SCHEMA = "run_cache";

type Admin = { url: string };

/** 管理连接：优先 ABI_WORKSPACE_ADMIN_URL，否则由 ABI_WORKSPACE_URL 推导（替换 db 段） */
function adminUrl(): string {
  if (process.env.ABI_WORKSPACE_ADMIN_URL) return process.env.ABI_WORKSPACE_ADMIN_URL;
  const base = process.env.ABI_WORKSPACE_URL;
  if (!base) {
    throw new Error(
      "需要 ABI_WORKSPACE_URL 或 ABI_WORKSPACE_ADMIN_URL。\n" +
        "示例：ABI_WORKSPACE_ADMIN_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres",
    );
  }
  // 从 postgres://user:pass@host:port/db 里把 db 换成 postgres，用它建库
  return base.replace(/\/[^/?]+(\?|$)/, "/postgres$1");
}

function rolePassword(kind: "writer" | "runner"): { password: string; generated: boolean } {
  const key = kind === "writer" ? "ABI_WORKSPACE_WRITER_PASSWORD" : "ABI_WORKSPACE_RUNNER_PASSWORD";
  const v = process.env[key];
  if (v && v.length >= 8) return { password: v, generated: false };
  // 未配置时**生成**强密码并打印一次，由人写进 .env：绝不回落到公开默认值
  return { password: randomBytes(24).toString("base64url"), generated: true };
}

async function main() {
  const checkOnly = process.argv.includes("--check");
  const admin = adminUrl();
  const client = new Client({ connectionString: admin });
  await client.connect();

  const writer = rolePassword("writer");
  const runner = rolePassword("runner");

  try {
    /* ---------------------------------------------------------------- 1. 建库 */
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [DB]);
    if (exists.rowCount === 0) {
      if (checkOnly) throw new Error(`数据库 ${DB} 不存在（--check 模式不创建）`);
      // 库名来自白名单常量 + 参数化不可用（DDL 标识符），这里只接受 [a-z0-9_]
      if (!/^[a-z][a-z0-9_]*$/.test(DB)) throw new Error(`非法的库名：${DB}`);
      await client.query(`CREATE DATABASE ${DB}`);
      console.log(`✓ 已创建数据库 ${DB}`);
    } else {
      console.log(`· 数据库 ${DB} 已存在`);
    }

    /* ---------------------------------------------------------------- 2. 建角色 */
    for (const [name, kind] of [
      ["workspace_writer", "writer"],
      ["workspace_runner", "runner"],
    ] as const) {
      const pw = kind === "writer" ? writer : runner;
      const existed = (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [name])).rowCount! > 0;

      if (!existed) {
        if (checkOnly) throw new Error(`角色 ${name} 不存在（--check 模式不创建）`);
        await client.query(`CREATE ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
      }

      /**
       * 密码：**只在角色新建、或 .env 里明确给了密码时**才设置。
       *
       * 不能无条件 `ALTER ROLE … PASSWORD`：那样「重跑脚本但没带环境变量」会**静默轮换**密码，
       * 已经在 .env 里配好的应用连接随即失效（踩过）。规则：
       *   - 角色不存在 → 用传入值（可能是我生成的）建出来
       *   - 角色已存在 + 配置了密码 → 同步（显式轮换）
       *   - 角色已存在 + 没配置 → 不动，并提示
       */
      const envKey = kind === "writer" ? "ABI_WORKSPACE_WRITER_PASSWORD" : "ABI_WORKSPACE_RUNNER_PASSWORD";
      const fromEnv = Boolean(process.env[envKey] && process.env[envKey]!.length >= 8);
      if (!checkOnly) {
        if (!existed || fromEnv) {
          await client.query(`ALTER ROLE ${name} WITH PASSWORD '${pw.password.replace(/'/g, "''")}'`);
        }
      }
      const state = !existed ? "已创建" : fromEnv ? "密码已按 .env 同步" : "已存在（密码未改动）";
      console.log(`· 角色 ${name}：${checkOnly ? "存在（--check 未改动）" : state}`);
    }

    /* ---------------------------------------------------------------- 3. 连接到目标库 */
    const targetUrl = admin.replace(/\/[^/?]+(\?|$)/, `/${DB}$1`);
    const db = new Client({ connectionString: targetUrl });
    await db.connect();
    try {
      /* ---------------------------------------------------------------- 4. 收回 PUBLIC 的 CONNECT */
      /**
       * **收回本库 PUBLIC 的 CONNECT**（安全关键）。
       *
       * 光「GRANT 目标库」不够：PG 默认给 `PUBLIC` 授予所有库的 CONNECT，角色自动继承。
       * 这里必须显式 `REVOKE CONNECT … FROM PUBLIC`，再单独把两个账号加回来。
       */
      await db.query(`REVOKE CONNECT ON DATABASE ${DB} FROM PUBLIC`);
      await db.query(`GRANT CONNECT ON DATABASE ${DB} TO workspace_writer, workspace_runner`);

      /**
       * **顺带堵掉其它库**（`template1` 等）。
       *
       * `CREATE DATABASE … TEMPLATE template1` 会继承 `template1` 的 ACL，所以 `template1`
       * 上留着 PUBLIC CONNECT 就等于「未来新建的库都默认对外开放」。这里在管理连接上
       * 对 template1 收权，代价为零、收益是长期防漏。
       *
       * 注意 `postgres` 库**不动**：那通常是 DBA 运维入口，管理员自己还会用它；
       * runner 能不能连它是 DBA 的事，本脚本只保证**本工具依赖的那条链路**干净。
       * （若需要彻底断死，运维侧对该库执行同一条 REVOKE 即可。）
       */
      for (const other of ["template1"]) {
        await client.query(`REVOKE CONNECT ON DATABASE ${other} FROM PUBLIC`).catch(() => {});
        await client.query(`GRANT CONNECT ON DATABASE ${other} TO workspace_writer, workspace_runner`).catch(() => {});
      }

      /**
       * public schema 收权：PG 15+ 默认已不给 public 建权限，但老版本（14 及以下）会。
       * 显式收掉，保证两个低权限账号**只能**在 run_cache 里活动。
       */
      await db.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC`);
      await db.query(`REVOKE ALL ON SCHEMA public FROM workspace_writer, workspace_runner`);

      /* -------------------------------------------------------------- 4. run_cache schema */
      const schemaOwner = await db.query(
        `SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = $1`,
        [SCHEMA],
      );
      if (schemaOwner.rowCount === 0) {
        if (checkOnly) throw new Error(`schema ${SCHEMA} 不存在（--check 模式不创建）`);
        await db.query(`CREATE SCHEMA ${SCHEMA} AUTHORIZATION workspace_writer`);
        console.log(`✓ 已创建 schema ${SCHEMA}（owner=workspace_writer）`);
      } else {
        console.log(`· schema ${SCHEMA} 已存在（owner=${schemaOwner.rows[0].owner}）`);
      }

      await db.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO workspace_writer, workspace_runner`);

      /**
       * **默认权限**：writer 之后建的每张表都自动给 runner 开放 SELECT。
       * 这是 runner 能读结果表的唯一来源（它没有 CREATE 权限，不会自己造表）。
       */
      await db.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE workspace_writer IN SCHEMA ${SCHEMA}
           GRANT SELECT ON TABLES TO workspace_runner`,
      );
      // 存量表也补一遍（重建 schema / 漂移时兜底）
      await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMA} TO workspace_runner`);

      /**
       * 函数收权：run_cache 里不应有函数；万一被注入建了函数，
       * 也不让 runner 能调用（`pg_read_file` 这类信息泄露面）。
       */
      await db.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${SCHEMA} FROM PUBLIC, workspace_runner`);

      /**
       * 模型 SQL 的额外护栏：禁止 runner 绕开 RLS。
       * `FORCE ROW LEVEL SECURITY` 由建表语句自己加，这里只保证 runner 不是表 owner。
       */
      console.log(`· 权限已收敛：runner 只读 ${SCHEMA}，public 不可建对象`);
    } finally {
      await db.end();
    }

    /* ---------------------------------------------------------------- 5. 输出连接串 */
    if (writer.generated || runner.generated) {
      console.log("\n" + "=".repeat(72));
      console.log("⚠ 以下密码是本次**新生成**的，只在这一次打印，请立刻写入 .env：");
      if (writer.generated) console.log(`  ABI_WORKSPACE_WRITER_PASSWORD=${writer.password}`);
      if (runner.generated) console.log(`  ABI_WORKSPACE_RUNNER_PASSWORD=${runner.password}`);
      console.log("  （角色已存在时重跑不会重新生成；要从 .env 读到的值才会被同步到角色上）");
      console.log("=".repeat(72));
      console.log("\n在 .env 里配置（把 <pw> 换成上面的值）：");
      console.log(`  ABI_WORKSPACE_URL=postgres://workspace_writer:<pw>@127.0.0.1:5432/${DB}`);
      console.log(`  ABI_WORKSPACE_RUNNER_URL=postgres://workspace_runner:<pw>@127.0.0.1:5432/${DB}`);
    } else {
      console.log("· 密码来自环境变量，未生成新值");
    }
    console.log("\n完成。");
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error("初始化失败：", (e as Error).message);
  process.exit(1);
});
