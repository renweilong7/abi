/**
 * ABI 电商测试库 · 造数脚本
 *
 *   node db/ecom/seed.mjs
 *
 * 连接信息走环境变量（默认对齐本地 Docker Postgres）：
 *   PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=abi_ecom_test PGUSER=abi_ecom PGPASSWORD=abi_ecom_pwd
 *
 * 数据规模（约 10 万级，够跑聚合/趋势/转化率，又不至于让扫描变慢）：
 *   dim_* 小表；dim_customer 8 千；fact_orders 约 5 万（2024-01 ~ 2025-12）；
 *   fact_order_items 约 12 万；fact_traffic 约 8 万；其余事实表万级。
 *
 * 刻意保留了几处「业务上不对味」的地方，正是智能问数要处理的坑：
 *   - fact_orders.is_deleted = true 的软删除行，以及 order_status = '已取消' 的行
 *     → 直接 sum(pay_amount) 会虚高，需要用「表级默认筛选」治理
 *   - 部分渠道「已付款」订单缺支付流水（数据质量问题，可做及时性/准确性规则）
 *   - 库存快照有负库存（脏数据，可做有效性规则）
 */
import crypto from "node:crypto";
import pg from "pg";

const {
  PGHOST = "127.0.0.1",
  PGPORT = "5432",
  PGDATABASE = "abi_ecom_test",
  PGUSER = "abi_ecom",
  PGPASSWORD = "abi_ecom_pwd",
} = process.env;

/** 可复现的伪随机（同一次运行结果稳定，便于回归对比） */
let state = Number(process.env.SEED ?? 20260101) >>> 0;
function rnd() {
  state = (state * 1664525 + 1013904223) >>> 0;
  return state / 4294967296;
}
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const chance = (p) => rnd() < p;
const money = (n) => Number(n.toFixed(2));
/** 一天 = 86400000ms */
const DAY = 86400000;
const START = Date.UTC(2024, 0, 1); // 2024-01-01
const END = Date.UTC(2025, 11, 31); // 2025-12-31
const DAYS = Math.round((END - START) / DAY) + 1;
const dateOf = (d) => new Date(START + d * DAY).toISOString().slice(0, 10);
const tsOf = (d, hour, min) =>
  new Date(START + d * DAY + hour * 3600000 + min * 60000 + int(0, 59999)).toISOString();
/** 季节因子：618 / 双11 / 双12 / 年货节 是全年高峰 */
function season(d) {
  const dt = new Date(START + d * DAY);
  const m = dt.getUTCMonth() + 1;
  const day = dt.getUTCDate();
  if (m === 11 && day >= 1 && day <= 12) return 3.2; // 双11
  if (m === 6 && day >= 1 && day <= 20) return 2.4; // 618
  if (m === 12 && day >= 10 && day <= 14) return 1.8; // 双12
  if (m === 1 && day <= 20) return 1.5; // 年货节
  if (m === 12) return 1.3;
  if (m === 2) return 0.7; // 春节低谷
  return 1;
}

const client = new pg.Client({ host: PGHOST, port: Number(PGPORT), database: PGDATABASE, user: PGUSER, password: PGPASSWORD });
await client.connect();

/* ---------------------------------------------------------------- 基础维度 */
const REGIONS = [
  ["华东", "上海"], ["华东", "江苏"], ["华东", "浙江"], ["华北", "北京"], ["华北", "天津"],
  ["华北", "河北"], ["华南", "广东"], ["华南", "福建"], ["华中", "湖北"], ["华中", "湖南"],
  ["西南", "四川"], ["西南", "重庆"], ["西北", "陕西"], ["东北", "辽宁"],
];
const BRANDS = [
  ["星辰", "中国"], ["云帆", "中国"], ["极物", "中国"], ["Northwind", "美国"], ["Lumen", "美国"],
  ["Casa", "意大利"], ["Sora", "日本"], ["Terra", "德国"], ["Mint", "韩国"], ["波普", "中国"],
  ["Momo", "日本"], ["Orbit", "美国"],
];
const CATEGORY_TREE = [
  ["数码家电", ["手机", "笔记本电脑", "耳机音响", "智能穿戴"]],
  ["家居生活", ["厨房用品", "收纳整理", "家纺", "清洁用品"]],
  ["服饰鞋包", ["男装", "女装", "运动鞋", "箱包"]],
  ["美妆个护", ["护肤", "彩妆", "洗护", "香氛"]],
  ["食品生鲜", ["零食", "饮料", "粮油", "生鲜"]],
];
const PRODUCT_WORDS = ["轻享", "经典", "旗舰", "轻盈", "臻选", "极简", "焕新", "日常", "专业", "入门"];
const PRODUCT_SUFFIX = ["款", "套装", "礼盒", "PLUS", "Mini", "Pro", "标准装", "家庭装"];
const CHANNELS = [["APP", "自营"], ["微信小程序", "自营"], ["H5商城", "自营"], ["线下门店", "门店"], ["直播带货", "分销"]];
const WAREHOUSES = [["上海仓", "上海"], ["北京仓", "北京"], ["广州仓", "广州"], ["成都仓", "成都"], ["武汉仓", "武汉"]];
const METHODS = [["支付宝", false], ["微信支付", false], ["银行卡", false], ["花呗", true], ["京东白条", true]];
const MEMBER_LEVELS = ["普卡", "银卡", "金卡", "钻石"];
const COUPON_TYPES = ["满减", "折扣", "立减"];
const RETURN_REASONS = ["七天无理由", "质量问题", "发错货", "尺码不合适", "物流破损", "不想要了"];
const ORDER_STATUSES = ["待付款", "已付款", "已发货", "已完成", "已取消", "已退款"];

/**
 * 分批插入：Postgres 单条语句最多 65535 个绑定参数，按列数算出每批行数上限
 * （留 1000 的余量，避免贴边）。
 */
const MAX_PARAMS = 65000;
async function insertBulk(table, columns, rows) {
  if (rows.length === 0) return 0;
  const width = columns.length;
  const perBatch = Math.max(1, Math.floor(MAX_PARAMS / width));
  for (let start = 0; start < rows.length; start += perBatch) {
    const chunk = rows.slice(start, start + perBatch);
    const values = [];
    const params = [];
    chunk.forEach((row, r) => {
      values.push("(" + row.map((_, c) => `$${r * width + c + 1}`).join(",") + ")");
      params.push(...row);
    });
    await client.query(`INSERT INTO ${table} (${columns.join(",")}) VALUES ${values.join(",")}`, params);
  }
  return rows.length;
}

const stats = {};
const t0 = Date.now();

try {
  await client.query("BEGIN");

  /* 维度：区域 */
  stats.dim_region = await insertBulk(
    "dim_region", ["region_id", "region_name", "province", "manager"],
    REGIONS.map(([r, p], i) => [i + 1, r, p, pick(["王磊", "李娜", "张敏", "赵强", "陈曦", "周航"])]),
  );

  /* 维度：品牌 */
  stats.dim_brand = await insertBulk(
    "dim_brand", ["brand_id", "brand_name", "country"],
    BRANDS.map(([n, c], i) => [i + 1, n, c]),
  );

  /* 维度：类目（一级 + 二级，二级挂在一级下） */
  const catRows = [];
  let catId = 0;
  const leafCats = [];
  for (const [l1, leaves] of CATEGORY_TREE) {
    catId++;
    const l1Id = catId;
    catRows.push([l1Id, l1, null, 1]);
    for (const leaf of leaves) {
      catId++;
      catRows.push([catId, leaf, l1Id, 2]);
      leafCats.push(catId);
    }
  }
  stats.dim_category = await insertBulk("dim_category", ["category_id", "category_name", "parent_id", "level"], catRows);

  /* 维度：商品 */
  const productRows = [];
  const priceMap = new Map();
  for (let i = 1; i <= 520; i++) {
    const cat = pick(leafCats);
    const brand = int(1, BRANDS.length);
    const cost = money(int(30, 3000) + rnd());
    // 标价 = 成本 × 毛利率(1.4~2.4)
    const list = money(cost * (1.4 + rnd()));
    priceMap.set(i, list);
    // 名称先占位，等 catName 建好后统一按「品牌 + 类目名 + 修饰词 + 后缀」重写
    productRows.push([
      i,
      `SKU${String(100000 + i)}`,
      "",
      cat,
      brand,
      cost,
      list,
      chance(0.88),
      new Date(START - int(30, 900) * DAY).toISOString(),
    ]);
  }
  // 商品名改成「品牌 + 类目名 + 修饰词 + 后缀」，可读性更好，也方便问数时按类目联想
  const catName = new Map(catRows.map((r) => [r[0], r[1]]));
  productRows.forEach((p, idx) => {
    p[2] = `${BRANDS[p[4] - 1][0]}${catName.get(p[3])}${PRODUCT_WORDS[idx % PRODUCT_WORDS.length]}${PRODUCT_SUFFIX[idx % PRODUCT_SUFFIX.length]}-${String(idx + 1).padStart(3, "0")}`;
  });
  stats.dim_product = await insertBulk(
    "dim_product",
    ["product_id", "sku_code", "product_name", "category_id", "brand_id", "cost_price", "list_price", "is_active", "created_at"],
    productRows,
  );

  /* 维度：渠道 / 仓库 / 支付方式 */
  stats.dim_channel = await insertBulk(
    "dim_channel", ["channel_id", "channel_name", "channel_type"],
    CHANNELS.map(([n, t], i) => [i + 1, n, t]),
  );
  stats.dim_warehouse = await insertBulk(
    "dim_warehouse", ["warehouse_id", "warehouse_name", "city"],
    WAREHOUSES.map(([n, c], i) => [i + 1, n, c]),
  );
  stats.dim_payment_method = await insertBulk(
    "dim_payment_method", ["method_id", "method_name", "is_credit"],
    METHODS.map(([n, c], i) => [i + 1, n, c]),
  );

  /* 维度：客户（含 PII，用来验证敏感字段识别/脱敏） */
  const CUSTOMERS = 8000;
  const customerRows = [];
  const customerRegion = new Map();
  const customerLevel = new Map();
  const customerTier = new Map();
  const SURNAMES = "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗";
  for (let i = 1; i <= CUSTOMERS; i++) {
    const region = int(1, REGIONS.length);
    // 会员等级由"累计消费倾向"（spend_tier）决定，不是随机抽的：
    // 这样「越高等级客单价越高」是一条可验证的业务规律，而不是噪声。
    const spendTier = rnd();
    const level = spendTier > 0.95 ? "钻石" : spendTier > 0.8 ? "金卡" : spendTier > 0.45 ? "银卡" : "普卡";
    customerRegion.set(i, region);
    customerLevel.set(i, level);
    customerTier.set(i, spendTier);
    const surname = SURNAMES[int(0, SURNAMES.length - 1)];
    customerRows.push([
      i,
      `M${String(1000000 + i)}`,
      `${surname}${pick(["先生", "女士", "小姐", ""])}${String(i).slice(-4)}`,
      region,
      `1${pick(["3", "5", "7", "8", "9"])}${String(int(100000000, 999999999))}`,
      `user${i}@example.com`,
      `${pick(["110101", "310104", "440305", "330106", "510107"])}${pick(["1990", "1995", "1988", "2000"])}${String(int(101, 1231)).padStart(4, "0")}${String(int(1000, 9999))}`,
      `${REGIONS[region - 1][1]}市${pick(["浦东新区", "朝阳区", "天河区", "西湖区", "锦江区", "武侯区"])}${int(1, 200)}号`,
      level,
      new Date(START - int(0, 1460) * DAY).toISOString(),
    ]);
  }
  stats.dim_customer = await insertBulk(
    "dim_customer",
    ["customer_id", "customer_no", "customer_name", "region_id", "phone", "email", "id_card", "address", "member_level", "register_at"],
    customerRows,
  );

  /* 维度：优惠券 */
  const couponRows = [];
  for (let i = 1; i <= 40; i++) {
    const type = pick(COUPON_TYPES);
    const from = int(0, DAYS - 60);
    couponRows.push([
      i,
      `${type === "满减" ? "满减券" : type === "折扣" ? "折扣券" : "立减券"}-${String(i).padStart(3, "0")}`,
      type,
      type === "折扣" ? money(0.8 + rnd() * 0.15) : money(Math.round(int(5, 200) / 5) * 5),
      type === "满减" ? money(Math.round(int(99, 999) / 10) * 10) : 0,
      dateOf(from),
      dateOf(Math.min(DAYS - 1, from + int(30, 120))),
    ]);
  }
  stats.dim_coupon = await insertBulk(
    "dim_coupon",
    ["coupon_id", "coupon_name", "coupon_type", "discount_value", "min_spend", "valid_from", "valid_to"],
    couponRows,
  );

  /* ---------------------------------------------------------------- 事实：订单 */
  // 订单按天生成，日订单量 = 基数 × 季节 × 逐年增长
  const orderRows = [];
  const itemRows = [];
  const payRows = [];
  let orderId = 0;
  let itemId = 0;
  let payId = 0;
  for (let d = 0; d < DAYS; d++) {
    const growth = 1 + (d / DAYS) * 0.45; // 两年增长 45%
    const base = 58 * season(d) * growth;
    const count = Math.max(1, Math.round(base * (0.85 + rnd() * 0.3)));
    for (let k = 0; k < count; k++) {
      orderId++;
      const customer = int(1, CUSTOMERS);
      const channel = pick([1, 1, 2, 2, 3, 4, 5]); // 自营渠道占比更高
      const warehouse = int(1, WAREHOUSES.length);
      // 状态分布：绝大多数是已完成/已付款
      const r = rnd();
      const status =
        r < 0.62 ? "已完成" : r < 0.82 ? "已发货" : r < 0.9 ? "已付款" : r < 0.95 ? "已取消" : r < 0.98 ? "已退款" : "待付款";
      const nItems = chance(0.55) ? 1 : chance(0.7) ? 2 : int(3, 5);
      let goods = 0;
      for (let j = 0; j < nItems; j++) {
        itemId++;
        const product = int(1, 520);
        // 高消费倾向客户的订单件数更多 → 客单价更高（业务上说得通，也让评测有稳定的梯度）
        const tier = customerTier.get(customer) ?? 0.5;
        const qty = tier > 0.8 ? (chance(0.5) ? int(2, 4) : int(1, 2)) : chance(0.15) ? int(3, 8) : int(1, 2);
        // 成交价 = 标价 × 折扣(0.85~1.0)，大促日折扣更深
        const unit = money((priceMap.get(product) ?? 100) * (season(d) > 2 ? 0.78 + rnd() * 0.08 : 0.88 + rnd() * 0.12));
        const line = money(unit * qty);
        const lineDiscount = chance(0.3) ? money(line * (0.03 + rnd() * 0.1)) : 0;
        goods += line;
        itemRows.push([itemId, orderId, product, qty, unit, line, lineDiscount]);
      }
      const discount = chance(0.35) ? money(goods * (0.02 + rnd() * 0.12)) : 0;
      const freight = goods < 99 && chance(0.6) ? money(6 + int(0, 5)) : 0;
      const pay = money(Math.max(0, goods - discount + freight));
      const created = new Date(START + d * DAY + int(0, 23) * 3600000 + int(0, 59) * 60000);
      const paidAt = ["已付款", "已发货", "已完成", "已退款"].includes(status)
        ? new Date(created.getTime() + int(1, 180) * 60000).toISOString()
        : null;
      const deleted = chance(0.012); // 软删除行（内部测试单/重复单）
      orderRows.push([
        orderId,
        `SO${dateOf(d).replace(/-/g, "")}${String(orderId).padStart(7, "0")}`,
        customer, channel, warehouse, status, pay, discount, freight,
        dateOf(d), paidAt, created.toISOString(), deleted,
      ]);
      // 支付流水：失败重试会产生多条；小比例为数据质量问题（已付款但没有流水）
      if (paidAt) {
        const attempts = chance(0.08) ? 2 : 1;
        for (let a = 0; a < attempts; a++) {
          payId++;
          const success = a === attempts - 1 || chance(0.6);
          payRows.push([
            payId, orderId, channel === 4 ? 3 : pick([1, 1, 2, 2, 4, 5]), pay,
            success ? "成功" : "失败",
            new Date(new Date(paidAt).getTime() + a * int(30, 300) * 1000).toISOString(),
          ]);
        }
        if (channel === 3 && chance(0.03)) payRows.pop(); // H5 渠道小概率缺流水
      }
    }
  }
  stats.fact_orders = await insertBulk(
    "fact_orders",
    ["order_id", "order_no", "customer_id", "channel_id", "warehouse_id", "order_status", "pay_amount",
      "discount_amount", "freight_amount", "order_date", "paid_at", "created_at", "is_deleted"],
    orderRows,
  );
  stats.fact_order_items = await insertBulk(
    "fact_order_items",
    ["item_id", "order_id", "product_id", "quantity", "unit_price", "item_amount", "discount_amount"],
    itemRows,
  );
  stats.fact_payments = await insertBulk(
    "fact_payments",
    ["payment_id", "order_id", "method_id", "pay_amount", "payment_status", "paid_at"],
    payRows,
  );

  /* 事实：退货（只对已完成订单的一部分） */
  const returnRows = [];
  const refundableOrders = orderRows.filter((o) => o[5] === "已完成" || o[5] === "已退款");
  let returnId = 0;
  for (const o of refundableOrders) {
    if (!chance(0.045)) continue;
    returnId++;
    const orderDate = new Date(`${o[9]}T00:00:00Z`);
    const retDate = new Date(Math.min(orderDate.getTime() + int(1, 20) * DAY, END));
    returnRows.push([
      returnId, o[0], null, pick(RETURN_REASONS),
      money(Number(o[6]) * (0.3 + rnd() * 0.7)),
      retDate.toISOString().slice(0, 10),
      chance(0.75) ? "已退款" : "处理中",
    ]);
  }
  stats.fact_returns = await insertBulk(
    "fact_returns",
    ["return_id", "order_id", "item_id", "return_reason", "refund_amount", "return_date", "return_status"],
    returnRows,
  );

  /* 事实：流量（会话级；登录客户下单前通常有会话） */
  const trafficRows = [];
  let trafficId = 0;
  for (let d = 0; d < DAYS; d++) {
    // 流量基数：日均 ~1200 会话，两年约 90 万行（会话是粒度的下限，不宜再大）
    const sessions = Math.max(1, Math.round(950 * season(d) * (1 + (d / DAYS) * 0.4) * (0.9 + rnd() * 0.2)));
    for (let s = 0; s < sessions; s++) {
      trafficId++;
      const logged = chance(0.55);
      trafficRows.push([
        trafficId,
        crypto.createHash("md5").update(`${trafficId}`).digest("hex").slice(0, 16),
        logged ? int(1, CUSTOMERS) : null,
        pick([1, 1, 2, 2, 3, 4, 5]),
        chance(0.7) ? int(1, 520) : null,
        dateOf(d),
        int(1, 12),
        int(10, 900),
      ]);
    }
  }
  stats.fact_traffic = await insertBulk(
    "fact_traffic",
    ["traffic_id", "session_id", "customer_id", "channel_id", "product_id", "visit_date", "page_views", "duration_sec"],
    trafficRows,
  );

  /* 事实：优惠券核销（对有优惠的订单） */
  const usageRows = [];
  let usageId = 0;
  let usedAtCursor = 0;
  for (const o of orderRows) {
    if (Number(o[7]) <= 0 || !chance(0.7)) continue;
    usageId++;
    const coupon = int(1, 40);
    const c = couponRows[coupon - 1];
    // 核销时间落在券的有效期内
    const from = new Date(`${c[5]}T00:00:00Z`).getTime();
    const to = new Date(`${c[6]}T23:59:59Z`).getTime();
    const t = Math.max(from, Math.min(to, new Date(o[11]).getTime()));
    usedAtCursor = t;
    usageRows.push([usageId, coupon, o[0], o[2], Number(o[7]), new Date(usedAtCursor + int(0, 3600) * 1000).toISOString()]);
  }
  stats.fact_coupon_usage = await insertBulk(
    "fact_coupon_usage",
    ["usage_id", "coupon_id", "order_id", "customer_id", "discount_amount", "used_at"],
    usageRows,
  );

  /* 事实：库存快照（每个月底快照一次 × 520 SKU × 5 仓） */
  const invRows = [];
  for (let d = 27; d < DAYS; d += 30) {
    for (let p = 1; p <= 520; p++) {
      for (let w = 1; w <= WAREHOUSES.length; w++) {
        const safety = int(10, 200);
        // 2% 负库存（脏数据），用来做有效性质量规则
        const stock = chance(0.02) ? -int(1, 20) : int(0, safety * 4);
        invRows.push([dateOf(d), p, w, stock, safety]);
      }
    }
  }
  stats.fact_inventory_snapshot = await insertBulk(
    "fact_inventory_snapshot",
    ["snapshot_date", "product_id", "warehouse_id", "stock_qty", "safety_stock"],
    invRows,
  );

  await client.query("COMMIT");
  console.log("✓ 数据写入完成");
} catch (e) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("✗ 写入失败，已回滚：", e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}

console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
for (const [k, v] of Object.entries(stats)) console.log(`  ${k.padEnd(24)} ${String(v).padStart(8)} 行`);
