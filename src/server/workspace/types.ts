/**
 * 结果工作区 · 纯函数层（不连任何数据库）
 *
 * 两件事，都决定「写进 `run_cache` 的表长什么样」：
 *   1. `normalizeColumns`：物理库回来的列名常常不能直接用（重复、匿名、空、含引号）
 *   2. `mapColumnType`：源库类型 → PG 精确类型（精度不能丢，否则后续计算会悄悄四舍五入）
 *
 * 放在这里而不是 store.ts，是因为它们**不需要数据库**，可以在 `test-workspace.ts`
 * 里被穷举验证；store.ts 只负责把它们的结论拼成 SQL。
 *
 * 设计文档：docs/multi-step-analysis-landing.md §3.3 / §4
 */

/** 结果列：模型在 `columns[]` 里看到的名字与类型，必须与 PG 表里的**完全一致** */
export type ResultColumn = {
  name: string;
  /** PG 侧落地类型（BIGINT / NUMERIC(p,s) / TEXT …） */
  dataType: string;
  /** 语义角色（来自字段资产），仅在结果来自带指标的表时非空 */
  role?: string;
};

/** 驱动返回的原始列元信息 */
export type RawColumn = { name: string; type?: string };

/* ================================================================ 列名规范化 */

/** PG 标识符上限（NAMEDATALEN - 1）；超长列名会被静默截断，必须自己先截 */
export const MAX_IDENT = 63;

/**
 * 规范化列名，保证「能建表、能引用、且与返回给模型的名字一致」。
 *
 * 规则（顺序有讲究）：
 *   1. 空名 / `?column?` / `_no_column_` → `_col_{i}`（PG 与 mysql2 对匿名列的默认名不同，都要覆盖）
 *   2. 与前面重名（大小写不敏感）→ 追加 `_2`、`_3`……（`SELECT a.id, b.id` 的典型形态）
 *   3. 截断到 63 字节（PG 上限），截断后再去重
 *
 * **大小写**：PG 的引号标识符是大小写敏感的，`"ID"` 与 `"id"` 可以共存；
 * 但模型与前端都是按名取值，两个只差大小写的列会让人混淆、也会让 `jsonb_populate_recordset`
 * 的字段映射产生歧义。所以这里按**小写**去重，保留首个出现的原始大小写。
 */
export function normalizeColumns(cols: RawColumn[]): { name: string; sourceName: string }[] {
  const seen = new Map<string, number>();
  const out: { name: string; sourceName: string }[] = [];

  for (let i = 0; i < cols.length; i++) {
    const raw = (cols[i]?.name ?? "").toString();
    let base = cleanName(raw, i);
    base = truncate(base, MAX_IDENT);

    const key = base.toLowerCase();
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    let name = base;
    if (n > 0) {
      // 截断后的可用长度要扣掉后缀，避免 `xxx_2` 又超 63
      const suffix = `_${n + 1}`;
      name = `${truncate(base, MAX_IDENT - suffix.length)}${suffix}`;
      // 极端情况下 `a_2` 自己也撞了：继续加后缀直到唯一
      let bump = n + 1;
      while (seen.has(name.toLowerCase())) {
        bump++;
        const s2 = `_${bump}`;
        name = `${truncate(base, MAX_IDENT - s2.length)}${s2}`;
      }
      seen.set(name.toLowerCase(), 1);
    }
    out.push({ name, sourceName: raw });
  }
  return out;
}

/** 把不能当标识符的原始列名收拾成可建表的形态 */
function cleanName(raw: string, index: number): string {
  const name = raw.trim();
  // 驱动对匿名表达式列的默认名：PG 是 "?column?"，mysql2 是表达式原文，libSQL 是列序号
  if (!name || name === "?column?" || name === "_no_column_" || /^\d+$/.test(name)) return `_col_${index + 1}`;
  return name;
}

/** 按**字节**截断（PG 的 63 是字节不是字符，中文列名会占 3 字节） */
function truncate(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let out = "";
  for (const ch of s) {
    if (Buffer.byteLength(out + ch, "utf8") > maxBytes) break;
    out += ch;
  }
  return out || `_col`;
}

/** PG 标识符加引号（结果表的列名与表名都要走这里） */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/* ================================================================ 类型映射 */

/** PG 侧可用的落地类型 */
export type PgType =
  | "BIGINT"
  | "NUMERIC"
  | "DOUBLE PRECISION"
  | "BOOLEAN"
  | "DATE"
  | "TIMESTAMPTZ"
  | "JSONB"
  | "TEXT";

/**
 * 源库类型名 → PG 类型。
 *
 * 覆盖三套命名（ClickHouse / MySQL / PG 自身）与它们的修饰形态，例如：
 *   Nullable(String) / LowCardinality(Nullable(String)) / UInt8 / DateTime64(3, 'UTC')
 *   varchar(255) / bigint unsigned / datetime(3) / tinyint(1)
 *   timestamp with time zone / numeric(38,10) / jsonb / text[]
 *
 * **精度由 `pgTypeWithPrecision` 负责**：本函数只回答「哪一类」，因为
 * `varchar(255)` 落 TEXT 时不该带精度，只有 numeric 系才需要保留 `(p, s)`。
 */
/**
 * JS `typeof` 的字面量 → PG 类型。只有「整名的两个字面量」才命中，
 * `"string"` 会被当成文本列，`"number"` 交给样本区分整数/浮点（见调用处）。
 */
function jsTypeOf(lower: string): PgType | null {
  if (lower === "boolean") return "BOOLEAN";
  if (lower === "string" || lower === "object") return lower === "string" ? "TEXT" : "JSONB";
  return null;
}

export function mapColumnType(rawType: string | undefined | null, sample?: unknown): PgType {
  const t = stripWrappers(String(rawType ?? "").trim());
  const lower = t.toLowerCase();

  /* ---- 布尔（必须排在整型前：MySQL 的 tinyint(1) 就是布尔） */
  if (/^bool(ean)?$/.test(lower)) return "BOOLEAN";
  if (/^tinyint\(1\)$/.test(lower)) return "BOOLEAN";

  /* ---- 日期时间（必须排在纯日期前：`datetime(3)` / `timestamp` 以 date 开头） */
  if (/^date32$/.test(lower)) return "DATE";
  if (/^date.*\[\]$/.test(lower)) return "JSONB";
  if (/^(date)(\b.*)?$/.test(lower) && !/^datetime/.test(lower)) return "DATE";
  if (/^(datetime|timestamp|timestamptz|datetime64)/.test(lower)) return "TIMESTAMPTZ";
  // 纯时间（无日期）：PG 有 TIME，但结果表用来计算与展示，TEXT 更稳（避免时区困惑）
  if (/^(time|timetz)(\s*\(\d+\))?$/.test(lower)) return "TEXT";

  /* ---- 复合类型 → JSONB */
  if (/\[\]$/.test(lower)) return "JSONB";
  if (/^(array|map|tuple|nested|object|json|jsonb)\b/.test(lower)) return "JSONB";
  if (/(^|\b)(array|map|tuple)\s*\(/.test(lower)) return "JSONB";

  /* ---- 浮点 / 定点 */
  if (/^(float|double|real|float32|float64)\b/.test(lower)) return "DOUBLE PRECISION";
  /**
   * ClickHouse 驱动的列元信息是 **JS `typeof` 字面量**（"number" / "string" / "boolean"），
   * 不是数据库类型名。必须先识别它们，否则 `number` 会被下面的 Oracle `number` 分支
   * 当成定点数 —— `SELECT 1 AS a` 就会被建成 NUMERIC（实测踩过）。
   */
  // `number` 本身无法区分整数与浮点：交给样本（调用方传了 sample）
  if (lower === "number") return inferValueType(sample) ?? "NUMERIC";
  const jsType = jsTypeOf(lower);
  if (jsType) return jsType;

  // `number` / `number(p,s)` 是 Oracle 的 NUMERIC 别名
  if (/^(decimal|numeric|dec|fixed|money|newdecimal|number)\b/.test(lower)) return "NUMERIC";

  /* ---- 整型：超 64 位无符号必须走 NUMERIC 防溢出 */
  if (/^u?int(128|256)$/.test(lower)) return "NUMERIC";
  if (/^uint64$/.test(lower)) return "NUMERIC"; // UInt64 最大 1.8e19 > int64 上限
  if (/^u?int(8|16|32|64)$/.test(lower)) return "BIGINT";
  if (/^(bigint|int8)$/.test(lower)) return "BIGINT";
  // 统一 BIGINT：结果表里的整数没必要保留源库宽度，后续 JOIN 也不会因宽度不同隐式转换
  if (/^(integer|int4|int|mediumint|smallint|int2|tinyint)$/.test(lower)) return "BIGINT";
  if (/^(small|big|tiny)?serial/.test(lower)) return "BIGINT";

  /* ---- 字符串 / 其余 → TEXT */
  if (/^(varchar|char|character|text|string|fixedstring|uuid|enum|set|varbinary|blob|binary)\b/.test(lower)) return "TEXT";

  // 认不出来：用样本值兜底，再不行就 TEXT（宁可读得出来，也不要建表失败）
  return inferValueType(sample) ?? "TEXT";
}

/**
 * 从**样本值**推断类型（三级兜底的最后一级）。
 *
 * 只有在「驱动没给类型 + 元数据里也匹配不到列」时才会走到这里，所以要保守：
 * 数字字符串不当数字（`'007'` 应该是文本），布尔只认 JS 的 true/false 与 0/1 数值。
 */
export function inferValueType(v: unknown): PgType | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return "BOOLEAN";
  if (typeof v === "bigint") return "BIGINT";
  /**
   * 数字字符串：**不能当数字**。源库把 DECIMAL 读成字符串时（pg / mysql2 都是如此），
   * 把 `"1.25"` 推断成 NUMERIC 会让 `SELECT 1 AS a` 这类字面量整数列也变成 NUMERIC。
   * 这里统一按 TEXT 落地 —— 反正结果表只用来做二次计算，`CAST(x AS numeric)` 随时可加；
   * 反过来把整列按数值落地，遇到 `"007"` 这种前导零就会丢格式。
   */
  if (typeof v === "string") return "TEXT";
  /**
   * 数值样本一律按**可容纳小数**的类型落地，不按「样本恰好是整数」判 BIGINT。
   *
   * 实测踩过：`max_value` 第一行是 7500（整数）→ 判定 BIGINT，
   * 而第二行是 35045.87 → 整批写入报 `invalid input syntax for type bigint`，
   * 结果表没建成，用户看到的是「未持久化」。
   *
   * 一个样本不能代表整列。调用方 `resolveResultColumns` 会先扫描**整列**样本：
   * 只有全列都是整数才给 BIGINT，这里作为单值兜底必须是 DOUBLE PRECISION。
   */
  if (typeof v === "number") return Number.isInteger(v) ? "BIGINT" : "DOUBLE PRECISION";
  if (v instanceof Date) return "TIMESTAMPTZ";
  if (typeof v === "object") return "JSONB";
  return "TEXT";
}

/**
 * 把驱动给的**类型码**翻成类型名。
 *
 * - PG：驱动返回的是 oid（`23` → int4，`1700` → numeric），走到这里会被查表
 * - MySQL：返回的是 FieldPacket.type（`3` → LONG，`253` → VAR_STRING）
 * - ClickHouse / SQLite：空字符串，直接返回 null（交给上层用元数据 / 样本兜底）
 *
 * 两张表都只收录结果集里真会出现的常见类型；认不出的返回 null。
 */
export function typeNameFromCode(dialect: "postgres" | "mysql" | "sqlite" | "clickhouse", code: string): string | null {
  if (!code) return null;
  if (dialect === "postgres") return PG_OID[code] ?? null;
  if (dialect === "mysql") return MYSQL_TYPE[code] ?? null;
  return null;
}

/** PG 的 type oid → 类型名（覆盖常用子集） */
const PG_OID: Record<string, string> = {
  "16": "boolean",
  "20": "bigint",
  "21": "smallint",
  "23": "integer",
  "25": "text",
  "700": "real",
  "701": "double precision",
  "1042": "char",
  "1043": "varchar",
  "1082": "date",
  "1083": "time",
  "1114": "timestamp",
  "1184": "timestamptz",
  "1700": "numeric",
  "2950": "uuid",
  "114": "json",
  "3802": "jsonb",
  "1005": "int2[]",
  "1007": "int4[]",
  "1015": "varchar[]",
  "1016": "int8[]",
  "1009": "text[]",
  "1021": "float4[]",
  "1022": "float8[]",
  "1182": "date[]",
  "1115": "timestamp[]",
  "1185": "timestamptz[]",
  "1231": "numeric[]",
};

/** MySQL 的 FieldPacket.type 数值 → 类型名 */
const MYSQL_TYPE: Record<string, string> = {
  "0": "decimal",
  "1": "tinyint",
  "2": "smallint",
  "3": "int",
  "4": "float",
  "5": "double",
  "7": "timestamp",
  "8": "bigint",
  "9": "mediumint",
  "10": "date",
  "11": "time",
  "12": "datetime",
  "13": "year",
  "15": "varchar",
  "16": "bit",
  "245": "json",
  "246": "newdecimal",
  "249": "blob",
  "250": "mediumblob",
  "251": "longblob",
  "252": "blob",
  "253": "var_string",
  "254": "string",
};

/** 去掉 Nullable(...) / LowCardinality(...) / 修饰后缀，只留核心类型名 */
export function stripWrappers(t: string): string {
  let s = t.trim();
  // 反复剥：LowCardinality(Nullable(String)) 要剥两层
  for (let i = 0; i < 3; i++) {
    const m = /^(Nullable|LowCardinality|Array|Map|Tuple)\s*\((.*)\)$/i.exec(s);
    if (!m) break;
    const inner = m[2].trim();
    // Array / Map / Tuple 剥掉后**不应**再当成标量：交给 mapColumnType 的复合类型分支
    if (/^(Array|Map|Tuple)$/i.test(m[1])) return s;
    s = inner;
  }
  // MySQL 的 unsigned / zerofill 修饰
  s = s.replace(/\s+unsigned\b/i, "").replace(/\s+zerofill\b/i, "");
  return s;
}

/**
 * 落地类型 + 精度：把源类型里的 `(p, s)` 带到 PG 的 `NUMERIC(p,s)` 上。
 *
 * 为什么不直接对映射结果拼：`varchar(255)` 落成 `TEXT` 时不该带精度，
 * 只有 `numeric / decimal` 才需要保留精度，且 PG 的 NUMERIC 上限是 1000 位精度。
 */
export function pgTypeWithPrecision(rawType: string | undefined | null, sample?: unknown): string {
  const base = mapColumnType(rawType, sample);
  if (base !== "NUMERIC") return base;
  const t = stripWrappers(String(rawType ?? ""));
  const m = /(?:decimal|numeric|number|dec|fixed)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/i.exec(t);
  if (!m) return "NUMERIC";
  const precision = Math.min(Number(m[1]) || 0, 1000);
  const scale = Math.min(Number(m[2] ?? 0) || 0, precision);
  if (precision <= 0) return "NUMERIC";
  return `NUMERIC(${precision},${scale})`;
}
