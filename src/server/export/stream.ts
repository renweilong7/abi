/**
 * 导出 · 流式读取（按方言各走各的「边读边发」）
 *
 * 这是导出与 `execute_sql` 最本质的区别：**导出不能把结果集整个读进内存**。
 *
 * | 方言 | 怎么做 | 为什么必须这样 |
 * | --- | --- | --- |
 * | PostgreSQL | `pg-cursor`：服务端游标，`read(n)` 只拉 n 行 | `client.query()` 会预取全部行 |
 * | MySQL | `connection.query()` 后 `.stream()` 逐行事件 | `pool.query()` 返回前已把整个结果集读进内存 |
 * | ClickHouse | `JSONEachRow` 响应流逐块解析 | HTTP 流本身就是增量到达的 |
 * | SQLite | 没有流式接口，全量读回后按批吐 | 本地文件库，规模可控（见文末说明） |
 *
 * ## 客户端断开必须传下去
 *
 * 源库连接池很小（PG / MySQL 都是 `max: 4`）。用户点两次导出又关掉浏览器，如果不取消，
 * 源库连接会被「没人读的查询」占住几分钟，别人就连不上了。所以每个实现都监听 `signal`：
 * abort 时立刻结束读取并归还 / 销毁连接。
 *
 * ## 为什么每个方言都从 `getDriver` 拿到的**同一个** driver 上取底层句柄
 *
 * 数据源的连接池由 `connectors/pool.ts` 缓存复用（同一数据源共享），
 * 导出不能另开一条不受管的连接，否则并发上限就形同虚设。
 * 这些底层句柄由 connectors 在 driver 对象上显式暴露（`pgPool` / `mysqlPool` / `clickhouseQuery` / `sqliteClient`）。
 */
import type { Dialect } from "@/server/connectors";

/** 每批吐出多少行（决定内存峰值与首字节延迟：2000 行通常 20~60ms 一批） */
export const EXPORT_BATCH_ROWS = 2_000;

export type Emit = (rows: Record<string, unknown>[]) => void | Promise<void>;

export type StreamResult = {
  /** 驱动返回的列名（用于和台账 columns 对齐） */
  columns: { name: string; type: string }[];
  /** 已吐出的行数 */
  emitted: number;
  durationMs: number;
};

export type StreamOptions = {
  /** 最多读这么多行（= EXPORT_MAX_ROWS）。达到即停止，调用方据此写截断标记 */
  maxRows: number;
  signal?: AbortSignal;
  /** 执行超时（毫秒）：整次导出共享一个预算 */
  timeoutMs: number;
};

export class ExportAbortedError extends Error {
  constructor() {
    super("导出已被取消");
    this.name = "ExportAbortedError";
  }
}

export class ExportTimeoutError extends Error {
  constructor(ms: number) {
    super(`导出超时（${Math.round(ms / 1000)}s）`);
    this.name = "ExportTimeoutError";
  }
}

/* ================================================================ PostgreSQL */

/**
 * connectors 暴露的 PG 句柄（只声明用到的部分，避免这里 import 整包 pg 类型）。
 *
 * 注意 `query()` 的入参可以是 `Submittable`（`pg-query-stream` 就是一个）——
 * pg 会把它当"可提交的查询"挂到连接上，而不是当 SQL 文本执行。
 */
export type PgPoolHandle = {
  connect(): Promise<PgClientHandle>;
};
type PgClientHandle = {
  query(cfg: unknown): Promise<unknown>;
  release(err?: Error): void;
  on?(event: "error", listener: (err: Error) => void): unknown;
  connection?: { stream?: { destroy(): void } };
};

/**
 * PG：**服务端游标**（`pg-query-stream`，内部就是 `pg-cursor`），按批 `FETCH`。
 *
 * 为什么这么绕：`pg-cursor` 本身不能被 `client.query()` 直接接收（它不是 `Submittable`），
 * 单独用 `new Cursor()` 也不会自动挂上 pg 的 rowDescription/dataRow 事件 —— 实测**直接挂起**。
 * `pg-query-stream` 实现了 `Submittable`，交给 pg 后由它负责事件接线，这才是受支持的用法。
 *
 * 与 `execute_sql` 同口径：只读事务 + `SET LOCAL statement_timeout`。
 * 超时由两层构成 —— 事务内 `statement_timeout`（源库自己报错）+ 外层 `setTimeout`
 * （兜住「源库卡住不回包」，此时 destroy socket 让读取立刻失败）。
 */
export async function streamPostgres(
  pool: PgPoolHandle,
  sql: string,
  opts: StreamOptions,
  emit: Emit,
): Promise<StreamResult> {
  const startedAt = Date.now();
  const { default: QueryStream } = await import("pg-query-stream");
  const client = await pool.connect();

  /**
   * **必须给 client 挂 error 监听**。我们会在超时 / 客户端断开时主动 destroy socket；
   * 没有监听时 pg 会把这个错误抛成 `unhandled 'error' event`，在长连接里会**直接带走整个进程**
   * （实测：JSON 流下载中途取消，服务端进程退出）。
   */
  client.on?.("error", () => {
    // 具体错误由 QueryStream 自己发出（见下方 stream.on('error')）
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const killSocket = () => {
    try {
      client.connection?.stream?.destroy();
    } catch {
      /* 已断开 */
    }
  };
  const onAbort = () => killSocket();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  timer = setTimeout(killSocket, opts.timeoutMs);

  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1000, Math.round(opts.timeoutMs))}`);

    const stream = new QueryStream(sql, [], { batchSize: EXPORT_BATCH_ROWS }) as PgQueryStream;
    // pg 会把流当 Submittable 提交；行通过 data 事件推出来
    void client.query(stream);

    /**
     * 用 `for await` 消费，**不用 data + pause/resume**。
     *
     * 手动 pause/resume 有一个很隐蔽的死锁：`pg-cursor.read()` 在 state=busy 时会把回调塞进
     * 队列且**不返回**（`this._queue.push([rows, cb])` 后 return undefined），
     * 于是 `for (const row of rows)` 对 undefined 抛错 → QueryStream 的 `_read` 被中断、
     * 队列里的回调永远不会被调用 → 流不再推进、`end` 也不来（实测：撞上限或跨批次时挂死）。
     * `for await` 由 Node 的 Readable 负责背压，天然没有这个问题。
     */
    let columns: { name: string; type: string }[] = [];
    /** 已 emit 出去的行数 */
    let emitted = 0;
    let batch: Record<string, unknown>[] = [];

    const collectColumns = () => {
      const fields = stream._result?.fields as { name: string; dataTypeID?: number }[] | undefined;
      if (!columns.length) columns = (fields ?? []).map((f) => ({ name: f.name, type: String(f.dataTypeID ?? "") }));
    };

    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      const room = opts.maxRows - emitted;
      const rows = room > 0 ? (batch.length > room ? batch.slice(0, room) : batch) : [];
      batch = [];
      if (rows.length === 0) return;
      emitted += rows.length;
      collectColumns();
      await emit(rows);
    };

    /**
     * 取消用 `Promise.race` 而不是靠循环里检查 aborted：
     * `for await` 在等下一行时是**挂起**的，abort 之后它不会自己醒来（实测：取消后一直挂到超时）。
     * 所以需要一个能立刻失败的分支；被丢弃的那条迭代留在后台，由 socket destroy 让它自然结束。
     */
    let rejectAbort: ((e: Error) => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const onAbortReject = () => {
      killSocket();
      rejectAbort?.(new ExportAbortedError());
    };
    opts.signal?.addEventListener("abort", onAbortReject, { once: true });
    if (opts.signal?.aborted) onAbortReject();

    const consume = async (): Promise<void> => {
      for await (const row of stream as AsyncIterable<Record<string, unknown>>) {
        batch.push(row);
        if (batch.length >= EXPORT_BATCH_ROWS) await flush();
        // 到上限：停止消费（游标不再推进），由 finally 回滚事务释放连接
        if (emitted >= opts.maxRows) break;
      }
      await flush();
    };

    try {
      await Promise.race([consume(), aborted]);
    } finally {
      opts.signal?.removeEventListener("abort", onAbortReject);
    }

    return { columns, emitted, durationMs: Date.now() - startedAt };
  } catch (e) {
    if (opts.signal?.aborted) throw new ExportAbortedError();
    if (Date.now() - startedAt >= opts.timeoutMs - 1_000) throw new ExportTimeoutError(opts.timeoutMs);
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    // 事务必须回滚（只读，但也得结束），再归还连接
    await (client.query("ROLLBACK") as Promise<unknown>).catch(() => undefined);
    client.release(opts.signal?.aborted ? new ExportAbortedError() : undefined);
  }
}

/** `pg-query-stream` 的公开形态（只声明用到的部分，类型声明见 src/types/pg-query-stream.d.ts） */
type PgQueryStream = NodeJS.ReadableStream & {
  destroy(err?: Error): void;
  pause(): void;
  resume(): void;
  on(event: string, listener: (...args: never[]) => void): unknown;
  _result?: { fields?: { name: string; dataTypeID?: number }[] };
};

/* ================================================================ MySQL */

export type MysqlPoolHandle = {
  getConnection(): Promise<MysqlConnectionHandle>;
};
type MysqlConnectionHandle = {
  query(opts: { sql: string; timeout?: number }): Promise<[unknown, unknown]>;
  release(): void;
  destroy(): void;
};

/**
 * MySQL：`getConnection()` → `query().stream()`。
 *
 * **不能用 `pool.query()`**：mysql2 的池查询在 resolve 之前已经把整个结果集读进内存，
 * 10 万行就是几百 MB。必须拿单条连接跑 `query()`（返回的才是可 stream 的结果对象）。
 */
export async function streamMysql(
  pool: MysqlPoolHandle,
  sql: string,
  opts: StreamOptions,
  emit: Emit,
): Promise<StreamResult> {
  const startedAt = Date.now();
  const conn = await pool.getConnection();

  try {
    const [result] = await conn.query({ sql, timeout: opts.timeoutMs });
    const stream = (result as { stream(opts?: object): MutableStream }).stream({ highWaterMark: 1_000 });

    const columnsOf = (row: Record<string, unknown>): { name: string; type: string }[] =>
      Object.keys(row).map((name) => ({ name, type: typeof row[name] }));

    return await new Promise<StreamResult>((resolve, reject) => {
      let columns: { name: string; type: string }[] = [];
      let emitted = 0;
      let batch: Record<string, unknown>[] = [];
      let settled = false;
      /** `pause()` 之后行还会继续到达：用这条链把「处理完一批」串行化，避免并发 emit 乱序 */
      let gate: Promise<void> = Promise.resolve();

      const timer = setTimeout(() => {
        stream.destroy();
        fail(new ExportTimeoutError(opts.timeoutMs));
      }, opts.timeoutMs);
      const onAbort = () => stream.destroy();
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ columns, emitted, durationMs: Date.now() - startedAt });
      };

      const flush = async (): Promise<void> => {
        if (batch.length === 0) return;
        const rows = batch;
        batch = [];
        emitted += rows.length;
        if (columns.length === 0 && rows[0]) columns = columnsOf(rows[0]);
        await emit(rows);
      };

      stream.on("data", (row: Record<string, unknown>) => {
        if (settled || opts.signal?.aborted) return;
        if (emitted + batch.length >= opts.maxRows) {
          stream.destroy();
          gate = gate.then(flush).then(finish).catch(fail);
          return;
        }
        batch.push(row);
        if (batch.length >= EXPORT_BATCH_ROWS) {
          stream.pause();
          gate = gate
            .then(flush)
            .then(() => {
              if (!settled) stream.resume();
            })
            .catch(fail);
        }
      });
      stream.on("end", () => {
        gate = gate.then(flush).then(finish).catch(fail);
      });
      stream.on("error", (e: Error) => {
        fail(opts.signal?.aborted ? new ExportAbortedError() : e);
      });
    });
  } catch (e) {
    if (opts.signal?.aborted) throw new ExportAbortedError();
    throw e;
  } finally {
    // 中途失败 / abort 的连接状态不可信：destroy 而不是 release（不会被复用到下一次查询）
    if (opts.signal?.aborted) conn.destroy();
    else conn.release();
  }
}

type MutableStream = NodeJS.EventEmitter & {
  destroy(): void;
  pause(): void;
  resume(): void;
};

/* ================================================================ ClickHouse */

/**
 * ClickHouse `ResultSet.stream()` 吐出的**一行**。
 *
 * 它**不是字节**：`@clickhouse/client` 在 `stream()` 里做了按行切分的 Transform
 * （`toRows`，objectMode），每次 yield 一个「本次到达的行」数组，每行形如
 * `{ text: '{"a":1}', json() { … } }`。
 *
 * ## 为什么保留 `text` 而不是用它解析后再序列化回 JSON
 *
 * `text` 就是服务端发来的**原始 JSON 文本**，墙上的 64 位整数是靠
 * `output_format_json_quote_64bit_integers=1` 序列化成 `"18446744073709551615"` 的。
 * 解析成 JS 对象再 `JSON.stringify` 回去，大整数会被打回 number 并丢精度（甚至变成 `1e+19`）。
 * CSV 只要逐行落文本，所以直接写 `text` 最忠实。
 *
 * ## 踩过的坑
 *
 * 这里曾把 chunk 当成 `Uint8Array` 交给 `TextDecoder.decode()`，导出在**写表头之后**立刻抛
 * `The "input" argument must be an instance of SharedArrayBuffer` —— 响应头早已发出，
 * 用户拿到的是一个**只有表头**的文件，末尾带 `# __ABI_EXPORT_INCOMPLETE__`。
 * 因为 chunk 是对象而不是字节，错误直到运行时才暴露（类型断言 `as AsyncIterable<Uint8Array>` 把它藏住了）。
 */
export type ClickHouseRowChunk = { text?: string; json?(): unknown };

/** 一行原始 JSON 文本：兼容 `string` / `{text}` / `{json()}` 三种形态 */
function clickHouseRowText(row: unknown): string {
  if (typeof row === "string") return row;
  if (row && typeof row === "object") {
    const r = row as ClickHouseRowChunk;
    if (typeof r.text === "string") return r.text;
    if (typeof r.json === "function") return JSON.stringify(r.json());
  }
  // 走到这里说明驱动形态变了：宁可报得明白，也不要写出一份看不出问题的空文件
  throw new Error(`ClickHouse 导出行格式无法识别（${Object.prototype.toString.call(row)}）`);
}

/**
 * ClickHouse：HTTP 响应本身就是流（`JSONEachRow` 一行一个 JSON 对象）。
 *
 * 驱动已经把流按行切好了（见 `ClickHouseRowChunk`），这里逐行取原始文本 →
 * 每攒够一批就 `emit`。仍然保留了「块是字节」的老路径：旧版客户端（以及测试替身）
 * 会直接给 `Uint8Array`，两种形态都认，谁也不会把对方当成坏数据。
 */
export async function streamClickHouse(
  run: (sql: string, signal: AbortSignal | undefined) => Promise<AsyncIterable<unknown>>,
  sql: string,
  opts: StreamOptions,
  emit: Emit,
): Promise<StreamResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

  const decoder = new TextDecoder("utf-8");
  /** 「字节块」路径的续行缓冲；行对象路径用不到 */
  let carry = "";
  let columns: { name: string; type: string }[] = [];
  let emitted = 0;
  let batch: Record<string, unknown>[] = [];

  const flush = async () => {
    if (batch.length === 0) return;
    const rows = batch;
    batch = [];
    emitted += rows.length;
    await emit(rows);
  };

  /** 写入一行：`raw` 是服务端原始 JSON 文本 */
  const pushRaw = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    const row = JSON.parse(text) as Record<string, unknown>;
    if (columns.length === 0) columns = Object.keys(row).map((name) => ({ name, type: typeof row[name] }));
    batch.push(row);
    if (batch.length >= EXPORT_BATCH_ROWS) await flush();
  };

  /** 字节块：按换行切分，跨块的半行留在 carry 里 */
  const pushBytes = async (chunk: Uint8Array) => {
    carry += decoder.decode(chunk, { stream: true });
    const lines = carry.split("\n");
    carry = lines.pop() ?? "";
    for (const line of lines) {
      if (emitted + batch.length >= opts.maxRows) return;
      await pushRaw(line);
    }
  };

  try {
    const iterable = await run(sql, controller.signal);
    for await (const chunk of iterable) {
      if (emitted + batch.length >= opts.maxRows) break;
      // 驱动形态：`[{text,json()}]`（官方的行/数组两种都兜住）
      if (Array.isArray(chunk)) {
        for (const row of chunk) {
          if (emitted + batch.length >= opts.maxRows) break;
          await pushRaw(clickHouseRowText(row));
        }
        continue;
      }
      // 单行对象（`{text}` / `{json()}`）
      if (chunk && typeof chunk === "object" && !(chunk instanceof Uint8Array)) {
        await pushRaw(clickHouseRowText(chunk));
        continue;
      }
      // 老路径：原始字节块
      if (chunk instanceof Uint8Array) {
        await pushBytes(chunk);
        continue;
      }
      throw new Error(`ClickHouse 导出流返回了无法识别的块（${Object.prototype.toString.call(chunk)}）`);
    }
    if (carry.trim() && emitted + batch.length < opts.maxRows) await pushRaw(carry);
    await flush();
    return { columns, emitted, durationMs: Date.now() - startedAt };
  } catch (e) {
    if (opts.signal?.aborted) throw new ExportAbortedError();
    if (controller.signal.aborted) throw new ExportTimeoutError(opts.timeoutMs);
    throw e;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/* ================================================================ SQLite */

export type SqliteClientHandle = {
  execute(stmt: { sql: string; args: unknown[]; rowMode: "array" }): Promise<{ columns: string[]; rows: unknown[][] }>;
};

/**
 * SQLite：libSQL 没有流式接口，`execute()` 会把结果全读回内存后再按批吐。
 *
 * 这是**唯一一个内存峰值等于全量的方言**。本地文件库通常放的是小数据，
 * 导出上限（20 万行）已经拦住极端规模；将来若要支持真正的大文件库，
 * 应改成 `LIMIT/OFFSET` 分页（代价是源表必须有稳定排序）。
 */
export async function streamSqlite(
  client: SqliteClientHandle,
  sql: string,
  opts: StreamOptions,
  emit: Emit,
): Promise<StreamResult> {
  const startedAt = Date.now();
  const rs = await client.execute({ sql, args: [], rowMode: "array" });
  const columns = rs.columns.map((c) => ({ name: String(c), type: "" }));
  const names = rs.columns.map((c) => String(c));
  const total = Math.min(rs.rows.length, opts.maxRows);
  let emitted = 0;
  for (let i = 0; i < total; i += EXPORT_BATCH_ROWS) {
    if (opts.signal?.aborted) throw new ExportAbortedError();
    const slice = rs.rows.slice(i, Math.min(i + EXPORT_BATCH_ROWS, total));
    const rows = slice.map((r) => {
      const o: Record<string, unknown> = {};
      names.forEach((c, idx) => (o[c] = r[idx]));
      return o;
    });
    emitted += rows.length;
    await emit(rows);
  }
  return { columns, emitted, durationMs: Date.now() - startedAt };
}

export type { Dialect };
