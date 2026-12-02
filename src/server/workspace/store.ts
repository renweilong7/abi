/**
 * 结果工作区 · 表操作
 *
 * 四件事：建表（带 RLS）、批量写、读页、删表。
 *
 * ## 为什么用 jsonb_populate_recordset 批量写
 *
 * 逐行 `INSERT` 1000 行 ≈ 1000 次往返；`jsonb_populate_recordset` 一次往返全写完，
 * 且是**零 SQL 注入**的：值全在 `$1::jsonb` 参数里，PG 自己按目标列类型解析。
 * 实测 1000 行约 10~20ms（本地 PG 18）。
 *
 * ## 读页为什么用 ORDER BY ctid（以及它**不**保证什么）
 *
 * 缓存表是**一次写入、只读不改**的：没有 UPDATE/DELETE，ctid 严格对应物理写入顺序。
 * 所以翻页用 `ORDER BY ctid` 就能得到**稳定**的分页：同样的 offset 两次读结果一致，
 * 不重不漏（300 行实测逐页读回恰好覆盖 1..300）。
 *
 * **但它不保证「业务顺序」**——这一点必须在文档与 UI 里说清楚：
 * ctid 序 = 我们批量写入时的数组顺序 = 源库 `driver.execute()` 返回的顺序；
 * 而源库本身不承诺顺序（ClickHouse 的 `UNION ALL` 实测返回 `[4,2,3,...]`，
 * PG 无 ORDER BY 时也可能并行扫描）。所以「第一页」不等于「最早 100 行」。
 *
 * 为什么不加一个 `_row_num` 序号列把它"修好"：那只是把**源库的随机顺序**编号后存下来，
 * 读者仍然不知道它是按什么排的，反而更容易误以为有意义。
 * 要业务顺序，就应该在 SQL 里写 `ORDER BY`（工具的提示也这么告诉模型）。
 * 真正需要「按某个键分页」时，用 `ORDER BY <业务键>` 分页而不是 OFFSET 翻缓存。
 *
 * ## 为什么 SELECT * 要展开成列清单
 *
 * 表里有 `_abi_user` 这个 RLS 租户列。`SELECT *` 会把它一起吐给模型，
 * 既暴露内部结构，也会让模型的 `SELECT *` 结果多出一列、与 `columns[]` 对不上。
 *
 * 设计文档：docs/multi-step-analysis-landing.md §3.3 / §4.1
 */
import {
  MAX_IDENT,
  inferValueType,
  normalizeColumns,
  pgTypeWithPrecision,
  quoteIdent,
  type RawColumn,
  type ResultColumn,
} from "./types";
import { RUNNER_STATEMENT_TIMEOUT_MS, withRunner, withWriter } from "./pool";

/** 租户列的列名：RLS 策略用，永远不出现在 columns[] 里 */
export const TENANT_COLUMN = "_abi_user";

/** 结果表的最大列数（防御性上限，与设计文档一致） */
export const MAX_COLUMNS = 200;

/** 建表：`run_cache."<runId>"` + 租户列 + FORCE RLS + 租户策略 */
export function buildCreateTableSql(runId: string, columns: ResultColumn[]): string {
  const cols = columns.map((c) => `${quoteIdent(c.name)} ${c.dataType}`).join(", ");
  const table = `run_cache.${quoteIdent(runId)}`;
  return [
    `CREATE TABLE ${table} (${cols}, ${quoteIdent(TENANT_COLUMN)} text NOT NULL DEFAULT current_setting('abi.user_id', true))`,
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    // FORCE：连表属主（writer）自己也必须过策略 —— 除非本意是运维查数据，否则不该有后门
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY tenant ON ${table} USING (${quoteIdent(TENANT_COLUMN)} = current_setting('abi.user_id', true))`,
  ].join(";\n");
}

export type CreateResult =
  | { ok: true }
  /** 表已存在：说明 runId 撞了（几乎不可能），或上一次写入中途失败留下了半成品 */
  | { ok: false; reason: "exists" | "failed"; message: string };

/**
 * 建表。**幂等策略是「先删再建」**而不是「存在就跳过」：
 * runId 是随机生成的，出现同名只可能是上一次失败残留，此时旧表的内容一定是坏的。
 */
export async function createResultTable(
  runId: string,
  columns: ResultColumn[],
  userId: string,
): Promise<CreateResult> {
  if (columns.length === 0) return { ok: false, reason: "failed", message: "结果没有列，无法建表" };
  if (columns.length > MAX_COLUMNS) {
    return { ok: false, reason: "failed", message: `结果有 ${columns.length} 列，超过上限 ${MAX_COLUMNS}` };
  }
  try {
    await withWriter({ userId }, async (c) => {
      await c.query(`DROP TABLE IF EXISTS run_cache.${quoteIdent(runId)}`);
      await c.query(buildCreateTableSql(runId, columns));
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: "failed", message: (e as Error).message.slice(0, 500) };
  }
}

/**
 * 批量写。`rows` 的键必须是 `columns[].name`（已规范化过的名字），
 * 类型不匹配由 PG 自己报错 —— 比在 JS 侧猜类型错得更少。
 *
 * 返回**实际写入的行数**（PG 的 INSERT 受影响行数），供调用方核对。
 */
export async function bulkInsert(
  runId: string,
  columns: ResultColumn[],
  rows: Record<string, unknown>[],
  userId: string,
): Promise<{ inserted: number }> {
  if (rows.length === 0) return { inserted: 0 };
  const names = columns.map((c) => c.name);
  const table = `run_cache.${quoteIdent(runId)}`;
  // 只取已知列，防止驱动多带了列（例如驱动自动加的别名）导致 populate_recordset 报错
  const payload = rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const n of names) o[n] = r[n] ?? null;
    return o;
  });
  return withWriter({ userId }, async (c) => {
    /**
     * **必须显式列出目标列**，不能写 `INSERT INTO t SELECT * FROM jsonb_populate_recordset(...)`。
     *
     * 后果实测过：`SELECT *` 会把 `_abi_user` 也带进结果集（值来自 `jsonb_populate_recordset`
     * 对缺失字段给的 NULL —— 列默认值只在 **INSERT 缺列** 时才生效，被显式选中就不生效了），
     * 于是插入 NULL、触发 `NOT NULL` 与 RLS 的 WITH CHECK，整批失败。
     * 列出列名后 `_abi_user` 不在目标列里，默认值 `current_setting('abi.user_id')` 才真正起作用。
     */
    const colList = names.map((n) => quoteIdent(n)).join(", ");
    const res = await c.query(
      `INSERT INTO ${table} (${colList})
         SELECT ${colList} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)`,
      [JSON.stringify(payload)],
    );
    return { inserted: res.rowCount ?? 0 };
  });
}

/** 读一页：按插入序（ctid），列清单显式展开，避免带出 `_abi_user` */
export async function readPage(
  runId: string,
  columns: ResultColumn[],
  userId: string,
  offset: number,
  limit: number,
): Promise<Record<string, unknown>[]> {
  const colList = columns.map((c) => quoteIdent(c.name)).join(", ") || "1";
  const table = `run_cache.${quoteIdent(runId)}`;
  return withRunner(
    { userId, statementTimeoutMs: RUNNER_STATEMENT_TIMEOUT_MS },
    async (c) => {
      const res = await c.query(
        `SELECT ${colList} FROM ${table} ORDER BY ctid LIMIT $1 OFFSET $2`,
        [limit, offset],
      );
      return res.rows as Record<string, unknown>[];
    },
  );
}

/**
 * 直接用 runner 执行一条**已改写**的模型 SQL，取前 `maxRows + 1` 行。
 *
 * 调用方（execute_sql）已经在 SQL 里写好 `LIMIT`，这里再兜一层 `SET LOCAL` 超时。
 * 失败原样抛出：错误分类由 `shouldRetryExecution` 在工具层做。
 */
export async function runModelSql(
  sql: string,
  userId: string,
  maxRows: number,
): Promise<{ columns: { name: string; type: string }[]; rows: Record<string, unknown>[]; durationMs: number; truncated: boolean }> {
  const start = Date.now();
  return withRunner({ userId }, async (c) => {
    /**
     * 多取一行判定「源库还有更多」。模型 SQL 已经被 execute_sql 限定过 outer LIMIT，
     * 这里不再改写 SQL，只在**读回之后**截断（与驱动层 truncateRows 同一口径）。
     */
    const res = await c.query(sql);
    const fields = (res.fields ?? []).map((f: { name: string; dataTypeID?: number }) => ({
      name: f.name,
      type: String(f.dataTypeID ?? ""),
    }));
    const all = res.rows as Record<string, unknown>[];
    const truncated = all.length > maxRows;
    return {
      columns: fields,
      rows: truncated ? all.slice(0, maxRows) : all,
      durationMs: Date.now() - start,
      truncated,
    };
  });
}

/** 删表（GC）。不存在视为成功（幂等） */
export async function dropResultTable(runId: string, userId: string): Promise<void> {
  await withWriter({ userId }, (c) => c.query(`DROP TABLE IF EXISTS run_cache.${quoteIdent(runId)}`));
}

/** 测试 / 运维：列出 run_cache 里的表 */
export async function listCacheTables(): Promise<{ name: string; rows: number; bytes: number }[]> {
  return withWriter({ userId: "admin" }, async (c) => {
    const res = await c.query(
      `SELECT c.relname AS name,
              c.reltuples::bigint AS rows,
              pg_total_relation_size(c.oid) AS bytes
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'run_cache' AND c.relkind = 'r'
        ORDER BY c.relname`,
    );
    return res.rows.map((r: { name: string; rows: string; bytes: string }) => ({
      name: r.name,
      rows: Number(r.rows ?? 0),
      bytes: Number(r.bytes ?? 0),
    }));
  });
}

/* ================================================================ 列类型推断 */

/**
 * 把驱动返回的原始列转成**可建表**的 ResultColumn。
 *
 * 三级取类型（设计文档 §3.3 A7）：
 *   1. 源库元数据里的 `dataType`（按列名匹配；最精确，带完整 (p,s) 与 unsigned）
 *   2. 驱动返回的类型码已由调用方翻成类型名（PG oid / MySQL type code）
 *   3. 仍然没有 → 按样本值推断，最后兜底 TEXT
 *
 * 注意第 3 级的顺序：**元数据优先于驱动类型码**，因为驱动给的是结果列的运行期类型
 * （`count(*)` 在 MySQL 里是 LONGLONG、在 PG 里是 int8），而元数据说的是源表**声明的**类型，
 * 对「结果表要保存什么精度」更有意义。
 */
export function resolveResultColumns(
  raw: RawColumn[],
  samples: Record<string, unknown>[],
  knowTypes?: Map<string, string>,
): ResultColumn[] {
  const norm = normalizeColumns(raw);
  return norm.map(({ name, sourceName }) => {
    const rawCol = raw.find((c) => c.name === sourceName);
    /**
     * **扫整列**而不是取第一行：第一行是整数、后面有小数的情况很常见
     * （实测：max_value 首行 7500，第二行 35045.87 → 误判 BIGINT，整批写入失败）。
     */
    const sample = firstNonNull(samples, name);
    const meta = knowTypes?.get(sourceName.toLowerCase());
    // 驱动类型码已由调用方翻成类型名；裸数字（未翻）跳过
    const fromDriver = rawCol?.type && !/^\d+$/.test(rawCol.type) ? rawCol.type : undefined;
    const declared = meta ?? fromDriver;
    /**
     * 传 sample 进去：驱动给的是 `typeof` 的 `"number"` 时，只有样本能区分
     * 整数（BIGINT）与浮点（DOUBLE PRECISION）。
     * 这里传的是「整列是否含小数」的结果，不再依赖单个样本。
     */
    if (declared) return { name, dataType: pgTypeWithPrecision(declared, sample) };
    return { name, dataType: inferValueType(sample) ?? "TEXT" };
  });
}

/**
 * 取某列的**代表样本**：先找第一个非 null 值；若整列存在小数，就返回一个小数。
 *
 * 为什么不是「取第一行」：`max_value` 首行 7500 / 次行 35045.87 的列会被判成
 * BIGINT，写入时报 `invalid input syntax for type bigint`，整批失败（实测）。
 * 判定数值类型必须看整列。
 */
function firstNonNull(samples: Record<string, unknown>[], column: string): unknown {
  let first: unknown = undefined;
  let fraction: number | undefined;
  for (const row of samples) {
    const v = row?.[column];
    if (v === null || v === undefined) continue;
    if (first === undefined) first = v;
    if (typeof v === "number" && !Number.isInteger(v)) {
      fraction = v;
      break;
    }
  }
  return fraction ?? first;
}

/** 导出给测试 / 调用方复用 */
export { MAX_IDENT };
export type { ResultColumn, RawColumn };
