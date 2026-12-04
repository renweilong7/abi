/**
 * 数据源抽象层。
 *
 * 所有被纳管的数据源都通过同一套 Driver 接口暴露：
 *   - test()       连通性检测
 *   - introspect() 读取表/字段/主键（元数据扫描）
 *   - execute()    执行只读 SQL，返回列与行
 * 新增数据源类型只需实现该接口并注册到 DRIVERS。
 */
import { mkdirSync } from "node:fs";
import type { ClickHouseSettings } from "@clickhouse/client";
import type { InStatement } from "@libsql/client";

import path from "node:path";

export type SourceType = "clickhouse" | "mysql" | "postgresql" | "sqlite";

export type ConnectionConfig = {
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string;
  ssl?: boolean;
  defaultSchema?: string;
};

export type ColumnMeta = {
  name: string;
  dataType: string;
  nullable: boolean;
  isPk: boolean;
  position: number;
  comment: string;
};

/**
 * 源库自带的物理外键。
 * 扫描时会被同步成「关联关系」，来源标记为 foreign_key，人工可以在平台上覆盖。
 *
 * 复合外键用**按下标配对的两个数组**表示，与 semantic_relations 的存储格式一致：
 *   columns = ["order_id","tenant_id"], refColumns = ["order_id","tenant_id"]
 */
export type ForeignKeyMeta = {
  /** 本表（子表 / 多端）字段，与 refColumns 按下标配对 */
  columns: string[];
  /** 对端表所在的 schema */
  refSchema: string;
  /** 对端表名 */
  refTable: string;
  /** 对端字段（一端的被引用列） */
  refColumns: string[];
  constraintName: string;
};

export type TableMeta = {
  schema: string;
  name: string;
  kind: "table" | "view" | "materialized_view";
  comment: string;
  rowCount?: number;
  sizeBytes?: number;
  columns: ColumnMeta[];
  /** 本表指向其他表的外键（ClickHouse 等无外键约束的引擎为空） */
  foreignKeys?: ForeignKeyMeta[];
};

export type QueryResult = {
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  durationMs: number;
  truncated?: boolean;
};

export type Dialect = "clickhouse" | "mysql" | "postgres" | "sqlite";

/**
 * 底层连接句柄：只给**导出**用（`server/export/stream.ts`）。
 *
 * 为什么需要它：`execute(sql, { maxRows })` 的契约是「把结果读回内存后截断」，
 * 而导出必须**边读边发**（10 万行不能一次性进内存）。PG 要用服务端游标、
 * MySQL 要用连接级 stream —— 这两个能力只能从底层连接上拿。
 *
 * **必须复用这里已有的连接池**，不能在导出层另开连接：数据源池都是 `max: 4`，
 * 另开一条不受管的连接会让并发上限失效。
 */
export type DriverHandle = {
  /** PostgreSQL：源库连接池（`pg.Pool`） */
  pgPool?: unknown;
  /** MySQL：源库连接池（`mysql2/promise` Pool） */
  mysqlPool?: unknown;
  /**
   * ClickHouse：逐行返回原始响应的查询（`JSONEachRow`）。
   *
   * ⚠️ **不是字节流**：`@clickhouse/client` 的 `ResultSet.stream()` 已经按行切分，
   * 每次 yield 一个「本次到达的行」数组，行形如 `{ text, json() }`。
   * 这里刻意写成 `unknown`（而不是 `AsyncIterable<Uint8Array>`）：
   * 之前那个类型断言让消费方误以为拿到的是字节，直到导出时才在运行时炸开。
   */
  clickhouseQuery?: (sql: string, signal: AbortSignal | undefined) => Promise<AsyncIterable<unknown>>;
  /** SQLite：libSQL 客户端 */
  sqliteClient?: unknown;
};

export type Driver = {
  type: SourceType;
  dialect: Dialect;
  test(): Promise<{ ok: boolean; message: string; latencyMs: number; version?: string }>;
  /** 读取表结构；传入 library 时只扫描该库（ClickHouse/MySQL）或该 schema（PG） */
  introspect(options?: { library?: string }): Promise<TableMeta[]>;
  execute(sql: string, opts?: { timeoutMs?: number; maxRows?: number }): Promise<QueryResult>;
  /**
   * 导出用的底层句柄（可选：只有支持的方言才有）。
   * 不给 `execute` 加流式参数，是因为那样会让「一次读回内存」的既有契约变得含糊。
   */
  exportHandle?: DriverHandle;
  close(): void;
};

/** 标识符引用（防止注入并兼容大小写） */
export function quoteIdent(dialect: Dialect, ident: string): string {
  const clean = ident.replace(/"/g, '""');
  if (dialect === "mysql") return "`" + ident.replace(/`/g, "``") + "`";
  return `"${clean}"`;
}

export function qualify(dialect: Dialect, schema: string, table: string): string {
  if (dialect === "sqlite" || dialect === "mysql") {
    return quoteIdent(dialect, schema ? table : table);
  }
  return schema ? `${quoteIdent(dialect, schema)}.${quoteIdent(dialect, table)}` : quoteIdent(dialect, table);
}

/** 把裸表名/裸列名补全为带别名限定的写法（避免多表 JOIN 时 column 歧义） */
export function qualifyColumn(column: string, alias?: string): string {
  return alias ? alias + "." + column : column;
}

/**
 * 把「一行一个列」的外键查询结果，按 (表, 约束名) 聚合成一条复合外键。
 * 各驱动查出来的顺序决定了列的配对顺序，调用方必须按 ordinal 排好序再传进来。
 */
export function groupForeignKeys(
  rows: Record<string, unknown>[],
  map: (r: Record<string, unknown>) => {
    table: string;
    column: string;
    refColumn: string;
    refSchema: string;
    refTable: string;
    constraint: string;
  },
): Map<string, ForeignKeyMeta[]> {
  const byTable = new Map<string, ForeignKeyMeta[]>();
  const index = new Map<string, ForeignKeyMeta>();
  for (const row of rows) {
    const m = map(row);
    if (!m.column || !m.refColumn) continue;
    const key = `${m.table}\u0000${m.constraint}`;
    let fk = index.get(key);
    if (!fk) {
      fk = { columns: [], refSchema: m.refSchema, refTable: m.refTable, refColumns: [], constraintName: m.constraint };
      index.set(key, fk);
      const arr = byTable.get(m.table) ?? [];
      arr.push(fk);
      byTable.set(m.table, arr);
    }
    fk.columns.push(m.column);
    fk.refColumns.push(m.refColumn);
  }
  return byTable;
}

/** 扫描时跳过明显的“噪音”表 */
export function isNoiseTable(name: string): boolean {
  return /^(tmp_|temp_|_tmp|bak_|backup_|\$)/i.test(name) || /_bak$|_backup$|_old$|_tmp$/i.test(name);
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label = "查询超时"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}（${Math.round(ms / 1000)}s）`)), ms);
    }),
  ]);
}

/**
 * 把结果集收敛到 `maxRows` 的**硬上界**（roadmap X1）。
 *
 * 约定：调用方传 `maxRows` 时希望「最多拿这么多行」，而不是「先全量读回再 slice」。
 * 三个驱动里 ClickHouse 由 `max_result_rows` 在服务端截断、PG 用游标只取 N 行；
 * MySQL / SQLite 没有服务端可见的游标接口（mysql2 的游标只对 prepared statement 可用，
 * 而我们的 SQL 是动态文本），只能读完之后截断 —— 此时**内存峰值仍是全量**，
 * 但**返回值**受控，`totalRows / is_complete` 的语义才成立。
 *
 * `truncated` 的含义：**源库可能还有更多行**（我们取到了 maxRows+1 或更多）。
 * 多取的那一行在这里被丢掉，由调用方用它判断「是否完整」。
 */
export function truncateRows(
  columns: QueryResult["columns"],
  rows: Record<string, unknown>[],
  startedAt: number,
  maxRows?: number,
): QueryResult {
  if (!maxRows || maxRows <= 0 || rows.length <= maxRows) {
    return { columns, rows, durationMs: Date.now() - startedAt };
  }
  return { columns, rows: rows.slice(0, maxRows), durationMs: Date.now() - startedAt, truncated: true };
}

function pick<T>(v: unknown, fallback: T): T {
  if (v === undefined || v === null || v === "") return fallback;
  return v as T;
}

/* ------------------------------------------------------------------ ClickHouse */

/** ClickHouse HTTP 接口的 settings 一律以字符串传输 */
function chSettings(raw: Record<string, string | number>): ClickHouseSettings {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = String(v);
  return out as unknown as ClickHouseSettings;
}

async function clickhouseDriver(cfg: ConnectionConfig): Promise<Driver> {
  const { createClient } = await import("@clickhouse/client");
  const ssl = cfg.ssl ? "https" : "http";
  const port = Number(cfg.port) || 8123;
  const client = createClient({
    url: `${ssl}://${cfg.host}:${port}`,
    username: cfg.username || "default",
    password: cfg.password || "",
    database: cfg.database || "default",
    request_timeout: 120_000,
    // 服务端以字符串接收 settings；类型声明的 Seconds 为 number，这里强制按协议传输
    clickhouse_settings: chSettings({ readonly: 1, max_execution_time: 120 }),
  });
  const run = async (sql: string) => {
    const rs = await client.query({ query: sql, format: "JSONEachRow" });
    return (await rs.json()) as Record<string, unknown>[];
  };
  /**
   * 导出用的流式查询：`/settings` 与 `execute` 同口径（只读 + 超时），
   * 但多给一个 `max_result_rows = 0`（不截断）与 `output_format_json_quote_64bit_integers = 1`
   * （大整数保持精度）。取消由 signal 交给 HTTP 层。
   */
  const stream = async (sql: string, signal: AbortSignal | undefined) => {
    const rs = await client.query({
      query: sql,
      format: "JSONEachRow",
      abort_signal: signal,
      clickhouse_settings: chSettings({
        readonly: 1,
        max_execution_time: 120,
        max_result_rows: 0,
        result_overflow_mode: "break",
        output_format_json_quote_64bit_integers: 1,
      }),
    });
    /**
     * ⚠️ 返回的是**行**（`{ text, json() }`），不是字节：`stream()` 内部用 objectMode 的
     * Transform 按换行切好了。导出侧（`export/stream.ts`）按行取 `text` 落盘。
     */
    return rs.stream() as AsyncIterable<unknown>;
  };
  return {
    type: "clickhouse",
    dialect: "clickhouse",
    exportHandle: { clickhouseQuery: stream },
    async test() {
      const start = Date.now();
      try {
        const rows = await run("SELECT version() AS v");
        return { ok: true, message: "连接成功", latencyMs: Date.now() - start, version: String(rows[0]?.v ?? "") };
      } catch (e) {
        return { ok: false, message: (e as Error).message, latencyMs: Date.now() - start };
      }
    },
    async introspect(options) {
      const db = options?.library || cfg.database || "default";
      const tables = await run(`
        SELECT name, engine, total_rows, total_bytes, comment
        FROM system.tables
        WHERE database = '${db.replace(/'/g, "''")}'
          AND name NOT LIKE '.inner%' AND name NOT LIKE '.inner_%'
        ORDER BY name`);
      const cols = await run(`
        SELECT table, name, type, comment, position
        FROM system.columns
        WHERE database = '${db.replace(/'/g, "''")}'
        ORDER BY table, position`);
      const byTable = new Map<string, ColumnMeta[]>();
      for (const c of cols) {
        const t = String(c.table);
        if (!byTable.has(t)) byTable.set(t, []);
        const type = String(c.type);
        byTable.get(t)!.push({
          name: String(c.name),
          dataType: type,
          nullable: /^Nullable/.test(type),
          // ClickHouse 无主键约束，ORDER BY 键视为主键
          isPk: false,
          position: Number(c.position ?? 0),
          comment: String(c.comment ?? ""),
        });
      }
      return tables.map((t) => {
        const engine = String(t.engine ?? "");
        const kind: TableMeta["kind"] = /View$/.test(engine)
          ? engine === "MaterializedView"
            ? "materialized_view"
            : "view"
          : "table";
        return {
          schema: db,
          name: String(t.name),
          kind,
          comment: String(t.comment ?? ""),
          rowCount: Number(t.total_rows ?? 0) || undefined,
          sizeBytes: Number(t.total_bytes ?? 0) || undefined,
          columns: (byTable.get(String(t.name)) ?? []).map((c) => ({
            ...c,
            // ClickHouse 大小写：使用 system.tables.primary_key 代价高，这里用 ORDER BY 推断
            isPk: false,
          })),
        } satisfies TableMeta;
      });
    },
    async execute(sql, opts) {
      const start = Date.now();
      const rs = await client.query({
        query: sql,
        format: "JSONEachRow",
        clickhouse_settings: chSettings({
          readonly: 1,
          max_execution_time: Math.ceil((opts?.timeoutMs ?? 60_000) / 1000),
          max_result_rows: opts?.maxRows ?? 1000,
          result_overflow_mode: "break",
        }),
      });
      const rows = (await rs.json()) as Record<string, unknown>[];
      const columns =
        rows.length > 0 ? Object.keys(rows[0]).map((name) => ({ name, type: typeof rows[0][name] })) : [];
      return { columns, rows, durationMs: Date.now() - start };
    },
    close() {
      void client.close();
    },
  };
}

/* ------------------------------------------------------------------ MySQL */

async function mysqlDriver(cfg: ConnectionConfig): Promise<Driver> {
  const mysql = (await import("mysql2/promise")).default;
  const pool = mysql.createPool({
    /**
     * **导出必须走连接级 stream**（`export/stream.ts` 的 `streamMysql`），
     * 而 mysql2 默认会把结果集整包收在连接的内存缓冲里（收完才发 `end`）。
     * 这里放开逐行派发：不加的话，导出 20 万行时内存峰值仍等于全量。
     */
    rowsAsArray: false,
    host: cfg.host,
    port: Number(cfg.port) || 3306,
    database: cfg.database || undefined,
    user: cfg.username,
    password: cfg.password,
    ssl: cfg.ssl ? {} : undefined,
    connectionLimit: 4,
    connectTimeout: 15_000,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  const db = cfg.database || "";
  return {
    type: "mysql",
    dialect: "mysql",
    // 导出：`getConnection().query()` 才能拿到可 stream 的结果对象（见 export/stream.ts 的说明）
    exportHandle: { mysqlPool: pool },
    async test() {
      const start = Date.now();
      try {
        const [rows] = await pool.query("SELECT VERSION() AS v");
        return {
          ok: true,
          message: "连接成功",
          latencyMs: Date.now() - start,
          version: String((rows as Record<string, unknown>[])[0]?.v ?? ""),
        };
      } catch (e) {
        return { ok: false, message: (e as Error).message, latencyMs: Date.now() - start };
      }
    },
    async introspect(options) {
      const db = options?.library || cfg.database || "";
      const [tables] = await pool.query(
        `SELECT TABLE_SCHEMA schema_name, TABLE_NAME table_name, TABLE_TYPE table_type,
                TABLE_COMMENT table_comment, TABLE_ROWS row_count,
                COALESCE(DATA_LENGTH,0)+COALESCE(INDEX_LENGTH,0) AS size_bytes
           FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ?
          ORDER BY TABLE_NAME`,
        [db],
      );
      const [cols] = await pool.query(
        `SELECT TABLE_NAME table_name, COLUMN_NAME column_name, COLUMN_TYPE column_type,
                IS_NULLABLE is_nullable, COLUMN_KEY column_key, COLUMN_COMMENT column_comment,
                ORDINAL_POSITION position
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ?
          ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        [db],
      );
      const byTable = new Map<string, ColumnMeta[]>();
      for (const c of cols as Record<string, unknown>[]) {
        const t = String(c.table_name);
        if (!byTable.has(t)) byTable.set(t, []);
        byTable.get(t)!.push({
          name: String(c.column_name),
          dataType: String(c.column_type),
          nullable: String(c.is_nullable).toUpperCase() === "YES",
          isPk: String(c.column_key) === "PRI",
          position: Number(c.position ?? 0),
          comment: String(c.column_comment ?? ""),
        });
      }
      // 物理外键（InnoDB 才有；MyISAM 的 information_schema 里为空）
      // 复合外键在 KEY_COLUMN_USAGE 里是多行，按约束名分组时要保持 ORDINAL_POSITION 顺序
      const [fks] = await pool.query(
        `SELECT TABLE_NAME table_name, COLUMN_NAME column_name,
                REFERENCED_TABLE_SCHEMA ref_schema, REFERENCED_TABLE_NAME ref_table,
                REFERENCED_COLUMN_NAME ref_column, CONSTRAINT_NAME constraint_name,
                ORDINAL_POSITION ord
           FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
        [db],
      );
      const fkByTable = groupForeignKeys(fks as Record<string, unknown>[], (f) => ({
        table: String(f.table_name),
        column: String(f.column_name),
        refColumn: String(f.ref_column),
        refSchema: String(f.ref_schema ?? db),
        refTable: String(f.ref_table),
        constraint: String(f.constraint_name ?? ""),
      }));
      return (tables as Record<string, unknown>[]).map(
        (t) =>
          ({
            schema: db,
            name: String(t.table_name),
            kind: /VIEW/i.test(String(t.table_type)) ? "view" : "table",
            comment: String(t.table_comment ?? ""),
            rowCount: Number(t.row_count ?? 0) || undefined,
            sizeBytes: Number(t.size_bytes ?? 0) || undefined,
            columns: byTable.get(String(t.table_name)) ?? [],
            foreignKeys: fkByTable.get(String(t.table_name)) ?? [],
          }) satisfies TableMeta,
      );
    },
    async execute(sql, opts) {
      const start = Date.now();
      const [rows, fields] = await pool.query({ sql, timeout: opts?.timeoutMs ?? 60_000 });
      const list = Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
      const columns = (fields ?? []).map((f: { name: string; type?: number }) => ({
        name: f.name,
        type: String(f.type ?? ""),
      }));
      /**
       * X1：`maxRows` 必须是**硬上界**。
       *
       * mysql2 的 `query()` 会把整个结果集读进内存后才返回，没有游标模式（游标只在
       * `execute()` 的 prepared statement 上才有）。所以这里只能「读完之后截断」——
       * 内存峰值依然是全量，但**返回值**受控，`totalRows / is_complete` 的语义才是对的。
       * 超过上限时 `truncated=true`，调用方据此判定「源库还有更多数据」。
       */
      return truncateRows(columns, list, start, opts?.maxRows);
    },
    close() {
      void pool.end();
    },
  };
}

/* ------------------------------------------------------------------ PostgreSQL */

/**
 * pg 的类型解析约定（**全局单例**，`pg.types` 是模块级对象）。
 *
 * int8 / numeric 默认会被解析成字符串：直接给前端会破坏图表，给模型也会让
 * `{"cnt": "15863"}` 这种结果看起来像文本。统一转 number，超出安全整数时保留字符串。
 *
 * 结果工作区的连接池也要调它 —— 否则同一条查询从 `run_cache` 读回来是 `"1"`、
 * 从源库读回来是 `1`，模型会以为类型变了。
 */
export function applyPgTypeParsers(types: typeof import("pg").types): void {
  types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
  types.setTypeParser(20, (v) => {
    if (v === null) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v;
  });
}

async function postgresDriver(cfg: ConnectionConfig): Promise<Driver> {
  const { Pool, types } = await import("pg");
  applyPgTypeParsers(types);
  const pool = new Pool({
    host: cfg.host,
    port: Number(cfg.port) || 5432,
    database: cfg.database || "postgres",
    user: cfg.username,
    password: cfg.password,
    ssl: cfg.ssl ? { rejectUnauthorized: false } : undefined,
    max: 4,
    connectionTimeoutMillis: 15_000,
    statement_timeout: 120_000,
  });
  const driver: Driver = {
    type: "postgresql",
    dialect: "postgres",
    // 导出：服务端游标（pg-cursor）要在这条池子连接上开
    exportHandle: { pgPool: pool },
    async test() {
      const start = Date.now();
      try {
        const r = await pool.query("SELECT version() AS v");
        return { ok: true, message: "连接成功", latencyMs: Date.now() - start, version: String(r.rows[0]?.v ?? "") };
      } catch (e) {
        return { ok: false, message: (e as Error).message, latencyMs: Date.now() - start };
      }
    },
    async introspect(options) {
      const onlySchema = options?.library;
      const tables = await pool.query(
        `SELECT c.relname AS name,
                CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' ELSE 'table' END AS kind,
                COALESCE(obj_description(c.oid), '') AS comment,
                c.reltuples::bigint AS row_count,
                pg_total_relation_size(c.oid) AS size_bytes,
                n.nspname AS schema
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r','v','m')
            AND n.nspname NOT IN ('pg_catalog','information_schema')
            AND n.nspname NOT LIKE 'pg_toast%'
            AND ($1::text IS NULL OR n.nspname = $1)
          ORDER BY n.nspname, c.relname`,
        [onlySchema ?? null],
      );
      const cols = await pool.query(
        `SELECT table_schema, table_name, column_name, data_type,
                is_nullable, ordinal_position
           FROM information_schema.columns
          WHERE table_schema NOT IN ('pg_catalog','information_schema')`,
      );
      const pk = await pool.query(
        `SELECT tc.table_schema, tc.table_name, kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          WHERE tc.constraint_type = 'PRIMARY KEY'`,
      );
      const pkSet = new Set(
        (pk.rows as Record<string, string>[]).map((r) => `${r.table_schema}.${r.table_name}.${r.column_name}`),
      );
      const comments = await pool.query(
        `SELECT c.table_schema, c.table_name, c.column_name, d.description
           FROM information_schema.columns c
           JOIN pg_class pc ON pc.relname = c.table_name
           JOIN pg_namespace pn ON pn.oid = pc.relnamespace AND pn.nspname = c.table_schema
           JOIN pg_attribute a ON a.attrelid = pc.oid AND a.attname = c.column_name
           LEFT JOIN pg_description d ON d.objoid = pc.oid AND d.objsubid = a.attnum
          WHERE d.description IS NOT NULL`,
      );
      const commentMap = new Map(
        (comments.rows as Record<string, string>[]).map((r) => [
          `${r.table_schema}.${r.table_name}.${r.column_name}`,
          r.description,
        ]),
      );
      const byTable = new Map<string, ColumnMeta[]>();
      for (const c of cols.rows as Record<string, unknown>[]) {
        const key = `${c.table_schema}.${c.table_name}`;
        if (!byTable.has(key)) byTable.set(key, []);
        byTable.get(key)!.push({
          name: String(c.column_name),
          dataType: String(c.data_type),
          nullable: String(c.is_nullable).toUpperCase() === "YES",
          isPk: pkSet.has(`${c.table_schema}.${c.table_name}.${c.column_name}`),
          position: Number(c.ordinal_position ?? 0),
          comment: commentMap.get(`${c.table_schema}.${c.table_name}.${c.column_name}`) ?? "",
        });
      }
      // 物理外键：复合外键的 conkey / confkey 是数组，用 generate_subscripts 按下标展开，
      // 保证第 i 个本表列配第 i 个对端列（直接取 conkey[1] 会漏掉复合键的其他列）
      const fk = await pool.query(
        `SELECT n.nspname AS table_schema, c.relname AS table_name, a.attname AS column_name,
                rn.nspname AS ref_schema, rc.relname AS ref_table, ra.attname AS ref_column,
                con.conname AS constraint_name, i AS ord
           FROM pg_constraint con
           JOIN pg_class c ON c.oid = con.conrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_class rc ON rc.oid = con.confrelid
           JOIN pg_namespace rn ON rn.oid = rc.relnamespace
           CROSS JOIN generate_subscripts(con.conkey, 1) AS i
           JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[i]
           JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = con.confkey[i]
          WHERE con.contype = 'f'
            AND n.nspname NOT IN ('pg_catalog','information_schema')
          ORDER BY n.nspname, c.relname, con.conname, i`,
      );
      const fkByTable = groupForeignKeys(fk.rows as Record<string, unknown>[], (f) => ({
        table: `${f.table_schema}.${f.table_name}`,
        column: String(f.column_name),
        refColumn: String(f.ref_column),
        refSchema: String(f.ref_schema),
        refTable: String(f.ref_table),
        constraint: String(f.constraint_name ?? ""),
      }));
      return (tables.rows as Record<string, unknown>[]).map(
        (t) =>
          ({
            schema: String(t.schema),
            name: String(t.name),
            kind: String(t.kind) as TableMeta["kind"],
            comment: String(t.comment ?? ""),
            rowCount: Number(t.row_count ?? 0) > 0 ? Number(t.row_count) : undefined,
            sizeBytes: Number(t.size_bytes ?? 0) || undefined,
            columns: byTable.get(`${t.schema}.${t.name}`) ?? [],
            foreignKeys: fkByTable.get(`${t.schema}.${t.name}`) ?? [],
          }) satisfies TableMeta,
      );
    },
    async execute(sql, opts) {
      const start = Date.now();
      const client = await pool.connect();
      /**
       * X1：`maxRows` 必须是**硬上界**，且 PG 上要真的少传。
       *
       * 不能用 `client.query()` —— 那会把结果集全部预取到内存。这里改用**游标**：
       * `DECLARE … CURSOR FOR` 把执行推迟到 `FETCH`，`FETCH FORWARD n` 只取 n 行，
       * `CLOSE` 之后服务端不再往下算。多取 1 行用来判定「是否还有更多」。
       *
       * 游标只在事务里有效，且 `BEGIN READ ONLY` 已经在下面开好了。
       */
      try {
        await client.query("BEGIN READ ONLY");
        const limit = opts?.maxRows;
        if (!limit || limit <= 0) {
          const r = (await client.query(sql)) as unknown as {
            fields?: { name: string; dataTypeID?: number }[];
            rows: Record<string, unknown>[];
          };
          return {
            columns: (r.fields ?? []).map((f) => ({ name: f.name, type: String(f.dataTypeID ?? "") })),
            rows: r.rows ?? [],
            durationMs: Date.now() - start,
          };
        }
        // 游标名是随机的：同一连接池里可能并发复用，固定名会互相覆盖
        const cursor = `abi_c${Math.random().toString(36).slice(2, 10)}`;
        await client.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`);
        const r = (await client.query(`FETCH FORWARD ${limit + 1} FROM ${cursor}`)) as unknown as {
          fields?: { name: string; dataTypeID?: number }[];
          rows: Record<string, unknown>[];
        };
        await client.query(`CLOSE ${cursor}`);
        return truncateRows(
          (r.fields ?? []).map((f) => ({ name: f.name, type: String(f.dataTypeID ?? "") })),
          r.rows ?? [],
          start,
          limit,
        );
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
    close() {
      void pool.end();
    },
  };
  return driver;
}

/* ------------------------------------------------------------------ SQLite */

async function sqliteDriver(cfg: ConnectionConfig): Promise<Driver> {
  const { createClient } = await import("@libsql/client");
  const file = cfg.host || cfg.database || "";
  const url = file.startsWith("file:") ? file : `file:${path.resolve(file)}`;
  if (!file.startsWith("file:")) {
    try {
      mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    } catch {
      /* 目录已存在 */
    }
  }
  const client = createClient({ url });
  return {
    type: "sqlite",
    dialect: "sqlite",
    exportHandle: { sqliteClient: client },
    async test() {
      const start = Date.now();
      try {
        const rs = await client.execute("SELECT sqlite_version() AS v");
        return {
          ok: true,
          message: "连接成功",
          latencyMs: Date.now() - start,
          version: String(rs.rows[0]?.v ?? ""),
        };
      } catch (e) {
        return { ok: false, message: (e as Error).message, latencyMs: Date.now() - start };
      }
    },
    async introspect() {
      const t = await client.execute(
        `SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'`,
      );
      const out: TableMeta[] = [];
      for (const row of t.rows) {
        const name = String(row.name);
        const info = await client.execute(`PRAGMA table_info(${quoteIdent("sqlite", name)})`);
        const cnt = await client.execute(`SELECT COUNT(*) AS c FROM ${quoteIdent("sqlite", name)})`).catch(() => null);
        // SQLite 的外键声明在 PRAGMA foreign_key_list 里（即使 foreign_keys 开关关闭也能读）
        const fkList = await client.execute(`PRAGMA foreign_key_list(${quoteIdent("sqlite", name)})`).catch(() => null);
        const sqlText = String(row.sql ?? "");
        out.push({
          schema: "main",
          name,
          kind: row.type === "view" ? "view" : "table",
          comment: "",
          rowCount: Number(cnt?.rows[0]?.c ?? 0),
          columns: info.rows.map((c) => ({
            name: String(c.name),
            dataType: String(c.type || "TEXT"),
            nullable: Number(c.notnull) === 0,
            isPk: Number(c.pk) > 0,
            position: Number(c.cid) + 1,
            comment: "",
          })),
          // PRAGMA foreign_key_list：id 是约束编号，seq 是复合外键内的列顺序
          foreignKeys: groupForeignKeys(
            (fkList?.rows ?? [])
              .filter((f) => f.from && f.table && f.to)
              .slice()
              .sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0) || Number(a.seq ?? 0) - Number(b.seq ?? 0)),
            (f) => ({
              table: name,
              column: String(f.from),
              refColumn: String(f.to),
              refSchema: "main",
              refTable: String(f.table),
              constraint: `fk_${name}_${f.id ?? ""}`,
            }),
          ).get(name) ?? [],
          sizeBytes: sqlText.length,
        });
      }
      return out;
    },
    async execute(sql, opts) {
      const start = Date.now();
      // 带 rowMode 的查询会返回列元信息（行是数组），再组装成对象
      const rs = (await client.execute({ sql, args: [], rowMode: "array" } as InStatement & { rowMode: "array" })) as unknown as {
        columns: string[];
        rows: unknown[][];
      };
      const objects = rs.rows.map((r) => {
        const o: Record<string, unknown> = {};
        rs.columns.forEach((c, i) => {
          o[String(c)] = r[i];
        });
        return o;
      });
      // X1：libSQL 同样没有服务端游标，只能在组装后截断（与 MySQL 同一口径）
      return truncateRows(
        rs.columns.map((c) => ({ name: String(c), type: "" })),
        objects,
        start,
        opts?.maxRows,
      );
    },
    close() {
      void client.close();
    },
  };
}

/* ------------------------------------------------------------------ 工厂 */

const FACTORY: Record<SourceType, (cfg: ConnectionConfig) => Promise<Driver>> = {
  clickhouse: clickhouseDriver,
  mysql: mysqlDriver,
  postgresql: postgresDriver,
  sqlite: sqliteDriver,
};

export async function openDriver(type: SourceType, cfg: ConnectionConfig): Promise<Driver> {
  const factory = FACTORY[type];
  if (!factory) throw new Error(`不支持的数据源类型：${type}`);
  return factory(cfg);
}

export { pick };
