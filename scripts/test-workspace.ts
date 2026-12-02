/**
 * 结果工作区 · 纯函数单测（不连库）
 *
 *   npx tsx scripts/test-workspace.ts
 *
 * 这里只测「不需要数据库」的那一半（types.ts）：
 *   - 列名规范化：匿名列、重复列、大小写冲突、超长（按字节）列名
 *   - 类型映射：三套方言命名 → PG 精确类型，重点是**精度不丢、不溢出**
 *   - 类型码翻译：PG oid / MySQL FieldPacket.type
 *
 * 需要真实 PG 的集成用例在 test-workspace-pg.ts 里，没配 ABI_WORKSPACE_URL 时 SKIP。
 */
import assert from "node:assert/strict";
import {
  MAX_IDENT,
  inferValueType,
  mapColumnType,
  normalizeColumns,
  pgTypeWithPrecision,
  quoteIdent,
  stripWrappers,
  typeNameFromCode,
} from "../src/server/workspace/types";
import { databaseOf, maskUrl, validatePgUrl } from "../src/server/workspace/config";
import { resolveResultColumns } from "../src/server/workspace/store";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

console.log("\n[normalizeColumns · 列名规范化]");

test("普通列名原样保留", () => {
  const r = normalizeColumns([{ name: "region" }, { name: "gmv" }]);
  assert.deepEqual(
    r.map((c) => c.name),
    ["region", "gmv"],
  );
});

test("匿名列：?column? → _col_{index}", () => {
  const r = normalizeColumns([{ name: "?column?" }, { name: "" }, { name: "count" }]);
  assert.deepEqual(
    r.map((c) => c.name),
    ["_col_1", "_col_2", "count"],
  );
});

test("匿名列的 sourceName 保留原文（用于审计对照）", () => {
  const r = normalizeColumns([{ name: "?column?" }]);
  assert.equal(r[0].sourceName, "?column?");
});

test("重复列名：第二次起追加 _2、_3（SELECT a.id, b.id 的典型形态）", () => {
  const r = normalizeColumns([{ name: "id" }, { name: "id" }, { name: "id" }]);
  assert.deepEqual(
    r.map((c) => c.name),
    ["id", "id_2", "id_3"],
  );
});

test("大小写不同的列名也按重名处理（避免模型按名取值歧义）", () => {
  const r = normalizeColumns([{ name: "ID" }, { name: "id" }]);
  assert.deepEqual(
    r.map((c) => c.name),
    ["ID", "id_2"],
  );
});

test("生成的后缀本身可能再撞：去重要收敛", () => {
  // 原始列里已经有 id_2，再生成 id_2 时必须继续往后找
  const r = normalizeColumns([{ name: "id" }, { name: "id" }, { name: "id_2" }]);
  const names = r.map((c) => c.name);
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, names.length, `名字必须唯一：${names.join(",")}`);
});

test(`超长列名截断到 ${MAX_IDENT} 字节（中文按 3 字节算）`, () => {
  const long = "订单".repeat(40); // 240 字节
  const r = normalizeColumns([{ name: long }]);
  assert.ok(Buffer.byteLength(r[0].name, "utf8") <= MAX_IDENT, `实际 ${Buffer.byteLength(r[0].name, "utf8")} 字节`);
});

test("截断后再重名，后缀也截断、且总长仍合规", () => {
  const base = "x".repeat(70);
  const r = normalizeColumns([{ name: base }, { name: base }]);
  for (const c of r) assert.ok(Buffer.byteLength(c.name, "utf8") <= MAX_IDENT);
  assert.notEqual(r[0].name, r[1].name);
});

test("空列名数组不报错", () => {
  assert.deepEqual(normalizeColumns([]), []);
});

console.log("\n[mapColumnType · 源类型 → PG 类型]");

const cases: [string, string][] = [
  // ClickHouse
  ["Nullable(String)", "TEXT"],
  ["LowCardinality(Nullable(String))", "TEXT"],
  ["UInt8", "BIGINT"],
  ["Int16", "BIGINT"],
  ["Int32", "BIGINT"],
  ["Int64", "BIGINT"],
  ["UInt64", "NUMERIC"], // 1.8e19 > int64，必须 NUMERIC
  ["UInt32", "BIGINT"],
  ["Int128", "NUMERIC"],
  ["Float32", "DOUBLE PRECISION"],
  ["Float64", "DOUBLE PRECISION"],
  ["Decimal(38, 10)", "NUMERIC"],
  ["Bool", "BOOLEAN"],
  ["Date", "DATE"],
  ["Date32", "DATE"],
  ["DateTime", "TIMESTAMPTZ"],
  ["DateTime64(3, 'UTC')", "TIMESTAMPTZ"],
  ["Array(String)", "JSONB"],
  ["Map(String, Int64)", "JSONB"],
  ["Tuple(String, Int32)", "JSONB"],
  // MySQL
  ["varchar(255)", "TEXT"],
  ["bigint unsigned", "BIGINT"],
  ["tinyint(1)", "BOOLEAN"],
  ["tinyint", "BIGINT"],
  ["int", "BIGINT"],
  ["datetime(3)", "TIMESTAMPTZ"],
  ["timestamp", "TIMESTAMPTZ"],
  ["decimal(10,2)", "NUMERIC"],
  ["json", "JSONB"],
  // PostgreSQL
  ["timestamp with time zone", "TIMESTAMPTZ"],
  ["timestamp without time zone", "TIMESTAMPTZ"],
  ["numeric(38,10)", "NUMERIC"],
  ["jsonb", "JSONB"],
  ["text[]", "JSONB"],
  ["uuid", "TEXT"],
  ["character varying", "TEXT"],
];

for (const [src, want] of cases) {
  test(`${src} → ${want}`, () => {
    assert.equal(mapColumnType(src), want);
  });
}

test("未知类型 + 无样本 → TEXT（宁可读得出来，也不让建表失败）", () => {
  assert.equal(mapColumnType("weird_type"), "TEXT");
  assert.equal(mapColumnType(undefined), "TEXT");
  assert.equal(mapColumnType(""), "TEXT");
});

test("未知类型 + 有样本 → 按样本推断", () => {
  assert.equal(mapColumnType("weird_type", 42), "BIGINT");
  assert.equal(mapColumnType("weird_type", 1.5), "DOUBLE PRECISION");
  assert.equal(mapColumnType("weird_type", true), "BOOLEAN");
  assert.equal(mapColumnType("weird_type", { a: 1 }), "JSONB");
});

console.log("\n[JS typeof 字面量（ClickHouse 驱动的列元信息）]");

test("typeof number + 整型样本 → BIGINT（不是 NUMERIC）", () => {
  assert.equal(mapColumnType("number", 1), "BIGINT");
  assert.equal(pgTypeWithPrecision("number", 1), "BIGINT");
});

test("typeof number + 浮点样本 → DOUBLE PRECISION", () => {
  assert.equal(pgTypeWithPrecision("number", 1.5), "DOUBLE PRECISION");
});

test("typeof string → TEXT、typeof boolean → BOOLEAN", () => {
  assert.equal(mapColumnType("string"), "TEXT");
  assert.equal(mapColumnType("boolean"), "BOOLEAN");
});

test("Oracle 的 number(p,s) 仍是 NUMERIC（不能被 typeof 分支吃掉）", () => {
  assert.equal(mapColumnType("number(10,2)"), "NUMERIC");
});

console.log("\n[resolveResultColumns · 整列样本判型]");

test("首行整数、后面有小数 → 不能判成 BIGINT（实测踩过的崩溃）", () => {
  // max_value 首行 7500 → 若只看第一行会判 BIGINT，写入时报
  // invalid input syntax for type bigint: "35045.87"，整批失败
  const cols = [{ name: "max_value", type: "number" }];
  const rows = [{ max_value: 7500 }, { max_value: 35045.87 }, { max_value: 1891.11 }];
  const out = resolveResultColumns(cols, rows, new Map());
  assert.equal(out[0]!.dataType, "DOUBLE PRECISION");
});

test("全列都是整数 → BIGINT", () => {
  const out = resolveResultColumns([{ name: "n", type: "number" }], [{ n: 1 }, { n: 2 }], new Map());
  assert.equal(out[0]!.dataType, "BIGINT");
});

test("前几行是 null、后面才有值 → 跳过 null 取真实样本", () => {
  const out = resolveResultColumns([{ name: "v", type: "number" }], [{ v: null }, { v: 1.5 }], new Map());
  assert.equal(out[0]!.dataType, "DOUBLE PRECISION");
});

test("元数据声明 decimal 时以元数据为准（比样本更可信）", () => {
  const out = resolveResultColumns([{ name: "amt", type: "number" }], [{ amt: 1 }], new Map([["amt", "Decimal(38,10)"]]));
  assert.equal(out[0]!.dataType, "NUMERIC(38,10)");
});

console.log("\n[pgTypeWithPrecision · 精度保留]");

test("Decimal(38,10) → NUMERIC(38,10)（定点精度不丢）", () => {
  assert.equal(pgTypeWithPrecision("Decimal(38, 10)"), "NUMERIC(38,10)");
});

test("decimal(10,2) → NUMERIC(10,2)", () => {
  assert.equal(pgTypeWithPrecision("decimal(10,2)"), "NUMERIC(10,2)");
});

test("numeric 无参数 → NUMERIC（任意精度）", () => {
  assert.equal(pgTypeWithPrecision("numeric"), "NUMERIC");
});

test("varchar(255) 落 TEXT 时不带精度", () => {
  assert.equal(pgTypeWithPrecision("varchar(255)"), "TEXT");
});

test("精度超过 PG 上限（1000）时收敛，不生成非法类型", () => {
  const t = pgTypeWithPrecision("decimal(2000, 5)");
  assert.equal(t, "NUMERIC(1000,5)");
});

test("scale 不能大于 precision", () => {
  const t = pgTypeWithPrecision("decimal(5, 9)");
  assert.equal(t, "NUMERIC(5,5)");
});

console.log("\n[typeNameFromCode · 驱动类型码]");

test("PG oid：23→integer, 1700→numeric, 1184→timestamptz", () => {
  assert.equal(typeNameFromCode("postgres", "23"), "integer");
  assert.equal(typeNameFromCode("postgres", "1700"), "numeric");
  assert.equal(typeNameFromCode("postgres", "1184"), "timestamptz");
  assert.equal(typeNameFromCode("postgres", "20"), "bigint");
});

test("PG oid 认不出 → null（交给上层兜底）", () => {
  assert.equal(typeNameFromCode("postgres", "99999"), null);
});

test("MySQL：3→int, 246→newdecimal, 253→var_string", () => {
  assert.equal(typeNameFromCode("mysql", "3"), "int");
  assert.equal(typeNameFromCode("mysql", "246"), "newdecimal");
  assert.equal(typeNameFromCode("mysql", "253"), "var_string");
});

test("ClickHouse / SQLite 没有类型码 → null", () => {
  assert.equal(typeNameFromCode("clickhouse", "0"), null);
  assert.equal(typeNameFromCode("sqlite", ""), null);
});

test("空类型码 → null", () => {
  assert.equal(typeNameFromCode("postgres", ""), null);
});

console.log("\n[其它]");

test("stripWrappers：剥掉 Nullable / LowCardinality", () => {
  assert.equal(stripWrappers("LowCardinality(Nullable(String))"), "String");
  assert.equal(stripWrappers("Nullable(UInt64)"), "UInt64");
});

test("stripWrappers：Array(...) 整体保留（方交给复合类型分支）", () => {
  assert.equal(stripWrappers("Array(String)"), "Array(String)");
});

test("stripWrappers：去掉 MySQL 的 unsigned 修饰", () => {
  assert.equal(stripWrappers("bigint unsigned"), "bigint");
});

test("inferValueType：null/undefined → null（无法判断）", () => {
  assert.equal(inferValueType(null), null);
  assert.equal(inferValueType(undefined), null);
});

test("inferValueType：数字字符串仍是 TEXT（'007' 不该变数字）", () => {
  assert.equal(inferValueType("007"), "TEXT");
});

test("quoteIdent：内嵌双引号被转义", () => {
  assert.equal(quoteIdent('a"b'), '"a""b"');
});


console.log("\n[workspace config · 校验与脱敏]");

test("合法 postgres 连接串通过", () => {
  assert.equal(validatePgUrl("postgres://u:p@127.0.0.1:5432/mcp_workspace").ok, true);
  assert.equal(validatePgUrl("postgresql://u:p@host/db").ok, true);
});

test("非 postgres 协议被拒（防止误把 mysql 串填进来）", () => {
  const r = validatePgUrl("mysql://u:p@host:3306/db");
  assert.equal(r.ok, false);
});

test("缺库名被拒（否则连上去是默认库，建表错地方）", () => {
  assert.equal(validatePgUrl("postgres://u:p@host:5432").ok, false);
});

test("空串被拒", () => {
  assert.equal(validatePgUrl("").ok, false);
});

test("maskUrl 永远不暴露密码", () => {
  const masked = maskUrl("postgres://alice:s3cret-pw@db.internal:5432/prod");
  assert.ok(!masked.includes("s3cret-pw"), masked);
  assert.ok(masked.includes("******"), masked);
  assert.ok(masked.includes("alice"), "用户名可保留（便于辨认是哪个账号）");
});

test("maskUrl 对无密码的串也不出错", () => {
  assert.ok(maskUrl("postgres://u@host/db").includes("host"));
});

test("maskUrl 对无法解析的串返回占位而不是抛错", () => {
  assert.equal(maskUrl("not a url"), "（无法解析）");
});

test("databaseOf 从 URL 取库名", () => {
  assert.equal(databaseOf("postgres://u:p@h:5432/mcp_workspace?sslmode=require"), "mcp_workspace");
  assert.equal(databaseOf(""), "");
});

console.log(`\n${failed === 0 ? "全部通过" : "有失败"}：${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
