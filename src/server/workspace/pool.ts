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
import { getWorkspaceConfig } from "./config";

export type WorkspaceStatus = { enabled: boolean; reason?: string };

/** 单次模型 SQL 的执行预算（设计文档 §三：15s / 32MB） */
export const RUNNER_STATEMENT_TIMEOUT_MS = 15_000;
export const RUNNER_WORK_MEM = "32MB";
/** 写入 / 建表 / 读页（服务端自己干的活，给得宽一点） */
export const WRITER_STATEMENT_TIMEOUT_MS = 30_000;

type Pools = { writer: Pool; runner: Pool | null; signature: string };
const globalForWs = globalThis as unknown as { __abiWorkspace?: Pools };

/**
 * 解析当前生效的连接串：**数据库配置优先，环境变量兜底**。
 *
 * 每次取池都会读一次配置（config.ts 里不缓存），但只有**签名变化**时才重建池 ——
 * 管理页保存后下一条查询就用新配置，不用重启。
 */
type Resolved = { writer: string; runner: string | null; signature: string };

async function resolveUrls(): Promise<Resolved | null> {
  const cfg = await getWorkspaceConfig();
  if (!cfg.writerUrl) return null;
  /**
   * runner 缺配置时**不**用 writer 顶替：
   * 少配一个账号不能让模型 SQL 拿到写权限，那样隔离就形同虚设。
   */
  const runner = cfg.runnerUrl || null;
  // 签名含密码：改了密码也要重建池，否则旧连接继续用旧凭据
  const signature = `${cfg.writerUrl}\u0000${runner ?? ""}`;
  return { writer: cfg.writerUrl, runner, signature };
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

/** 当前池 + 它对应的配置签名；签名变了就整体重建 */
function getPools(resolved: Resolved): Pools {
  const existing = globalForWs.__abiWorkspace;
  if (existing && existing.signature === resolved.signature) return existing;

  // 配置变了：旧池上可能还有正在跑的事务，**不能立刻 end()**，
  // 只把它从全局摘掉，让它自然空闲回收（TCP 层超时兜底）
  const pools: Pools = {
    writer: makePool(resolved.writer, "abi-workspace-writer", 4),
    runner: resolved.runner ? makePool(resolved.runner, "abi-workspace-runner", 4) : null,
    signature: resolved.signature,
  };
  // Next.js dev 下模块会被反复求值，挂到 globalThis 上复用连接
  globalForWs.__abiWorkspace = pools;
  return pools;
}

async function current(): Promise<Pools | null> {
  const resolved = await resolveUrls();
  if (!resolved) {
    globalForWs.__abiWorkspace = undefined;
    return null;
  }
  return getPools(resolved);
}

/**
 * 只要 writer 就能做的事（建表 / 写入 / GC / 配额）。
 * 与 `workspaceStatus()` 的区别：后者要求 runner 也在（模型 SQL 要跑）。
 */
export async function writerEnabled(): Promise<WorkspaceStatus> {
  const p = await current();
  if (!p) return { enabled: false, reason: "结果工作区未配置（系统设置里填连接串，或设 ABI_WORKSPACE_URL）" };
  return { enabled: true };
}

/** 当前工作区是否可用（用于工具层决定「落盘 / 降级」） */
export async function workspaceStatus(): Promise<WorkspaceStatus> {
  const p = await current();
  if (!p) return { enabled: false, reason: "结果工作区未配置（系统设置里填连接串，或设 ABI_WORKSPACE_URL）" };
  if (!p.runner) {
    return { enabled: false, reason: "缺少模型 SQL 的只读账号（系统设置里填 runner 连接串）" };
  }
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
  const pools = await current();
  if (!pools) throw new Error("结果工作区未配置");
  return inTx(pools.writer, opts, fn);
}

/**
 * 在 runner 账号上跑一个**只读**事务，用于执行模型 SQL 与读页。
 * 租户、超时、work_mem、search_path 全部 `SET LOCAL`。
 */
export async function withRunner<T>(opts: TxOptions, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const pools = await current();
  if (!pools?.runner) throw new Error("结果工作区未配置 runner 账号（系统设置或 ABI_WORKSPACE_RUNNER_URL）");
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
/**
 * 启动期断言：**runner 账号绝不能有写权限**。
 *
 * ## 为什么需要这个检查
 *
 * 「只有平台能写结果工作区」目前靠两层独立机制保证：
 *   1. 应用层：`guard` 只放行单条 SELECT/WITH，DDL/DML 一律拒绝
 *   2. 数据库层：`workspace_runner` 对 `run_cache` 只有 SELECT
 *
 * 第 2 层是**最终防线**（绕过应用层也写不进去），但它只存在于数据库授权里。
 * 如果有人手滑给 runner 补了 INSERT、或迁移脚本重建角色时授多了，
 * 应用层看起来一切正常，防线却已经没了 —— 而外部 Agent 正是通过 runner 执行模型 SQL 的。
 *
 * 所以启动时主动验一次：真有写权限就大声报出来，而不是等出事才发现。
 * 检查失败（连不上 / 未启用）不阻塞启动：工作区本身就是可选能力。
 */
export async function assertRunnerReadOnly(): Promise<{ checked: boolean; violations: string[] }> {
  const st = await workspaceStatus();
  if (!st.enabled) return { checked: false, violations: [] };
  try {
    return await withWriter({ userId: "admin" }, async (c) => {
      // 用 writer 查权限函数：它总能读 catalog，且不需要 runner 自己写任何东西
      const res = await c.query<{ violations: string[] }>(`
        WITH probe AS (
          SELECT table_schema || '.' || quote_ident(table_name) AS tbl
          FROM information_schema.tables
          WHERE table_schema = 'run_cache' AND table_type = 'BASE TABLE'
          LIMIT 1
        )
        SELECT array_remove(ARRAY[
          CASE WHEN has_schema_privilege('workspace_runner','run_cache','CREATE')
               THEN 'runner 可建表（run_cache.CREATE）' END,
          CASE WHEN (SELECT count(*) FROM probe) > 0 AND has_table_privilege(
                 'workspace_runner', (SELECT tbl FROM probe), 'INSERT') THEN 'runner 可 INSERT' END,
          CASE WHEN (SELECT count(*) FROM probe) > 0 AND has_table_privilege(
                 'workspace_runner', (SELECT tbl FROM probe), 'UPDATE') THEN 'runner 可 UPDATE' END,
          CASE WHEN (SELECT count(*) FROM probe) > 0 AND has_table_privilege(
                 'workspace_runner', (SELECT tbl FROM probe), 'DELETE') THEN 'runner 可 DELETE' END,
          CASE WHEN (SELECT count(*) FROM probe) > 0 AND has_table_privilege(
                 'workspace_runner', (SELECT tbl FROM probe), 'TRUNCATE') THEN 'runner 可 TRUNCATE' END
        ], NULL) AS violations
      `);
      return { checked: true, violations: res.rows[0]?.violations ?? [] };
    });
  } catch (e) {
    return { checked: false, violations: [`检查失败：${(e as Error).message.slice(0, 200)}`] };
  }
}

/**
 * 连通性探针。除了「连得上」，还顺带检查 `run_cache` schema 是否存在 ——
 * 之前只看 `SELECT 1`，缺 schema 也会显示「已就绪」，管理员配完才发现结果落不了盘。
 */
export async function pingWorkspace(): Promise<{
  ok: boolean;
  message: string;
  latencyMs: number;
  hasSchema?: boolean;
}> {
  const start = Date.now();
  const st = await workspaceStatus();
  if (!st.enabled) return { ok: false, message: st.reason ?? "未启用", latencyMs: 0 };
  try {
    const hasSchema = await withRunner({ userId: "probe", statementTimeoutMs: 3_000 }, async (c) => {
      const res = await c.query<{ has: boolean }>("SELECT to_regnamespace('run_cache') IS NOT NULL AS has");
      return res.rows[0]?.has === true;
    });
    return {
      ok: true,
      message: hasSchema ? "连接成功" : "连接成功，但缺少 run_cache schema",
      latencyMs: Date.now() - start,
      hasSchema,
    };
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
