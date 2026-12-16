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
    };
    db.close();
    console.log(
      `平台库已存在，未写入演示数据、未清库；当前：用户 ${counts.users}、数据源 ${counts.datasources}、表 ${counts.objects}`,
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
      "metric:read", "metric:write",
      "ask:use", "data:export", "audit:read",
    ],
    biz: ["catalog:read", "metric:read", "ask:use", "data:export"],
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
    sql: "INSERT INTO datasources (id, name, type, description, config, status, status_message, last_tested_at, last_scan_at, default_scope_id, created_by, created_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM datasources WHERE name = ?)",
    args: [
      dsId,
      "演示零售业务库",
      "sqlite",
      "内置演示数据：订单、客户、商品、区域、访问行为，覆盖 2024–2025 两年",
      JSON.stringify({ host: DEMO_DB, port: 0, database: "", username: "", password: "", ssl: false }),
      "ok", "", t, null, null, adminId, t,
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
      sql: "INSERT INTO objects (id,datasource_id,schema_name,name,kind,comment,display_name,description,row_count,size_bytes,owner,certified,popularity,last_synced_at,synced_comment,time_dimension,grain,grain_note,missing) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [
        oid, dsId, "main", name as string, "table", comment as string, display as string,
        comment as string, rows as number, 0, "", cert as number, 0,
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
  /**
   * 字段实体：写 `fields` + `native_fields`（`columns` 表已删除，见 db/migrate.ts 的 dropColumnsTable）。
   *
   * 历史上这里写的是 `INSERT INTO columns`。那张表已经从 DDL 移除、并在迁移中被 drop，
   * 于是**全新库上 `npm run db:seed` 必然报 `no such table: columns`**，
   * 演示库连一列字段都没有。这里按 `scripts/fixtures/browse-catalog-tempdb.ts` 的口径改：
   * 字段 id 由 `fld_` + 列 id 推导（与 `fields/sync.ts` 的 `fieldIdOfColumn` 一致）。
   *
   * 注意：真正的生产链路是**扫描**时由 `upsertNativeField` 建字段；这里 seed 把演示表的
   * 字段直接写出来，是为了让「没接真实数据源也能开箱看到治理资产」。
   */
  for (let i = 0; i < cols.length; i++) {
    const [tbl, name, type, sem, cls, comment, pk, display] = cols[i];
    const colId = id();
    const fieldId = `fld_${colId}`;
    const role = sem === "measure" ? "metric" : "dimension";
    await db.execute({
      sql: "INSERT INTO fields (id,object_id,key,kind,display_name,comment,position,data_type,semantic_type,role,enabled,classification,aliases,keywords,tags) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [fieldId, objId[tbl], name, "native", display || name, comment, i, type, sem, role, 1, cls, "[]", "[]", "[]"],
    });
    await db.execute({
      sql: "INSERT INTO native_fields (field_id,name,is_pk,is_nullable,stats,synced_comment) VALUES (?,?,?,?,?,?)",
      args: [fieldId, name, pk, 1, "{}", comment],
    });
  }

  /* 业务术语：不再有独立存储 */
  //
  // 定位（docs/semantic-assets-concept.md）：术语只承载**不可执行的解释**，
  // 不承载计算口径与字段绑定。
  //   - 能算成一个数的（销售额、客单价）→ 指标（见下方 metricSeeds）
  //   - 能当条件用的（有效订单、大区）   → 表级默认筛选 / 字段取值约束
  //   - 只是解释的（履约、SKU）         → 该概念的说明写在 `columns.comment` /
  //                                        `objects.description` 上，随字段一起被召回
  //   - 业务叫法（同一件事的另一种说法） → `semantic_terms`（同义词表），直接驱动检索
  //
  // 原先这里放了销售额/订单量/客单价/活跃客户/大区/有效订单六条，其中前四条与指标完全重复，
  // 后两条本质是谓词。这正是"同一件事填两处、模型不知道按哪个算"的来源，已按新定义清理。
  // `glossary` 表随后被整体删除：它没有任何读取方（见 db/migrate.ts 的 dropGlossaryTable）。

  /* 召回范围 + 语义配置（semantic_tables 已删除：开关在 objects.enabled，时间维度在 objects.time_dimension） */
  const recallTables = ["fact_orders", "dim_customer", "dim_product", "dim_region", "fact_visits"];
  for (const tbl of recallTables) {
    await db.execute({ sql: "UPDATE objects SET enabled = 1 WHERE id = ?", args: [objId[tbl]] });
  }
  await db.execute({
    sql: "UPDATE objects SET time_dimension = ? WHERE id = ?",
    args: ["order_date", objId.fact_orders],
  });
  /**
   * 表级同义词 → `objects.aliases`（`semantic_terms` 表已删除，
   * 见 db/migrate.ts 的 dropSemanticTermsTable：同义词统一到表/字段的别名）。
   *
   * 历史上这里写 `INSERT INTO semantic_terms`，同样是向已删除的表插入，
   * 全新库上会报 `no such table: semantic_terms`。
   */
  const syns: [string, string][] = [
    ["订单表", objId.fact_orders],
    ["客户表", objId.dim_customer],
    ["区域", objId.dim_region],
  ];
  for (const [term, objId_] of syns) {
    const cur = await db.execute({ sql: "SELECT aliases FROM objects WHERE id = ?", args: [objId_] });
    const raw = String((cur.rows[0] as { aliases?: string } | undefined)?.aliases ?? "[]");
    let list: string[] = [];
    try {
      list = JSON.parse(raw) as string[];
    } catch {
      list = [];
    }
    if (list.includes(term)) continue;
    await db.execute({ sql: "UPDATE objects SET aliases = ? WHERE id = ?", args: [JSON.stringify([...list, term]), objId_] });
  }

  /* 指标 */
  /**
   * 指标（派生字段）**不在这里 seed**。
   *
   * 派生字段必须引用 `fields.id`（原生字段实体），而字段实体是**扫描时**由
   * `upsertNativeField` 建立的——seed 阶段只写了 datasources / objects，还没有字段。
   * 硬塞会让指标的输入指向不存在的字段，检索与执行期都会失败。
   *
   * 正确做法：先扫描数据源（建立字段实体），再到「指标中心」按「输入 + 公式」录入，
   * 或使用 `db/ecom/eval/setup.ts` 里那种扫描后再建指标的顺序。
   */
  /* 质量规则：已移除（无任何工具消费，见 db/migrate.ts 的 dropQualityTables） */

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
      datasources: (await after.execute("SELECT COUNT(*) n FROM datasources")).rows[0].n,
    };
    after.close();
    console.log(
      `平台库已存在，未清库；当前：用户 ${counts.users}、数据源 ${counts.datasources}`,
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
