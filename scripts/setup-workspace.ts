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
 * 这个脚本用 `ABI_WORKSPACE_ADMIN_URL`（默认就是 superuser 连接）做**一次性**初始化；
 * 应用运行时只持有 writer / runner 两个低权限账号。
 *
 * 初始化逻辑已经抽到 `src/server/workspace/provision.ts`，页面上的「一键初始化」用的
 * 是同一份实现 —— 两条入口不会各自长出一套规则。
 *
 * ## 幂等
 *
 * 库 / 角色 / schema 已存在就复用。writer / runner 两个角色默认共用 `ABI_DB_PASSWORD`；
 * 未设置时生成本次随机密码并随连接串一起打印。
 */
import { DEFAULT_WORKSPACE_DB, provisionWorkspace } from "../src/server/workspace/provision";

const DB = process.env.ABI_WORKSPACE_DB || DEFAULT_WORKSPACE_DB;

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

async function main() {
  const checkOnly = process.argv.includes("--check");
  const quiet = process.argv.includes("--quiet");
  /** writer / runner 共用平台库密码；未显式设置时由 provisionWorkspace 生成随机密码 */
  const shared = process.env.ABI_DB_PASSWORD;
  const passwords = shared && shared.length >= 8 ? { writerPassword: shared, runnerPassword: shared } : {};

  const result = await provisionWorkspace({
    adminUrl: adminUrl(),
    database: DB,
    ...passwords,
    // CLI 语义：没显式给密码就不动已有角色的密码
    resetExistingPasswords: false,
    checkOnly,
    log: (line) => console.log(line),
  });

  if (checkOnly) {
    console.log("\n校验通过：库、角色、schema 都已存在。");
    return;
  }

  if (quiet) {
    // 容器初始化用它：密码已经由部署环境注入，不再把连接串 / 密码打进 docker logs
    console.log("\n结果工作区初始化完成。");
    return;
  }

  if (result.generated.writer || result.generated.runner) {
    console.log("\n" + "=".repeat(72));
    console.log("⚠ 本次生成了新的 workspace 角色密码，已包含在下面的连接串里，请保存到 .env。");
    console.log("=".repeat(72));
  }

  if (result.writerUrl && result.runnerUrl) {
    console.log("\n在 .env 里配置：");
    console.log(`  ABI_WORKSPACE_URL=${result.writerUrl}`);
    console.log(`  ABI_WORKSPACE_RUNNER_URL=${result.runnerUrl}`);
  } else {
    console.log("\n角色已存在且密码未改动：继续使用现有连接串即可。");
  }

  console.log("\n完成。");
}

main().catch((e) => {
  console.error("初始化失败：", (e as Error).message);
  process.exit(1);
});
