/**
 * 结果工作区 · 一键初始化
 *
 * 部署时只填 PostgreSQL 的地址和管理账号密码，
 * 系统自己完成：建库 → 建两个低权限角色 → 建 run_cache schema → 授权。
 *
 * ## 凭据边界（最重要）
 *
 * 管理账号的密码**只在本次请求的内存里用一次，绝不落库**。落库的只有初始化完成后
 * 生成的 writer / runner 连接串（加密存，见 `workspace/config.ts`），
 * 也就是应用运行时仍然只持有两个低权限账号。
 *
 * ## 需要的权限
 *
 * `CREATE DATABASE` + `CREATE ROLE`：超级用户，或同时具备 `CREATEDB` + `CREATEROLE`
 * 的账号。托管 PG 不允许建库 / 建角色时，只能走「手动填写连接串」。
 *
 * ## 幂等
 *
 * 库 / 角色 / schema 已存在就复用；密码是否重置由调用方决定：
 *   - 页面「一键初始化」传 `resetExistingPasswords: true` —— 必须重置，否则拿不到密码
 *   - CLI 默认 false —— 已有角色且没显式给密码时保持原密码，避免把线上连接串弄坏
 */
import { randomBytes } from "node:crypto";
import { Client } from "pg";

export const DEFAULT_WORKSPACE_DB = "mcp_workspace";
export const WORKSPACE_SCHEMA = "run_cache";
export const WORKSPACE_WRITER = "workspace_writer";
export const WORKSPACE_RUNNER = "workspace_runner";

/** PG 标识符白名单：库名 / schema 名会被拼进 DDL，只接受最保守的形态 */
const IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;

export function isValidIdentifier(value: string): boolean {
  return IDENT_RE.test(value);
}

export function assertIdentifier(value: string, label: string): string {
  const v = value.trim();
  if (!isValidIdentifier(v)) {
    throw new Error(`${label}只能用 a-z、0-9、下划线，并以字母开头（最长 63 个字符）`);
  }
  return v;
}

export type PgEndpoint = {
  host: string;
  port: number;
  username: string;
  password: string;
  /** 默认 postgres；只用于管理连接，不是要创建的业务库 */
  database?: string;
  sslmode?: "disable" | "prefer" | "require";
};

/**
 * 拼管理连接串。用户名 / 密码用 URL API 编码，避免密码里的 `@ / ? #` 把 URL 切断。
 */
export function buildPostgresUrl(e: PgEndpoint): string {
  const host = e.host.trim();
  if (!host) throw new Error("主机不能为空");
  if (host.length > 255 || /[\s/?#@]/.test(host)) throw new Error("主机名不合法");
  const u = new URL("postgres://localhost");
  u.hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  u.port = String(e.port);
  u.username = e.username;
  u.password = e.password;
  u.pathname = `/${e.database || "postgres"}`;
  if (e.sslmode) u.searchParams.set("sslmode", e.sslmode);
  return u.toString();
}

/** 把连接串的库名换掉，其余（账号、参数、sslmode）原样保留 */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/** 用管理连接串的 host / 端口 / 参数，生成某个角色连目标库的连接串 */
export function roleUrl(adminUrl: string, database: string, role: string, password: string): string {
  const u = new URL(adminUrl);
  u.username = role;
  u.password = password;
  u.pathname = `/${database}`;
  return u.toString();
}

export type ProvisionOptions = {
  adminUrl: string;
  /** 管理连接优先使用的库（默认依次尝试 postgres / template1） */
  adminDatabase?: string;
  database?: string;
  schema?: string;
  /** 显式密码；不传则生成 24 字节随机密码 */
  writerPassword?: string;
  runnerPassword?: string;
  /** 已存在的角色是否重置密码，默认 false（CLI 语义）；页面一键初始化必须传 true */
  resetExistingPasswords?: boolean;
  /** 只校验，不创建/修改（CLI --check） */
  checkOnly?: boolean;
  log?: (line: string) => void;
};

export type ProvisionResult = {
  database: string;
  schema: string;
  /** 只有密码已知时才返回；角色已存在且未重置时为 undefined */
  writerUrl?: string;
  runnerUrl?: string;
  writerPassword?: string;
  runnerPassword?: string;
  generated: { writer: boolean; runner: boolean };
  created: { database: boolean; schema: boolean; roles: { writer: boolean; runner: boolean } };
};

type RoleState = { created: boolean; passwordKnown: boolean };

function resolvePassword(given: string | undefined): { value: string; generated: boolean } {
  if (given && given.length >= 8) return { value: given, generated: false };
  return { value: randomBytes(24).toString("base64url"), generated: true };
}

/**
 * 用 `format(%I / %L)` 生成 DDL 再执行。
 *
 * 标识符不能参数化，而手写字符串拼接是 SQL 注入的经典入口；交给 PG 的 format
 * 做引号处理，参数仍然是绑定的，既安全又不用自己写 escaping。
 */
async function ddl(client: Client, template: string, ...args: string[]): Promise<void> {
  /**
   * 参数必须显式 `::text`：`format` 的后续参数是 VARIADIC "any"，
   * PG 无法从调用上下文推断 `$2...` 的类型，会报「could not determine data type of parameter」。
   */
  const placeholders = args.map((_, i) => `$${i + 2}::text`).join(", ");
  const { rows } = await client.query<{ sql: string }>(
    `SELECT format($1::text${placeholders ? `, ${placeholders}` : ""}) AS sql`,
    [template, ...args],
  );
  await client.query(rows[0].sql);
}

/**
 * 管理连接可能连不上 `postgres` 库（有的托管 PG 只给 `defaultdb`），
 * 依次尝试几个「一定存在」的库；认证失败则直接抛，不必再试。
 */
async function connectAdmin(adminUrl: string, preferred: string | undefined, log: (line: string) => void): Promise<Client> {
  const original = (() => {
    try {
      return decodeURIComponent(new URL(adminUrl).pathname.replace(/^\//, ""));
    } catch {
      return "";
    }
  })();
  const candidates = [...new Set([preferred, original, "postgres", "template1"].filter(Boolean) as string[])];

  let last: unknown;
  for (const db of candidates) {
    const client = new Client({
      connectionString: withDatabase(adminUrl, db),
      connectionTimeoutMillis: 10_000,
    });
    try {
      await client.connect();
      if (db !== (preferred || original)) log(`· 管理连接改用 ${db} 库`);
      return client;
    } catch (e) {
      last = e;
      await client.end().catch(() => {});
      const code = (e as { code?: string }).code;
      const msg = (e as Error).message ?? "";
      // 库不存在 → 换下一个；认证/网络失败 → 试下去也没意义
      if (code === "3D000" || /database .* does not exist/i.test(msg)) continue;
      throw e;
    }
  }
  throw last instanceof Error ? last : new Error("无法连接 PostgreSQL 管理库");
}

async function setRolePassword(client: Client, role: string, password: string): Promise<void> {
  await ddl(client, "ALTER ROLE %I WITH PASSWORD %L", role, password);
}

/**
 * 建角色 / 复用角色。新建时直接带上低权限属性；已存在时尽量收紧，但失败不致命
 * （非超级用户可能没有改 SUPERUSER 属性的权限，这时保持原状并提示）。
 */
async function ensureRole(
  client: Client,
  role: string,
  password: string,
  resetPassword: boolean,
  checkOnly: boolean,
  log: (line: string) => void,
): Promise<RoleState> {
  const existed = ((await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount ?? 0) > 0;

  if (!existed) {
    if (checkOnly) throw new Error(`角色 ${role} 不存在（--check 不创建）`);
    await ddl(client, "CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT", role);
    await setRolePassword(client, role, password);
    log(`✓ 已创建角色 ${role}`);
    return { created: true, passwordKnown: true };
  }

  if (checkOnly) {
    log(`· 角色 ${role}：存在（--check 未改动）`);
    return { created: false, passwordKnown: false };
  }

  try {
    await ddl(client, "ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT", role);
  } catch (e) {
    log(`· 无法收紧角色 ${role} 的属性（${(e as Error).message.slice(0, 120)}），保持原状`);
  }

  if (resetPassword) {
    await setRolePassword(client, role, password);
    log(`· 角色 ${role}：已存在，密码已重置`);
    return { created: false, passwordKnown: true };
  }

  log(`· 角色 ${role}：已存在（密码未改动）`);
  return { created: false, passwordKnown: false };
}

/**
 * 初始化一个结果工作区。成功时返回可以直接落库的 writer / runner 连接串。
 */
export async function provisionWorkspace(opts: ProvisionOptions): Promise<ProvisionResult> {
  const log = opts.log ?? (() => {});
  const database = assertIdentifier(opts.database?.trim() || DEFAULT_WORKSPACE_DB, "数据库名");
  const schema = assertIdentifier(opts.schema?.trim() || WORKSPACE_SCHEMA, "schema 名");
  const adminUrl = opts.adminUrl.trim();
  if (!/^postgres(ql)?:\/\//i.test(adminUrl)) throw new Error("管理连接串必须是 postgres:// 或 postgresql://");
  const checkOnly = Boolean(opts.checkOnly);

  const writerPw = resolvePassword(opts.writerPassword);
  const runnerPw = resolvePassword(opts.runnerPassword);
  const resetExisting = Boolean(opts.resetExistingPasswords);
  const resetWriter = resetExisting || Boolean(opts.writerPassword);
  const resetRunner = resetExisting || Boolean(opts.runnerPassword);

  const created: ProvisionResult["created"] = {
    database: false,
    schema: false,
    roles: { writer: false, runner: false },
  };

  /* ------------------------------------------------------------ 1. 管理库：建库 + 建角色 */
  const admin = await connectAdmin(adminUrl, opts.adminDatabase, log);
  let writer: RoleState = { created: false, passwordKnown: false };
  let runner: RoleState = { created: false, passwordKnown: false };
  try {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if (exists.rowCount === 0) {
      if (checkOnly) throw new Error(`数据库 ${database} 不存在（--check 不创建）`);
      await ddl(admin, "CREATE DATABASE %I", database);
      created.database = true;
      log(`✓ 已创建数据库 ${database}`);
    } else {
      log(`· 数据库 ${database} 已存在`);
    }

    writer = await ensureRole(admin, WORKSPACE_WRITER, writerPw.value, resetWriter, checkOnly, log);
    runner = await ensureRole(admin, WORKSPACE_RUNNER, runnerPw.value, resetRunner, checkOnly, log);
    created.roles = { writer: writer.created, runner: runner.created };
  } finally {
    await admin.end().catch(() => {});
  }

  /* ------------------------------------------------------------ 2. 目标库：schema + 权限 */
  const db = new Client({ connectionString: withDatabase(adminUrl, database), connectionTimeoutMillis: 10_000 });
  await db.connect();
  try {
    /* 收回 PUBLIC 的 CONNECT：PG 默认给所有角色 CONNECT，不收回等于本库对全实例开放 */
    await ddl(db, "REVOKE CONNECT ON DATABASE %I FROM PUBLIC", database);
    await ddl(db, "GRANT CONNECT ON DATABASE %I TO %I, %I", database, WORKSPACE_WRITER, WORKSPACE_RUNNER);

    /**
     * public schema 收权：PG 15+ 默认已经不给建权限，但老版本会给。
     * 非超级用户在某些版本上可能没有 public schema 的 owner 权限，失败只提示不中断。
     */
    try {
      await ddl(db, "REVOKE ALL ON SCHEMA public FROM PUBLIC");
      await ddl(db, "REVOKE ALL ON SCHEMA public FROM %I, %I", WORKSPACE_WRITER, WORKSPACE_RUNNER);
    } catch (e) {
      log(`· 无法收紧 public schema（${(e as Error).message.slice(0, 120)}），请确认管理账号权限`);
    }

    const schemaExists =
      ((await db.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rowCount ?? 0) > 0;
    if (!schemaExists) {
      if (checkOnly) throw new Error(`schema ${schema} 不存在（--check 不创建）`);
      await ddl(db, "CREATE SCHEMA %I AUTHORIZATION %I", schema, WORKSPACE_WRITER);
      created.schema = true;
      log(`✓ 已创建 schema ${schema}`);
    } else {
      log(`· schema ${schema} 已存在`);
      if (!checkOnly) {
        // writer 必须是 schema owner，否则它建不了结果表、也设不了默认权限
        try {
          await ddl(db, "ALTER SCHEMA %I OWNER TO %I", schema, WORKSPACE_WRITER);
        } catch (e) {
          log(`· 无法把 schema ${schema} 的 owner 转给 ${WORKSPACE_WRITER}（${(e as Error).message.slice(0, 120)}）`);
        }
      }
    }

    await ddl(db, "GRANT USAGE ON SCHEMA %I TO %I, %I", schema, WORKSPACE_WRITER, WORKSPACE_RUNNER);
    await ddl(db, "GRANT SELECT ON ALL TABLES IN SCHEMA %I TO %I", schema, WORKSPACE_RUNNER);

    /**
     * 默认权限：writer 之后建的每张表自动给 runner SELECT。
     *
     * `FOR ROLE writer` 要求当前账号是 writer 的成员（或超级用户）。托管 PG 的管理账号
     * 不一定满足，所以失败时退回到「用 writer 自己连上去设置」——效果等价，且只需要
     * writer 的密码（一键初始化场景一定拿得到）。
     */
    let defaultsDone = false;
    try {
      await ddl(
        db,
        "ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT ON TABLES TO %I",
        WORKSPACE_WRITER,
        schema,
        WORKSPACE_RUNNER,
      );
      defaultsDone = true;
    } catch (e) {
      log(`· 管理账号无法 FOR ROLE ${WORKSPACE_WRITER} 设默认权限（${(e as Error).message.slice(0, 120)}）`);
    }

    if (!defaultsDone) {
      if (!writer.passwordKnown) {
        throw new Error(
          `管理账号缺少 FOR ROLE ${WORKSPACE_WRITER} 的权限，且没有可用的 writer 密码来补设默认权限；` +
            "请改用超级用户，或显式提供 writer 密码。",
        );
      }
      const writerClient = new Client({
        connectionString: roleUrl(adminUrl, database, WORKSPACE_WRITER, writerPw.value),
        connectionTimeoutMillis: 10_000,
      });
      await writerClient.connect();
      try {
        await ddl(writerClient, "ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT ON TABLES TO %I", schema, WORKSPACE_RUNNER);
        await ddl(writerClient, "GRANT SELECT ON ALL TABLES IN SCHEMA %I TO %I", schema, WORKSPACE_RUNNER);
        defaultsDone = true;
      } finally {
        await writerClient.end().catch(() => {});
      }
    }

    /* run_cache 里不该有函数；万一被注入建了函数，也不让 runner 调用 */
    try {
      await ddl(db, "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC, %I", schema, WORKSPACE_RUNNER);
    } catch (e) {
      log(`· 函数收权跳过（${(e as Error).message.slice(0, 120)}）`);
    }
  } finally {
    await db.end().catch(() => {});
  }

  return {
    database,
    schema,
    writerUrl: writer.passwordKnown ? roleUrl(adminUrl, database, WORKSPACE_WRITER, writerPw.value) : undefined,
    runnerUrl: runner.passwordKnown ? roleUrl(adminUrl, database, WORKSPACE_RUNNER, runnerPw.value) : undefined,
    writerPassword: writer.passwordKnown ? writerPw.value : undefined,
    runnerPassword: runner.passwordKnown ? runnerPw.value : undefined,
    generated: { writer: writerPw.generated, runner: runnerPw.generated },
    created,
  };
}
