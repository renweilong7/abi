/**
 * 结果工作区 · 连接池
 *
 * 三条池，**彼此不共享**（设计文档 §2.2）：
 *   - `writerPool`：建表 / 写入 / DROP / GC。用 `workspace_writer`。
 *   - `runnerPool`：执行模型 SQL 与读页。用 `workspace_runner`（只读 + RLS）。
 *   - 没有第三条：`resolveRunAccess` 查的是**元数据库**（SQLite），不在这里。
 *
 * ## 为什么每个事务都要重设 SET LOCAL
 *
 * pg 的池化连接会被不同请求复用。`SET`（不带 LOCAL）会把 `statement_timeout`、
 * `search_path`、`abi.user_id` 泄漏给**下一个**借到这条连接的请求 ——
 * 最坏的情况是「上一个用户的 user_id 还留在 current_setting 里」，RLS 就失效了。
 * 所以下面所有事务一律用 `SET LOCAL`：随事务结束自动回滚，不可能跨请求残留。
 *
 * ## 未配置时的行为
 *
 * `ABI_WORKSPACE_URL` 为空 → 整体禁用，所有函数返回 `{ enabled: false }`。
 * 调用方据此降级（查询照常返回、结果不落盘），而不是抛错把查询打挂。
 */
import { Pool, types, type PoolClient } from "pg";
import { applyPgTypeParsers } from "@/server/connectors";

export type WorkspaceStatus = { enabled: boolean; reason?: string };

/** 单次模型 SQL 的执行预算（设计文档 §三：15s / 32MB） */
export const RUNNER_STATEMENT_TIMEOUT_MS = 15_000;
export const RUNNER_WORK_MEM = "32MB";
/** 写入 / 建表 / 读页（服务端自己干的活，给得宽一点） */
export const WRITER_STATEMENT_TIMEOUT_MS = 30_000;

type Pools = { writer: Pool; runner: Pool | null };
const globalForWs = globalThis as unknown as { __abiWorkspace?: Pools };

function writerUrl(): string | undefined {
  return process.env.ABI_WORKSPACE_URL || undefined;
}

/**
 * runner 的连接串：优先 `ABI_WORKSPACE_RUNNER_URL`；
 * **不回落到 writer** —— 少配一个变量不能让模型 SQL 拿到写权限，
 * 那样隔离就形同虚设。缺了就禁用 workspace 的执行能力。
 */
function runnerUrl(): string | undefined {
  return process.env.ABI_WORKSPACE_RUNNER_URL || undefined;
}

function makePool(conn: string, appName: string, max: number): Pool {
  // 与源库 PG 驱动同一套 int8 / numeric 解析，保证「源库读回来」与「结果表读回来」类型一致
  applyPgTypeParsers(types);
  return new Pool({
    connectionString: conn,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // 单位是秒；真正的单查询预算靠事务里的 SET LOCAL 收得更紧
    statement_timeout: WRITER_STATEMENT_TIMEOUT_MS,
    application_name: appName,
  });
}

function getPools(): Pools | null {
  const w = writerUrl();
  if (!w) return null;
  const existing = globalForWs.__abiWorkspace;
  if (existing) return existing;
  const pools: Pools = {
    writer: makePool(w, "abi-workspace-writer", 4),
    // runner 缺配置时**不**用 writer 顶替
    runner: runnerUrl() ? makePool(runnerUrl()!, "abi-workspace-runner", 4) : null,
  };
  // Next.js dev 下模块会被反复求值，挂到 globalThis 上复用连接
  globalForWs.__abiWorkspace = pools;
  return pools;
}

/**
 * 只要 writer 就能做的事（建表 / 写入 / GC / 配额）。
 * 与 `workspaceStatus()` 的区别：后者要求 runner 也在（模型 SQL 要跑）。
 */
export function writerEnabled(): WorkspaceStatus {
  const p = getPools();
  if (!p) return { enabled: false, reason: "未配置 ABI_WORKSPACE_URL" };
  return { enabled: true };
}

/** 当前工作区是否可用（用于工具层决定「落盘 / 降级」） */
export function workspaceStatus(): WorkspaceStatus {
  const p = getPools();
  if (!p) return { enabled: false, reason: "未配置 ABI_WORKSPACE_URL" };
  if (!p.runner) return { enabled: false, reason: "未配置 ABI_WORKSPACE_RUNNER_URL（模型 SQL 没有只读账号可用）" };
  return { enabled: true };
}

export type TxOptions = {
  /** 租户：注入 `SET LOCAL abi.user_id`，供 RLS 策略使用 */
  userId: string;
  /** 只读事务（runner 一律 true；writer 的读页也建议 true） */
  readOnly?: boolean;
  statementTimeoutMs?: number;
  workMem?: string;
};

/**
 * 在 writer 账号上跑一个事务。**只给服务端自己的写操作与 GC 用**，
 * 绝不在里面执行模型 SQL。
 */
export async function withWriter<T>(opts: TxOptions, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const pools = getPools();
  if (!pools) throw new Error("结果工作区未配置");
  return inTx(pools.writer, opts, fn);
}

/**
 * 在 runner 账号上跑一个**只读**事务，用于执行模型 SQL 与读页。
 * 租户、超时、work_mem、search_path 全部 `SET LOCAL`。
 */
export async function withRunner<T>(opts: TxOptions, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const pools = getPools();
  if (!pools?.runner) throw new Error("结果工作区未配置 runner 账号（ABI_WORKSPACE_RUNNER_URL）");
  return inTx(pools.runner, { ...opts, readOnly: true }, fn);
}

async function inTx<T>(pool: Pool, opts: TxOptions, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(opts.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    // 参数化：SET LOCAL 不支持 $1 占位，这里用 set_config 的等价写法避免拼接注入
    await client.query("SELECT set_config('abi.user_id', $1, true)", [opts.userId]);
    await client.query(`SET LOCAL search_path = run_cache`);
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1000, Math.floor(opts.statementTimeoutMs ?? WRITER_STATEMENT_TIMEOUT_MS))}`);
    await client.query(`SET LOCAL work_mem = '${(opts.workMem ?? RUNNER_WORK_MEM).replace(/'/g, "")}'`);
    const out = await fn(client);
    await client.query(opts.readOnly ? "COMMIT" : "COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** 探活：给启动检查与 `/api/health` 之类用，失败只返回状态不抛 */
export async function pingWorkspace(): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const start = Date.now();
  const st = workspaceStatus();
  if (!st.enabled) return { ok: false, message: st.reason ?? "未启用", latencyMs: 0 };
  try {
    await withRunner({ userId: "probe", statementTimeoutMs: 3_000 }, (c) => c.query("SELECT 1"));
    return { ok: true, message: "连接成功", latencyMs: Date.now() - start };
  } catch (e) {
    return { ok: false, message: (e as Error).message, latencyMs: Date.now() - start };
  }
}

/** 测试用：关掉池（生产代码不调用；连接由进程生命周期管理） */
export async function closeWorkspacePools(): Promise<void> {
  const p = globalForWs.__abiWorkspace;
  if (!p) return;
  await p.writer.end().catch(() => {});
  await p.runner?.end().catch(() => {});
  globalForWs.__abiWorkspace = undefined;
}
