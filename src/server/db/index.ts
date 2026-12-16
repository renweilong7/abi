import { Pool, type PoolConfig } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";

/**
 * 平台元数据库（PostgreSQL）
 *
 * 系统自身的数据（用户 / 权限 / 治理资产 / 会话 / 审计 / 提案）全部放在这里，
 * 与结果工作区（`mcp_workspace`）是两个独立的 database，避免结果 SQL 与平台数据
 * 共享同一套权限边界。业务数据仍然留在被纳管的各数据源里。
 *
 * 连接串来自 `ABI_DB_URL`（Docker Compose 里形如
 * postgres://abi:...@postgres:5432/abi）。`ABI_DB_SCHEMA` 只给测试用：
 * 每个用例可以落到自己的 schema，靠 search_path 隔离。
 */
const SCHEMA = (process.env.ABI_DB_SCHEMA ?? "").trim();
if (SCHEMA && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(SCHEMA)) {
  throw new Error(`ABI_DB_SCHEMA 不是合法标识符：${SCHEMA}`);
}

const max = Number(process.env.ABI_DB_POOL_MAX ?? 10);

function makePool(): Pool {
  const config: PoolConfig = {
    connectionString: process.env.ABI_DB_URL ?? process.env.DATABASE_URL,
    max: Number.isFinite(max) && max > 0 ? max : 10,
    // CLI 脚本（管理员创建 / 清库重建 / 测试）跑完后允许进程自然退出；Next 服务不受影响
    allowExitOnIdle: true,
    ...(SCHEMA ? { options: `-c search_path=${SCHEMA}` } : {}),
  };
  const p = new Pool(config);
  // 空闲连接被数据库端断开时不要让进程收到未处理的 'error' 事件
  p.on("error", (err) => {
    console.error("[abi] 平台库连接池错误:", err.message);
  });
  return p;
}

// Next.js dev 下模块会被反复求值，挂到 globalThis 上复用连接池
const globalForDb = globalThis as unknown as { __abiPool?: Pool };

export const pool: Pool = globalForDb.__abiPool ?? makePool();
if (process.env.NODE_ENV !== "production") globalForDb.__abiPool = pool;

export const db = drizzle(pool, { schema });

/* ------------------------------------------------------------------ 兼容层 */

/**
 * 旧代码（以及测试夹具）用 `client.execute({ sql, args })` 的 libSQL 风格执行原生 SQL。
 *
 * 平台库切到 PG 后保留这一层，但只把 `?` 占位符转成 `$1`：
 * 新代码尽量用 drizzle / `$n`，别在这里堆 SQLite 方言兼容逻辑。
 * 数据库函数、PRAGMA 之类的 SQLite 专有语法必须改掉，不存在兼容。
 */
export type ExecuteInput = string | { sql: string; args?: unknown[] };

/** 把 SQL 里的 `?` 占位符换成 PG 的 `$n`（跳过字符串、标识符与注释） */
export function toPgPlaceholders(sql: string): string {
  let out = "";
  let n = 0;
  let state: "normal" | "single" | "double" | "line" | "block" = "normal";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (state === "single") {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next!;
        i++;
      } else if (ch === "'") state = "normal";
      continue;
    }
    if (state === "double") {
      out += ch;
      if (ch === '"' && next === '"') {
        out += next!;
        i++;
      } else if (ch === '"') state = "normal";
      continue;
    }
    if (state === "line") {
      out += ch;
      if (ch === "\n") state = "normal";
      continue;
    }
    if (state === "block") {
      out += ch;
      if (ch === "*" && next === "/") {
        out += next!;
        i++;
        state = "normal";
      }
      continue;
    }
    if (ch === "'") {
      state = "single";
      out += ch;
      continue;
    }
    if (ch === '"') {
      state = "double";
      out += ch;
      continue;
    }
    if (ch === "-" && next === "-") {
      state = "line";
      out += ch + next!;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "block";
      out += ch + next!;
      i++;
      continue;
    }
    if (ch === "?") {
      out += `$${++n}`;
      continue;
    }
    out += ch;
  }
  return out;
}

export const client = {
  async execute(input: ExecuteInput): Promise<{ rows: Record<string, unknown>[]; rowsAffected: number }> {
    const sql = typeof input === "string" ? input : input.sql;
    const args = typeof input === "string" ? [] : (input.args ?? []);
    const res = await pool.query(toPgPlaceholders(sql), args);
    return { rows: res.rows as Record<string, unknown>[], rowsAffected: res.rowCount ?? 0 };
  },
};

/** 脚本 / 测试收尾：结束连接池（不调用的话 pg 的连接可能让脚本挂住） */
export async function closeDb(): Promise<void> {
  await pool.end();
}

export { schema };
