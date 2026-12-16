/**
 * 结果工作区的运行期配置
 *
 * 连接串只来自环境变量 `ABI_WORKSPACE_URL` / `ABI_WORKSPACE_RUNNER_URL`：
 * Docker Compose 会自动注入，非 Compose 部署在部署配置里设置。
 * 前端不提供配置入口。
 *
 * 设计文档：docs/multi-step-analysis-landing.md §2.2
 */

export type WorkspaceConfig = {
  /** 写入账号连接串（workspace_writer） */
  writerUrl: string;
  /** 模型 SQL 只读账号连接串（workspace_runner） */
  runnerUrl: string;
  /** 数据库名与 schema（仅用于展示 / 诊断） */
  database: string;
  schema: string;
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

/** 读取当前生效的配置（每次调用都读环境变量；连接池按签名变化重建） */
export async function getWorkspaceConfig(): Promise<WorkspaceConfig> {
  const writerUrl = process.env.ABI_WORKSPACE_URL || "";
  const runnerUrl = process.env.ABI_WORKSPACE_RUNNER_URL || "";
  return {
    writerUrl,
    runnerUrl,
    database: databaseOf(writerUrl),
    schema: "run_cache",
  };
}

/** 校验一个连接串是否形如 postgres 连接 */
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
