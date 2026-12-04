/**
 * 结果工作区的运行期配置（可在前端「系统设置」里改）
 *
 * ## 为什么要有这一层
 *
 * 结果工作区的连接信息原先只有两个来源：环境变量（改完必须重启）或者没有。
 * 于是「平台跑起来了但多步分析不可用」这种事，只有会改 `.env` 重启服务的人能修。
 * 这一层把配置搬进 `app_settings`（与检索 TopN 同一张表），管理员在页面上填完即生效。
 *
 * ## 三个关键约束
 *
 * 1. **密码加密存**：连接串里有密码，落库前用 `encrypt()`（与数据源密码同一套）。
 *    接口只回显 `maskSecret()` 后的形态，明文永不出库。
 * 2. **热生效**：连接池按「配置签名」判断是否要重建（见 `workspace/pool.ts`）。
 *    改了 URL 不需要重启进程。
 * 3. **环境变量仍然是兜底**：库里没配时用 `ABI_WORKSPACE_URL` /
 *    `ABI_WORKSPACE_RUNNER_URL`；两者都没有才算「未启用」。
 *    这样既有部署不受影响，也能用环境变量做紧急覆盖。
 *
 * 设计文档：docs/multi-step-analysis-landing.md §2.2
 */
import { db } from "@/server/db";
import { appSettings } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { decrypt, encrypt } from "@/server/crypto";
import { parseJson } from "@/lib/utils";

/** 存 app_settings 的 key：与通配的 "app" 分开，避免两处并发写互相覆盖 */
const KEY = "workspace";

export type WorkspaceConfig = {
  /** 写入账号连接串（workspace_writer） */
  writerUrl: string;
  /** 模型 SQL 只读账号连接串（workspace_runner） */
  runnerUrl: string;
  /** 数据库名与 schema，仅用于设置页展示 */
  database: string;
  schema: string;
  /** 配置是否来自数据库（false = 来自环境变量或未配置） */
  source: "db" | "env" | "none";
};

/** 库里存的原始形态：连接串加密 */
type Stored = {
  writerUrl?: string; // 已加密
  runnerUrl?: string; // 已加密
  database?: string;
  schema?: string;
};

/** 从 URL 里取数据库名（不打印密码） */
export function databaseOf(url: string | undefined): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

async function readStored(): Promise<Stored | null> {
  try {
    const [row] = await db.select().from(appSettings).where(eq(appSettings.key, KEY)).limit(1);
    if (!row?.value) return null;
    const raw = parseJson<Stored | null>(row.value, null);
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    // 表还没建 / 库不可用：当作没配，交给环境变量兜底
    return null;
  }
}

/**
 * 读取当前生效的配置。
 *
 * **每次调用都查库**（没有进程内缓存）：结果工作区只有在执行查询时才用到，
 * 频率远低于检索 TopN；一旦缓存，管理员保存后不生效会变成最难排查的那类问题。
 */
export async function getWorkspaceConfig(): Promise<WorkspaceConfig> {
  const stored = await readStored();
  const writerFromDb = stored?.writerUrl ? safeDecrypt(stored.writerUrl) : "";
  const runnerFromDb = stored?.runnerUrl ? safeDecrypt(stored.runnerUrl) : "";

  const writerUrl = writerFromDb || process.env.ABI_WORKSPACE_URL || "";
  const runnerUrl = runnerFromDb || process.env.ABI_WORKSPACE_RUNNER_URL || "";

  const source: WorkspaceConfig["source"] = writerFromDb
    ? "db"
    : process.env.ABI_WORKSPACE_URL
      ? "env"
      : "none";

  return {
    writerUrl,
    runnerUrl,
    database: stored?.database || databaseOf(writerUrl),
    schema: stored?.schema || "run_cache",
    source,
  };
}

/**
 * 保存配置。空串表示「清除这条配置」。
 *
 * `writerUrl` / `runnerUrl` 传明文进来，落库前加密；
 * 传 `undefined` 表示「不修改这一项」（设置页只改了数据库名时不该把密码清空）。
 */
export async function saveWorkspaceConfig(
  patch: { writerUrl?: string; runnerUrl?: string; database?: string; schema?: string },
  actor = "",
): Promise<void> {
  const cur = await getWorkspaceConfig();
  const existing = await readStored();

  // undefined = 不改；"" = 清空；其它 = 覆盖
  const writerUrl =
    patch.writerUrl === undefined ? existing?.writerUrl ?? "" : patch.writerUrl ? encrypt(patch.writerUrl) : "";
  const runnerUrl =
    patch.runnerUrl === undefined ? existing?.runnerUrl ?? "" : patch.runnerUrl ? encrypt(patch.runnerUrl) : "";

  const next: Stored = {
    writerUrl,
    runnerUrl,
    database: patch.database ?? cur.database,
    schema: patch.schema ?? cur.schema,
  };

  const value = JSON.stringify(next);
  await ensureSettingsTable();
  const rows = await db.select({ key: appSettings.key }).from(appSettings).where(eq(appSettings.key, KEY)).limit(1);
  const updatedBy = actor;
  const updatedAt = Math.floor(Date.now() / 1000);
  if (rows.length > 0) {
    await db.update(appSettings).set({ value, updatedBy, updatedAt }).where(eq(appSettings.key, KEY));
  } else {
    await db.insert(appSettings).values({ key: KEY, value, updatedBy, updatedAt });
  }
  // 连接池在下次取用时发现签名变了会自行重建，这里不用通知
}

/** 校验一个连接串是否形如 postgres 连接（设置页保存前先挡一道，避免明显写错） */
export function validatePgUrl(url: string): { ok: true } | { ok: false; message: string } {
  if (!url) return { ok: false, message: "连接串不能为空" };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, message: "不是合法的 URL（形如 postgres://user:pass@host:5432/dbname）" };
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return { ok: false, message: "协议必须是 postgres:// 或 postgresql://" };
  if (!u.hostname) return { ok: false, message: "缺少主机名" };
  if (!u.pathname || u.pathname === "/") return { ok: false, message: "缺少数据库名（URL 末尾的 /dbname）" };
  return { ok: true };
}

/** 给设置页看的状态摘要（不含任何密码） */
export type WorkspaceStatusView = {
  /** 数据库里配了（source=db） */
  configuredInDb: boolean;
  /** 环境变量里有兜底 */
  fromEnv: boolean;
  /** 当前生效的账号（已脱敏） */
  writerAccount: string;
  runnerAccount: string;
  database: string;
  schema: string;
  source: WorkspaceConfig["source"];
};

export async function workspaceStatusView(): Promise<WorkspaceStatusView> {
  const cfg = await getWorkspaceConfig();
  return {
    configuredInDb: cfg.source === "db",
    fromEnv: Boolean(process.env.ABI_WORKSPACE_URL),
    writerAccount: maskUrl(cfg.writerUrl),
    runnerAccount: maskUrl(cfg.runnerUrl),
    database: cfg.database,
    schema: cfg.schema,
    source: cfg.source,
  };
}

/** `postgres://user:***@host:port/db` —— 密码位永远不出现 */
export function maskUrl(url: string): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    u.password = u.password ? "******" : "";
    return u.toString();
  } catch {
    return "（无法解析）";
  }
}

function safeDecrypt(payload: string): string {
  try {
    return decrypt(payload);
  } catch {
    // 换了 ABI_SECRET 之类导致解不开：当作没配，别让整个查询链路崩
    return "";
  }
}

async function ensureSettingsTable(): Promise<void> {
  const { client } = await import("@/server/db");
  await client.execute(
    `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '{}',
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,
  );
}
