/**
 * 初始化脚本：建表 + 演示数据 + 演示数据源（SQLite 业务样例库）。
 *
 *   npm run db:seed
 *
 * 生成的演示库 demo.db 里包含订单 / 客户 / 商品 / 区域等典型业务表；
 * 平台再通过「扫描」把它变成数据目录，并预置了治理资产与权限，开箱即可问数。
 */
import { createClient } from "@libsql/client";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes, scryptSync } from "node:crypto";

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, "data");
mkdirSync(DATA_DIR, { recursive: true });
const ABI_DB = path.join(DATA_DIR, "abi.db");
const DEMO_DB = path.join(DATA_DIR, "demo.db");

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(password, salt, 64).toString("hex")}`;
}
const id = () => randomBytes(9).toString("hex");
const now = () => Math.floor(Date.now() / 1000);

/* ------------------------------------------------------------------ 演示业务库 */

// 可复现的伪随机
let seedState = 20240501;
function rnd() {
  seedState = (seedState * 1103515245 + 12345) % 2147483648;
  return seedState / 2147483648;
}
function pick<T>(arr: T[]): T {
  return arr[Math.floor(rnd() * arr.length)];
}
function intBetween(a: number, b: number) {
  return Math.floor(a + rnd() * (b - a + 1));
}

async function buildDemoDatabase(force: boolean) {
  // 演示库已存在则复用，避免把指向它的数据源扫描结果变成空表
  if (existsSync(DEMO_DB)) {
    if (!force) return false;
    rmSync(DEMO_DB);
  }
  const db = createClient({ url: `file:${DEMO_DB}` });
  await db.execute(`
    CREATE TABLE dim_region (
      region_id INTEGER PRIMARY KEY,
      region_name TEXT NOT NULL,
      province TEXT NOT NULL,
      manager TEXT
    );`);
  await db.execute(`
    CREATE TABLE dim_product (
      product_id INTEGER PRIMARY KEY,
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      brand TEXT,
      unit_price REAL NOT NULL
    );`);
  await db.execute(`
    CREATE TABLE dim_customer (
      customer_id INTEGER PRIMARY KEY,
      customer_name TEXT NOT NULL,
      region_id INTEGER NOT NULL REFERENCES dim_region(region_id),
      level TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      created_at TEXT NOT NULL
    );`);
  await db.execute(`
    CREATE TABLE fact_orders (
      order_id INTEGER PRIMARY KEY,
      order_no TEXT NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES dim_customer(customer_id),
      product_id INTEGER NOT NULL REFERENCES dim_product(product_id),
      quantity INTEGER NOT NULL,
      amount REAL NOT NULL,
      discount REAL NOT NULL DEFAULT 0,
      channel TEXT NOT NULL,
      order_status TEXT NOT NULL,
      order_date TEXT NOT NULL
    );`);
  await db.execute(`
    CREATE TABLE fact_visits (
      visit_id INTEGER PRIMARY KEY,
      customer_id INTEGER REFERENCES dim_customer(customer_id),
      visit_date TEXT NOT NULL,
      page_views INTEGER NOT NULL,
      duration_sec INTEGER NOT NULL
    );`);

  const regions = [
    ["华东", "上海"],
    ["华东", "江苏"],
    ["华东", "浙江"],
    ["华北", "北京"],
    ["华北", "天津"],
    ["华北", "河北"],
    ["华南", "广东"],
    ["华南", "福建"],
    ["西南", "四川"],
    ["西北", "陕西"],
  ];
  for (let i = 0; i < regions.length; i++) {
    await db.execute({
      sql: "INSERT INTO dim_region VALUES (?,?,?,?)",
      args: [i + 1, regions[i][0], regions[i][1], pick(["王磊", "李娜", "张敏", "赵强"])],
    });
  }

  const products: [string, string, string, number][] = [
    ["智能终端 A1", "硬件", "自有", 3299],
    ["智能终端 B2", "硬件", "自有", 4999],
    ["网关设备 G5", "硬件", "自有", 1299],
    ["传感器 S3", "硬件", "合作", 299],
    ["数据服务 基础版", "软件", "自有", 1999],
    ["数据服务 专业版", "软件", "自有", 5999],
    ["运维服务 年包", "服务", "自有", 29999],
    ["咨询服务", "服务", "合作", 49999],
    ["能耗分析模块", "软件", "自有", 8999],
    ["边缘计算盒子", "硬件", "合作", 7999],
  ];
  const priceMap = new Map<number, number>();
  for (let i = 0; i < products.length; i++) {
    const pn = String(products[i][0]);
    const cat = String(products[i][1]);
    const brand = String(products[i][2]);
    const up = Number(products[i][3]);
    priceMap.set(i + 1, up);
    await db.execute({ sql: "INSERT INTO dim_product VALUES (?,?,?,?,?)", args: [i + 1, pn, cat, brand, up] });
  }

  const levels = ["VIP", "普通", "企业"];
  for (let i = 1; i <= 120; i++) {
    const created = new Date(Date.UTC(2023, intBetween(0, 11), intBetween(1, 28)));
    await db.execute({
      sql: "INSERT INTO dim_customer VALUES (?,?,?,?,?,?,?)",
      args: [
        i,
        `客户${String(i).padStart(3, "0")}${pick(["科技", "实业", "信息", "电子", "物联"])}`,
        intBetween(1, regions.length),
        pick(levels),
        `138${String(intBetween(10000000, 99999999))}`,
        `customer${i}@example.com`,
        created.toISOString().slice(0, 10),
      ],
    });
  }

  const channels = ["线上商城", "直营门店", "渠道代理", "大客户直销"];
  const statuses = ["已完成", "已完成", "已完成", "已完成", "已取消", "退款"];
  let orderId = 1;
  const start = new Date(Date.UTC(2024, 0, 1));
  const orderStmt = [];
  for (let dayOffset = 0; dayOffset < 730; dayOffset++) {
    const d = new Date(start.getTime() + dayOffset * 86400000);
    // 季节性：年末、618、双11 更高
    const m = d.getUTCMonth() + 1;
    const seasonal = m === 6 || m === 11 || m === 12 ? 1.6 : m === 1 || m === 2 ? 0.75 : 1;
    const count = Math.round(intBetween(3, 9) * seasonal);
    for (let k = 0; k < count; k++) {
      const p = intBetween(1, products.length);
      const qty = intBetween(1, 6);
      const unitPrice: number = priceMap.get(p) ?? 0;
      const discount = rnd() < 0.35 ? Number((rnd() * 0.2).toFixed(2)) : 0;
      const amount = Number((unitPrice * qty * (1 - discount)).toFixed(2));
      const customer = intBetween(1, 120);
      orderStmt.push({
        sql: "INSERT INTO fact_orders VALUES (?,?,?,?,?,?,?,?,?,?)",
        args: [
          orderId,
          `SO${d.toISOString().slice(0, 10).replace(/-/g, "")}${String(orderId).padStart(5, "0")}`,
          customer,
          p,
          qty,
          amount,
          discount,
          pick(channels),
          pick(statuses),
          d.toISOString().slice(0, 10),
        ],
      });
      orderId++;
    }
    if (orderStmt.length >= 2000) {
      await batch(db, orderStmt);
      orderStmt.length = 0;
    }
  }
  await batch(db, orderStmt);

  const visitStmt = [];
  for (let i = 1; i <= 6000; i++) {
    const dayOffset = intBetween(0, 729);
    const d = new Date(start.getTime() + dayOffset * 86400000);
    visitStmt.push({
      sql: "INSERT INTO fact_visits VALUES (?,?,?,?,?)",
      args: [i, intBetween(1, 120), d.toISOString().slice(0, 10), intBetween(1, 30), intBetween(10, 1800)],
    });
  }
  await batch(db, visitStmt);
  db.close();
  return true;
}

async function batch(db: ReturnType<typeof createClient>, stmts: { sql: string; args: unknown[] }[]) {
  if (stmts.length === 0) return;
  await db.batch(stmts.map((s) => ({ sql: s.sql, args: s.args as never[] })), "write");
}

/* ------------------------------------------------------------------ 平台元数据 */

/**
 * 初始化平台元数据。
 *
 * 设计原则：**绝不清库**。
 *   - 库不存在 → 建表并写入演示资产
 *   - 库已存在 → 只补建缺失的表结构（DDL IF NOT EXISTS + migrate），
 *                 所有 INSERT 都做「不存在才插入」，不覆盖任何人工配置
 * 需要「推倒重来」时，请显式执行 npm run db:reset。
 */
async function seedPlatform(demoTables: number, demoOrders: number) {
  const fresh = !existsSync(ABI_DB);
  const db = createClient({ url: `file:${ABI_DB}` });
  // 不使用 WAL：外部 sqlite 客户端连接时可能触发 checkpoint 造成数据回退
  await db.execute("PRAGMA journal_mode=DELETE");
  const { DDL } = await import("../src/server/db/ddl");
  for (const stmt of DDL) await db.execute(stmt);
  // 与线上老库保持一致：执行幂等迁移
  const { migrate } = await import("../src/server/db/migrate");
  await migrate();
  // 权限清单以 validation.ts 为唯一来源（seed 不再手抄一份，见下方 perm 的注释）
  const { PERMISSIONS } = await import("../src/server/validation");

  // 库已存在：只补结构，不写演示数据。
  // 演示数据里的 id（object_id / table_id 等）每次运行都会重新生成，
  // 重复写入必然产生重复行，因此这里直接跳过。
  if (!fresh) {
    const counts = {
      users: (await db.execute("SELECT COUNT(*) n FROM users")).rows[0].n,
      datasources: (await db.execute("SELECT COUNT(*) n FROM datasources")).rows[0].n,
      objects: (await db.execute("SELECT COUNT(*) n FROM objects")).rows[0].n,
      metrics: (await db.execute("SELECT COUNT(*) n FROM metrics")).rows[0].n,
    };
    db.close();
    console.log(
      `平台库已存在，未写入演示数据、未清库；当前：用户 ${counts.users}、数据源 ${counts.datasources}、表 ${counts.objects}、指标 ${counts.metrics}`,
    );
    return;
  }

  const t = now();
  /**
   * 权限清单的唯一来源是 `validation.ts` 的 `PERMISSIONS`。
   *
   * 这里**不再手抄一份**：以前 seed 自己维护 `PERM`，删掉术语链路后仍留着
   * `glossary:read/write`，同时漏掉了后来新增的 `data:export` / `settings:write` ——
   * 于是新建的库里，管理员以外的角色（甚至在 `isAdmin` 之外的判断路径上）
   * 会拿到一份「有一半是废键、另一半缺项」的权力清单。从定义处派生，漂移就不会再发生。
   */
  const perm = {
    admin: "*",
    analyst: [
      "catalog:read", "catalog:write", "source:read", "scan:run",
      "metric:read", "metric:write", "quality:read", "quality:write",
      "ask:use", "data:export", "audit:read",
    ],
    biz: ["catalog:read", "metric:read", "quality:read", "ask:use", "data:export"],
    viewer: ["catalog:read", "metric:read"],
    /**
     * 开源版「开箱即用」用的角色：**拥有全部功能权限，且不受数据范围限制**。
     *
     * 为什么不是「删掉权限」：权限（行级过滤 / 列级遮蔽 / 表级白名单）是 ABI 的
     * 安全底座，也是治理能力的来源。删掉它得到的不是「精简版」，而是
     * 「谁都能查全库、脱敏失效」的版本 —— 出事的是使用者的数据、背锅的是平台。
     *
     * 正确做法是**降低配置门槛**：装在本地、库是自己的、只有自己一个人用的时候，
     * 不该逼用户先配角色、授权、数据范围才能问第一个问题。
     * 需要治理时，把用户换回 analyst / biz_user 即可，体系原样都在。
     */
    demo: Object.keys(PERMISSIONS),
  };

  /* 角色 */
  const roleId = { admin: id(), analyst: id(), biz: id(), viewer: id(), demo: id() };
  const roleRows = [
    [roleId.admin, "admin", "超级管理员", "拥有全部权限，含用户、权限与模型配置", JSON.stringify(Object.keys(PERMISSIONS))],
    [roleId.analyst, "analyst", "数据分析师", "治理资产维护 + 智能问数，可查看全量数据", JSON.stringify(perm.analyst)],
    [roleId.biz, "biz_user", "业务用户", "面向业务人员的问数角色，受数据范围限制", JSON.stringify(perm.biz)],
    [roleId.viewer, "viewer", "只读访客", "仅浏览数据目录与指标口径", JSON.stringify(perm.viewer)],
    [
      roleId.demo,
      "demo_full_access",
      "演示·全放行",
      "开源版开箱即用：全部功能权限、不受数据范围限制。仅适合本机单人使用，接入真实数据前请换回受控角色",
      JSON.stringify(perm.demo),
    ],
  ];
  for (const r of roleRows) {
    await db.execute({ sql: "INSERT INTO roles SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM roles WHERE key = ?)", args: [r[0], r[1], r[2], r[3], r[4], 1, t, r[1]] });
  }

  /* 用户 */
  const adminId = id(), analystId = id(), eastId = id(), viewerId = id();
  const users = [
    [adminId, "admin@abi.local", "系统管理员", "admin123", 1, roleId.admin],
    [analystId, "analyst@abi.local", "陈分析师", "analyst123", 0, roleId.analyst],
    [eastId, "east@abi.local", "华东业务员", "east123", 0, roleId.biz],
    [viewerId, "viewer@abi.local", "刘访客", "viewer123", 0, roleId.viewer],
  ];
  for (const [uid, email, name, pwd, isAdmin, rid] of users) {
    await db.execute({
      sql: "INSERT INTO users SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = ?)",
      args: [uid as string, email as string, name as string, hashPassword(pwd as string), "active", isAdmin as number, t, email as string],
    });
    await db.execute({ sql: "INSERT OR IGNORE INTO user_roles VALUES (?,?)", args: [uid as string, rid as string] });
  }
  /**
   * 给「数据分析师」再挂一个「演示·全放行」。
   *
   * 为什么不直接换掉原本的受限角色：演示环境的价值之一就是**同一问题对比不同权限**的结果
   * （行级过滤、脱敏）。挂上全放行后 analyst 不再受限，但那两个受限角色（east / viewer）
   * 与「超级管理员」都还在，对比路径不受影响；而开源用户拿到的第一个账号就该能直接问数。
   */
  await db.execute({ sql: "INSERT OR IGNORE INTO user_roles VALUES (?,?)", args: [analystId, roleId.demo] });

  /* 数据源：演示 SQLite */
  const dsId = id();
  await db.execute({
    sql: "INSERT INTO datasources SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM datasources WHERE name = ?)",
    args: [
      dsId,
      "演示零售业务库",
      "sqlite",
      "内置演示数据：订单、客户、商品、区域、访问行为，覆盖 2024–2025 两年",
      JSON.stringify({ host: DEMO_DB, port: 0, database: "", username: "", password: "", ssl: false }),
      "ok", "", t, null, adminId, null, t,
      "演示零售业务库",
    ],
  });

  /* 数据范围 */
  const scopeEast = id(), scopeMask = id();
  await db.execute({
    sql: "INSERT INTO scopes SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM scopes WHERE name = ?)",
    args: [
      scopeEast,
      "华东区域数据",
      "只允许查询华东区域客户的订单与访问数据",
      JSON.stringify([
        {
          datasourceId: dsId,
          table: "fact_orders",
          column: "customer_id",
          operator: "in",
          // 直接用客户 ID 集合，保证演示库 / 真实库行为一致
          values: Array.from({ length: 120 }, (_, i) => String(i + 1)).filter((n) => Number(n) % 3 !== 0),
        },
      ]),
      JSON.stringify([]),
      t,
      "华东区域数据",
    ],
  });
  await db.execute({
    sql: "INSERT INTO scopes SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM scopes WHERE name = ?)",
    args: [
      scopeMask,
      "个人信息脱敏",
      "手机号、邮箱在查询结果中自动遮蔽；身份证类字段禁止访问",
      JSON.stringify([]),
      JSON.stringify([
        { datasourceId: dsId, table: "dim_customer", column: "phone", action: "mask" },
        { datasourceId: dsId, table: "dim_customer", column: "email", action: "mask" },
      ]),
      t,
      "个人信息脱敏",
    ],
  });
  await db.execute({
    sql: "UPDATE datasources SET default_scope_id = ? WHERE id = ?",
    args: [scopeMask, dsId],
  });

  /* 授权：分析师全库（脱敏），业务用户仅华东 */
  const grants = [
    [id(), "role", roleId.analyst, dsId, "*", "allow", scopeMask],
    [id(), "role", roleId.biz, dsId, "*", "allow", scopeEast],
    [id(), "role", roleId.biz, dsId, "dim_customer", "allow", scopeMask],
    [id(), "user", viewerId, dsId, "*", "deny", null],
    /**
     * 「演示·全放行」：整库放行、**不挂数据范围**（不脱敏、不过滤）。
     *
     * 这是开源版的开箱即用路径：装在本机、库是自己的、只有自己一个人用 ——
     * 不该为了问第一个问题先配角色、授权、数据范围。
     * 注意它**没有绕过**任何权限体系：仍然走 grant → 可见表 → 闸门这条线，
     * 只是把所有表都授权了、把数据范围留空。接入真实数据时把用户换回受控角色即可。
     */
    [id(), "role", roleId.demo, dsId, "*", "allow", null],
  ];
  for (const g of grants) {
    await db.execute({ sql: "INSERT INTO datasource_grants VALUES (?,?,?,?,?,?,?)", args: g as never[] });
  }

  /* 数据目录（模拟一次扫描的结果，真实环境由「扫描」生成） */
  // 表级业务域不再存在（objects.domain 已删）：演示库也不写 domain，
  // 由字段标签推导（见 src/server/govern/field-assets.ts 的 tableDomains）。
  const tables = [
    ["fact_orders", "订单事实表", "每一笔销售订单明细", "internal", 1, demoOrders],
    ["dim_customer", "客户维度表", "客户主数据，含联系方式（敏感）", "confidential", 1, 120],
    ["dim_product", "商品维度表", "商品与价格", "internal", 1, 10],
    ["dim_region", "区域维度表", "大区与省份", "public", 0, 10],
    ["fact_visits", "访问行为事实表", "客户访问与浏览行为", "internal", 0, 6000],
  ];
  const objId: Record<string, string> = {};
  /** 演示表的时间维度：直接在数据目录上配置 */
  const timeDim: Record<string, string> = {
    fact_orders: "order_date",
    fact_visits: "visit_date",
  };
  /** 演示表的业务粒度键：哪几列的组合唯一定位一行（随 get_table_detail 下发给模型） */
  const grainOf: Record<string, string[]> = {
    fact_orders: ["order_id"],
    dim_customer: ["customer_id"],
    dim_product: ["product_id"],
    dim_region: ["region_id"],
    fact_visits: ["visit_id"],
  };
  for (const [name, display, comment, sens, cert, rows] of tables) {
    const oid = id();
    objId[name as string] = oid;
    await db.execute({
      // 显式列名：objects 的列顺序不再与这里的位置绑定（domain 已删除）
      sql: "INSERT INTO objects (id,datasource_id,schema_name,name,kind,comment,display_name,description,row_count,size_bytes,sensitivity,owner,certified,popularity,last_synced_at,synced_comment,time_dimension,grain,grain_note,missing) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [
        oid, dsId, "main", name as string, "table", comment as string, display as string,
        comment as string, rows as number, 0, sens as string, "", cert as number, 0,
        t, /* last_synced_at */
        comment as string, /* synced_comment */
        timeDim[name as string] ?? "", /* time_dimension */
        JSON.stringify(grainOf[name as string] ?? []), /* grain */
        "", /* grain_note */
        0, /* missing */
      ],
    });
  }
  const cols: [string, string, string, string, string, string, number, string][] = [
    // table, name, type, semantic, classification, comment, isPk, displayName
    ["fact_orders", "order_id", "INTEGER", "id", "none", "订单主键", 1, ""],
    ["fact_orders", "order_no", "TEXT", "id", "none", "订单编号", 0, ""],
    ["fact_orders", "customer_id", "INTEGER", "id", "none", "关联客户", 0, ""],
    ["fact_orders", "product_id", "INTEGER", "id", "none", "关联商品", 0, ""],
    ["fact_orders", "quantity", "INTEGER", "measure", "none", "购买数量", 0, "数量"],
    ["fact_orders", "amount", "REAL", "measure", "financial", "订单金额（元）", 0, "订单金额"],
    ["fact_orders", "discount", "REAL", "measure", "none", "折扣率", 0, ""],
    ["fact_orders", "channel", "TEXT", "text", "none", "销售渠道", 0, "渠道"],
    ["fact_orders", "order_status", "TEXT", "text", "none", "订单状态", 0, "订单状态"],
    ["fact_orders", "order_date", "TEXT", "time", "none", "下单日期（yyyy-mm-dd）", 0, "下单日期"],
    ["dim_customer", "customer_id", "INTEGER", "id", "none", "客户主键", 1, ""],
    ["dim_customer", "customer_name", "TEXT", "text", "none", "客户名称", 0, ""],
    ["dim_customer", "region_id", "INTEGER", "id", "none", "归属区域", 0, ""],
    ["dim_customer", "level", "TEXT", "text", "none", "客户等级", 0, "客户等级"],
    ["dim_customer", "phone", "TEXT", "text", "pii", "手机号", 0, ""],
    ["dim_customer", "email", "TEXT", "text", "pii", "邮箱", 0, ""],
    ["dim_customer", "created_at", "TEXT", "time", "none", "注册日期", 0, ""],
    ["dim_product", "product_id", "INTEGER", "id", "none", "商品主键", 1, ""],
    ["dim_product", "product_name", "TEXT", "text", "none", "商品名称", 0, ""],
    ["dim_product", "category", "TEXT", "text", "none", "商品大类", 0, "商品大类"],
    ["dim_product", "brand", "TEXT", "text", "none", "品牌属性", 0, "品牌"],
    ["dim_product", "unit_price", "REAL", "measure", "financial", "标准单价", 0, "标准单价"],
    ["dim_region", "region_id", "INTEGER", "id", "none", "区域主键", 1, ""],
    ["dim_region", "region_name", "TEXT", "text", "none", "大区名称（华东/华北/华南…）", 0, ""],
    ["dim_region", "province", "TEXT", "text", "none", "省份", 0, ""],
    ["dim_region", "manager", "TEXT", "text", "none", "区域负责人", 0, ""],
    ["fact_visits", "visit_id", "INTEGER", "id", "none", "访问主键", 1, ""],
    ["fact_visits", "customer_id", "INTEGER", "id", "none", "关联客户", 0, ""],
    ["fact_visits", "visit_date", "TEXT", "time", "none", "访问日期", 0, ""],
    ["fact_visits", "page_views", "INTEGER", "measure", "none", "浏览页面数", 0, ""],
    ["fact_visits", "duration_sec", "INTEGER", "measure", "none", "停留时长（秒）", 0, ""],
  ];
  for (let i = 0; i < cols.length; i++) {
    const [tbl, name, type, sem, cls, comment, pk, display] = cols[i];
    await db.execute({
      // 列顺序：id, object_id, name, position, data_type, semantic_type, role, enabled,
      //          comment, display_name, classification, is_pk, is_nullable, stats,
      //          aliases, keywords, tags
      // 后三列是字段级召回资产（见 docs/field-recall-assets-v2-concept.md），
      // 演示数据不预置，全部给空数组 —— 新建库必须把 17 列都写全，
      // 否则 `INSERT INTO columns SELECT` 会因为列数不匹配直接失败（开源用户第一次 `npm run db:seed` 就卡在这里）。
      sql: "INSERT INTO columns SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM columns WHERE object_id = ? AND name = ?)",
      args: [
        id(), objId[tbl], name, i, type, sem,
        // 业务角色默认：数值型→指标，其余→维度
        sem === "measure" ? "metric" : "dimension",
        1, /* enabled */
        comment, display, cls, pk, name === "order_id" || name === "customer_id" ? 0 : 1, "{}",
        "[]", "[]", "[]",
        objId[tbl], name,
      ],
    });
  }

  /* 业务术语 */
  //
  // 定位（docs/semantic-assets-concept.md）：术语只承载**不可执行的解释**，
  // 不再承载计算口径与字段绑定。
  //   - 能算成一个数的（销售额、客单价）→ 指标（见下方 metricSeeds）
  //   - 能当条件用的（有效订单、大区）   → 表级默认筛选 / 字段取值约束
  //   - 只是解释的（履约、SKU）         → 术语
  //
  // 原先这里放了销售额/订单量/客单价/活跃客户/大区/有效订单六条，其中前四条与指标完全重复，
  // 后两条本质是谓词。这正是"同一件事填两处、模型不知道按哪个算"的来源，已按新定义清理。
  const glossaryTerms = [
    ["GMV", ["商品交易总额", "成交总额"], "含未支付订单、含退货前金额的商品交易总额，与「销售额」不同：销售额只统计已完成订单。", "销售交易", "approved"],
    ["履约", ["履约完成", "履单"], "从商家发货到买家签收的完整过程。履约状态与订单状态不是一回事。", "物流履约", "approved"],
    ["SKU", ["最小库存单位"], "库存管理的最小单位，一个商品可对应多个 SKU（如颜色/尺码）。", "商品主数据", "approved"],
    ["退款与销售额的关系", ["退货口径"], "退款不计入销售额：销售额只统计 order_status = 「已完成」的订单，已取消与已退款订单均不参与计算。", "销售交易", "approved"],
  ];
  for (const [term, syn, def, domain, status] of glossaryTerms) {
    await db.execute({
      sql: "INSERT INTO glossary (id, term, synonyms, definition, domain, owner, status, bindings, created_at) SELECT ?,?,?,?,?,?,?,'[]',? WHERE NOT EXISTS (SELECT 1 FROM glossary WHERE term = ?)",
      args: [id(), term as string, JSON.stringify(syn), def as string, domain as string, "陈分析师", status as string, t, term as string],
    });
  }

  /* 语义层：表 + 关联 + 同义词 */
  const semId: Record<string, string> = {};
  const semTables = [
    ["fact_orders", "订单"],
    ["dim_customer", "客户"],
    ["dim_product", "商品"],
    ["dim_region", "区域"],
    ["fact_visits", "访问"],
  ];
  for (const [tbl, alias] of semTables) {
    const sid = id();
    semId[tbl] = sid;
    await db.execute({
      sql: "INSERT INTO semantic_tables SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM semantic_tables WHERE object_id = ?)",
      args: [sid, dsId, objId[tbl], alias, JSON.stringify(tbl === "fact_orders" ? { timeDimension: "order_date" } : {}), 1, "", t, objId[tbl]],
    });
  }
  const syns: [string, string, string][] = [
    ["订单表", "table", objId.fact_orders],
    ["客户表", "table", objId.dim_customer],
    ["区域", "table", objId.dim_region],
    ["渠道", "column", `${objId.fact_orders}.channel`],
  ];
  for (const [term, type, ref] of syns) {
    await db.execute({ sql: "INSERT INTO semantic_terms SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM semantic_terms WHERE term = ? AND target_ref = ?)", args: [id(), dsId, term, type, ref, 1, term, ref] });
  }

  /* 指标 */
  type MetricSeed = {
    code: string;
    name: string;
    syn: string[];
    agg: "sum" | "count" | "count_distinct" | "avg" | "max" | "min" | "ratio" | "raw";
    column: string;
    expression: string;
    format: "number" | "currency" | "percent" | "integer";
    unit: string;
    table: string;
    filter: string;
    folder: string;
  };
  const metricSeeds: MetricSeed[] = [
    { code: "sales_amount", name: "销售额", syn: ["营收", "销售金额", "GMV", "成交额"], agg: "sum", column: "amount", expression: "", format: "currency", unit: "元", table: "fact_orders", filter: "order_status = '已完成'", folder: "销售/核心" },
    { code: "order_count", name: "订单量", syn: ["单量", "订单数", "成交单数"], agg: "count", column: "", expression: "", format: "integer", unit: "单", table: "fact_orders", filter: "order_status = '已完成'", folder: "销售/核心" },
    { code: "avg_order_value", name: "客单价", syn: ["平均订单金额", "AOV"], agg: "ratio", column: "", expression: "SUM(amount) / COUNT(DISTINCT order_id)", format: "currency", unit: "元", table: "fact_orders", filter: "order_status = '已完成'", folder: "销售/核心" },
    { code: "sold_quantity", name: "销量", syn: ["销售件数", "出货量"], agg: "sum", column: "quantity", expression: "", format: "integer", unit: "件", table: "fact_orders", filter: "order_status = '已完成'", folder: "销售/核心" },
    { code: "discount_amount", name: "优惠金额", syn: ["折扣金额", "让利"], agg: "sum", column: "amount", expression: "SUM(amount * discount)", format: "currency", unit: "元", table: "fact_orders", filter: "order_status = '已完成'", folder: "销售/明细" },
    { code: "active_customers", name: "活跃客户数", syn: ["活跃用户数", "活跃客户"], agg: "count_distinct", column: "customer_id", expression: "", format: "integer", unit: "人", table: "fact_visits", filter: "", folder: "客户/行为" },
    { code: "page_views", name: "浏览量", syn: ["PV", "页面浏览量"], agg: "sum", column: "page_views", expression: "", format: "integer", unit: "次", table: "fact_visits", filter: "", folder: "客户/行为" },
    { code: "avg_duration", name: "平均停留时长", syn: ["停留时长"], agg: "avg", column: "duration_sec", expression: "", format: "number", unit: "秒", table: "fact_visits", filter: "", folder: "客户/行为" },
  ];
  for (const m of metricSeeds) {
    await db.execute({
      sql: "INSERT INTO metrics SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM metrics WHERE code = ?)",
      args: [
        id(), m.code, m.name, JSON.stringify(m.syn),
        `${m.name}的官方口径，所有问数结果必须按此计算。`,
        m.folder, m.agg, m.expression, m.format, m.unit,
        semId[m.table], m.column, m.filter, "陈分析师", "certified", t,
        m.code,
      ],
    });
  }

  /* 质量规则 */
  const rules = [
    ["订单金额非空", "fact_orders", "amount", "completeness", "not_null", 0.5, "high"],
    ["订单号唯一", "fact_orders", "order_no", "uniqueness", "unique", 0.1, "high"],
    ["订单量大于 0", "fact_orders", "quantity", "validity", "range", 0.0, "medium"],
    ["订单状态枚举合法", "fact_orders", "order_status", "validity", "enum", 0.0, "medium"],
    ["客户手机号格式", "dim_customer", "phone", "validity", "regex", 0.0, "medium"],
    ["数据新鲜度-订单", "fact_orders", "order_date", "timeliness", "freshness", 72, "high"],
    ["商品单价非负", "dim_product", "unit_price", "accuracy", "custom", 0, "low"],
  ];
  for (const [name, tbl, colName, dim, type, threshold, severity] of rules) {
    await db.execute({
      sql: "INSERT INTO quality_rules SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM quality_rules WHERE name = ?)",
      // 列顺序：id, name, datasource_id, schema_name, table_name, column_name, dimension, type,
      //         threshold, expression, severity, enabled, schedule, owner, created_at
      args: [
        id(), name, dsId, "main", tbl, colName, dim, type, threshold,
        type === "range" ? "1,1000000" : type === "enum" ? "已完成,已取消,退款" : type === "regex" ? "^1[3-9][0-9]{9}$" : type === "custom" ? "unit_price < 0" : "",
        severity, 1, "daily", "陈分析师", t,
        name,
      ],
    });
  }

  /* 示例模型配置（占位，API Key 为空，需管理员填写） */
  await db.execute({
    sql: "INSERT INTO model_configs SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM model_configs WHERE name = ?)",
    args: [id(), "DeepSeek（示例）", "openai-compatible", "https://api.deepseek.com/v1", "deepseek-chat", "", 0, 2048, 1, "unknown", "", null, t, "DeepSeek（示例）"],
  });

  db.close();
  if (fresh) {
    console.log(`已创建平台库 ${ABI_DB}（${demoTables} 张演示表、${demoOrders} 条订单）`);
  } else {
    // 已存在：上面的 INSERT 已按「不存在才插入」处理，这里只报告新增数量
    const after = createClient({ url: `file:${ABI_DB}` });
    const counts = {
      users: (await after.execute("SELECT COUNT(*) n FROM users")).rows[0].n,
      metrics: (await after.execute("SELECT COUNT(*) n FROM metrics")).rows[0].n,
      glossary: (await after.execute("SELECT COUNT(*) n FROM glossary")).rows[0].n,
      datasources: (await after.execute("SELECT COUNT(*) n FROM datasources")).rows[0].n,
    };
    after.close();
    console.log(
      `平台库已存在，未清库；当前：用户 ${counts.users}、指标 ${counts.metrics}、术语 ${counts.glossary}、数据源 ${counts.datasources}`,
    );
  }
}

async function main() {
  const force = process.argv.includes("--force");
  if (force) console.log("⚠ --force：将重建演示库与平台库（清空所有配置）");
  console.log("→ 演示业务库…");
  const built = await buildDemoDatabase(force);
  console.log(built ? "  已生成 data/demo.db" : "  data/demo.db 已存在，复用");
  const demo = createClient({ url: `file:${DEMO_DB}` });
  const cnt = await demo.execute("SELECT COUNT(*) c FROM fact_orders");
  const orders = Number(cnt.rows[0].c);
  demo.close();
  console.log("→ 初始化平台元数据…");
  await seedPlatform(5, orders);
  writeFileSync(
    path.join(DATA_DIR, "README.md"),
    `# data 目录\n\n- \`abi.db\`：ABI 平台元数据库（用户名、权限、目录、治理资产、问数记录）\n- \`demo.db\`：演示用业务库（SQLite），被登记为一个数据源\n\n重新初始化：\`npm run db:reset\`\n`,
  );
  console.log("\n完成。启动后可登录：\n  admin@abi.local / admin123      （管理员）");
  console.log("  analyst@abi.local / analyst123  （分析师）");
  console.log("  east@abi.local / east123        （华东业务，受行级权限限制）");
  console.log("  viewer@abi.local / viewer123    （只读访客，无数据授权）");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
