/**
 * 用 ABI 自己的 PostgreSQL 驱动做一次真实扫描（不写平台库，只验证连接/元数据/外键）
 *
 *   npx tsx db/ecom/verify-scan.ts
 *
 * 期望：
 *   - 17 张对象（16 表 + 1 视图 + 1 物化视图 = 18）
 *   - 所有表/字段注释都能取到
 *   - 外键能被解析成「多 → 一」关联
 *   - 只读事务下写入语句被拒绝
 */
import { openDriver } from "../../src/server/connectors";

const cfg = {
  host: process.env.PGHOST ?? "127.0.0.1",
  port: Number(process.env.PGPORT ?? 5432),
  database: process.env.PGDATABASE ?? "abi_ecom_test",
  username: process.env.PGUSER ?? "abi_ecom",
  password: process.env.PGPASSWORD ?? "abi_ecom_pwd",
  ssl: false,
};

const driver = await openDriver("postgresql", cfg);
try {
  const t = await driver.test();
  console.log(`连接: ${t.ok ? "✓" : "✗"} ${t.message} (${t.latencyMs}ms)`);
  console.log(`版本: ${t.version}`);
  if (!t.ok) process.exit(1);

  const tables = await driver.introspect();
  const kinds = tables.reduce<Record<string, number>>((acc, x) => ({ ...acc, [x.kind]: (acc[x.kind] ?? 0) + 1 }), {});
  console.log(`\n扫描到 ${tables.length} 个对象：`, kinds);

  const missingComment = tables.filter((x) => !x.comment);
  if (missingComment.length) console.log("✗ 缺表注释：", missingComment.map((x) => x.name));

  const totalCols = tables.reduce((n, x) => n + x.columns.length, 0);
  const noColComment = tables.flatMap((x) => x.columns.filter((c) => !c.comment).map((c) => `${x.name}.${c.name}`));
  console.log(`字段总数 ${totalCols}，无注释 ${noColComment.length} 个${noColComment.length ? "：" + noColComment.join(",") : ""}`);

  // 抽查：最像"电商"的那张表
  const orders = tables.find((x) => x.name === "fact_orders")!;
  console.log(`\nfact_orders: 注释="${orders.comment}" 行数≈${orders.rowCount} 主键=${orders.columns.filter((c) => c.isPk).map((c) => c.name)}`);
  console.log(`  前 4 列:`, orders.columns.slice(0, 4).map((c) => `${c.name}:${c.dataType}${c.isPk ? "(PK)" : ""} "${c.comment}"`).join(" | "));

  const fks = tables.filter((x) => x.foreignKeys?.length).map((x) => `${x.name}→${x.foreignKeys!.length}个`);
  console.log(`\n带外键的表 ${fks.length} 张：${fks.join(", ")}`);
  console.log(`  例：${orders.foreignKeys!.map((f) => `${f.columns.join(",")}→${f.refSchema}.${f.refTable}(${f.refColumns.join(",")})`).join("; ")}`);

  // 物化视图的行数（ABI 用 reltuples，刷新后应 > 0）
  const mv = tables.find((x) => x.name === "mv_daily_sales")!;
  console.log(`mv_daily_sales: kind=${mv.kind} 行数≈${mv.rowCount}`);

  // 只读事务：写语句必须失败
  let blocked = false;
  try {
    await driver.execute("INSERT INTO dim_region VALUES (999,'x','y','z')");
  } catch (e) {
    blocked = /read-only|READ ONLY/i.test((e as Error).message);
  }
  console.log(`只读事务拒绝写入: ${blocked ? "✓" : "✗"}`);

  // 典型电商问数 SQL：口径 = 已完成订单、排除软删除
  const r = await driver.execute(`
    SELECT r.region_name AS 大区,
           count(DISTINCT o.order_id) AS 订单数,
           round(sum(o.pay_amount), 2) AS 实付金额
      FROM fact_orders o
      JOIN dim_customer c ON c.customer_id = o.customer_id
      JOIN dim_region r ON r.region_id = c.region_id
     WHERE o.order_status = '已完成' AND o.is_deleted = false
     GROUP BY r.region_name
     ORDER BY 实付金额 DESC`);
  console.log(`\n示例聚合（${r.durationMs}ms）:`);
  for (const row of r.rows) console.log("  ", row);
} finally {
  driver.close();
}
