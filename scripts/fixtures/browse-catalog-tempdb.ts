/**
 * browse_catalog 临时库夹具
 *
 * 真实库里常常没有派生字段、也没有打过标签的列，`scripts/test-tools.ts` 的
 * 「业务域由列标签推导」「指标按涉及的表归属」「部分授权只给数量」三条路径就无从验证。
 *
 * 这里把一份最小数据集写成**脚本文本**：由 `test-tools.ts` 落盘到临时目录，
 * 在**独立进程**里用 `ABI_DB_FILE` 指向临时 SQLite 执行，然后删除。
 * 这样既不碰 `data/abi.db`，也不会与真实库在同一个进程里抢连接。
 *
 * 数据（全部为虚构）：
 *   数据源 ds_trade（sales 库）/ ds_hr（hr 库）
 *   表     fact_orders「销售交易」认证 / fact_returns「销售交易」/ dim_emp「人力资源」
 *           legacy_sales：字段没标签 → 只能算未分类（表级再也没有 domain 可兜底）
 *   指标  退款金额 / GMV / 员工数（员工数在常模里但表对分析师不可见）
 *   术语  GMV（已审核）/ 履约（草稿）
 *   授权  列标签 domain:finance 已停用 → 打了它的表不算「财务结算」
 */
export const TEMP_DB_SCRIPT = (root: string) => String.raw`
// 脚本落在临时目录里，用注入的 ABI_ROOT 以绝对路径 require（ESM 的 import 说明符必须是字面量）
const ABI_ROOT = ${JSON.stringify(root)};
const { client } = require(ABI_ROOT + "/src/server/db");
const { ensureSchema } = require(ABI_ROOT + "/src/server/db/ddl");
const { getToolDef, runTool } = require(ABI_ROOT + "/src/server/tools/registry");
const { buildToolContext } = require(ABI_ROOT + "/src/server/tools/context-builder");

const DB = [
  ["ds_trade", "sales", "clickhouse", "ok"],
  ["ds_hr", "hr", "sqlite", "ok"],
];
// objects.domain_id 指向 domains.id；域是表级单值，不再是「字段标签 domain 的并集」
const OBJ = [
  ["obj_orders", "ds_trade", "main", "fact_orders", "订单事实表", "每笔订单", 1],
  ["obj_returns", "ds_trade", "main", "fact_returns", "退货事实表", "每笔退货", 0],
  ["obj_emp", "ds_hr", "main", "dim_emp", "员工维度表", "员工主数据", 0],
  // 不指定域 → 未归类（验证域地图里的「未归类」口径）
  ["obj_legacy", "ds_trade", "main", "legacy_sales", "旧销售表", "", 0],
  // 归入财务结算域
  ["obj_fee", "ds_trade", "main", "fact_fee", "费用表", "费用", 0],
];
/**
 * 业务域：表级直接指定（objects.domain_id），一张表至多一个。
 *
 * 与字段标签完全正交：标签说明「字段的业务含义」，域回答「这张表属于哪个业务领域」。
 * 历史上域由字段标签的 domain 并集推导——那个模型下 fact_orders 可以同时属于
 * 多个域，域地图里也会被数多次；现在一个域就是一张表的一个属性。
 */
const DOMAINS = [
  ["dom_trade", "trade", "销售交易", "订单、退货等交易类数据；【不含】员工数据"],
  ["dom_hr", "hr", "人力资源", "员工、组织类数据；【不含】交易数据"],
  ["dom_fin", "fin", "财务结算", "费用、结算类数据"],
];
/** 表 → 域 id；不在表里的就是未归类 */
const OBJ_DOMAIN = {
  obj_orders: "dom_trade",
  obj_returns: "dom_trade",
  obj_emp: "dom_hr",
  obj_fee: "dom_fin",
  // obj_legacy 故意不指定：验证「未归类」
};

const COL = [
  ["col_o_amt", "obj_orders", "amount", "ordertrade", "fld_n_amt"],
  ["col_o_cid", "obj_orders", "customer_id", "ordertrade", "fld_n_cid"],
  ["col_r_amt", "obj_returns", "return_amount", "return", "fld_n_ret"],
  ["col_e_id", "obj_emp", "emp_id", "hremp", "fld_n_emp"],
  ["col_l_amt", "obj_legacy", "amount", "", null],
  ["col_f_amt", "obj_fee", "amount", "fin", null],
];
const FIELDS = [
  ["fld_n_amt", "obj_orders", "amount", "native"],
  ["fld_n_cid", "obj_orders", "customer_id", "native"],
  ["fld_n_ret", "obj_returns", "return_amount", "native"],
  ["fld_n_emp", "obj_emp", "emp_id", "native"],
  ["fld_m_refund", null, "refund_amount", "derived"],
  ["fld_m_gmv", null, "gmv", "derived"],
  ["fld_m_emp", null, "emp_count", "derived"],
];
const DERIVED = [
  ["fld_m_refund", '[{"alias":"r","fieldId":"fld_n_ret"}]', "退款金额：退货金额合计，跨表指标的验证点", "refund_amount", "draft"],
  ["fld_m_gmv", '[{"alias":"a","fieldId":"fld_n_amt"}]', "商品交易总额", "gmv", "certified"],
  // 输入落在分析师够不到的表上：指标应对该用户不可见
  ["fld_m_emp", '[{"alias":"e","fieldId":"fld_n_emp"}]', "员工数", "emp_count", "certified"],
];

async function main() {
  await ensureSchema((sql) => client.execute(sql));
  const ins = async (sql, args) => client.execute({ sql, args });

  for (const [id, name, type, status] of DB) {
    await ins("INSERT INTO datasources (id,name,type,status) VALUES (?,?,?,?)", [id, name, type, status]);
  }
  // 业务域：表级归属的唯一来源
  for (const [id, key, name, description] of DOMAINS) {
    await ins("INSERT INTO domains (id,key,name,description,core_entities,enabled,sort_order) VALUES (?,?,?,?,'[]',1,0)", [
      id, key, name, description,
    ]);
  }
  for (const [id, ds, schema, name, display, desc, cert] of OBJ) {
    await ins(
      "INSERT INTO objects (id,datasource_id,schema_name,name,display_name,description,certified) VALUES (?,?,?,?,?,?,?)",
      [id, ds, schema, name, display, desc, cert],
    );
    // 纳入问数召回：开关在 objects.enabled（默认 1）。夹具显式写出，表明这些表**故意**全部纳入，
    // 否则将来有人给夹具加一张「不该召回」的表时，默认值会悄悄把它算进去。
    await ins("UPDATE objects SET enabled = 1 WHERE id = ?", [id]);
    // 业务域：显式指定，没写的就是「未归类」（obj_legacy 就是用来验证这一点的）
    const dom = OBJ_DOMAIN[id];
    if (dom) await ins("UPDATE objects SET domain_id = ? WHERE id = ?", [dom, id]);
  }
  // 原生字段只写 fields + native_fields：columns 表已删除，字段实体是唯一存储。
  // 有 explicitFieldId 的列复用 FIELDS 里已声明的 id（那些字段被指标引用），
  // 其余按 sync.ts 的 fieldIdOfColumn 规则由列 id 推导。
  for (const [id, obj, name, tag, explicitFieldId] of COL) {
    const tags = JSON.stringify(tag ? ["tag:" + tag] : []);
    const fieldId = explicitFieldId ?? "fld_" + id.replace(/^col_/, "");
    await ins(
      "INSERT INTO fields (id,object_id,key,kind,display_name,enabled,tags) VALUES (?,?,?,?,?,?,?)",
      [fieldId, obj, name, "native", name, 1, tags],
    );
    await ins("INSERT INTO native_fields (field_id,name,is_pk,is_nullable) VALUES (?,?,?,?)", [fieldId, name, 0, 1]);
  }
  /**
   * 字段标签：**只描述字段的业务含义**，不再带 domain 列
   * （业务域已独立成 domains 表 + objects.domain_id，见 schema.ts）。
   * 这里补两个正常标签与一个停用标签，用于验证「停用标签不参与召回」。
   */
  await ins("INSERT INTO field_tags (id,key,name,enabled) VALUES (?,?,?,?)", ["tag_ordertrade", "tag:ordertrade", "交易字段", 1]);
  await ins("INSERT INTO field_tags (id,key,name,enabled) VALUES (?,?,?,?)", ["tag_return", "tag:return", "退货字段", 1]);
  await ins("INSERT INTO field_tags (id,key,name,enabled) VALUES (?,?,?,?)", ["tag_hremp", "tag:hremp", "员工字段", 1]);
  await ins("INSERT INTO field_tags (id,key,name,enabled) VALUES (?,?,?,?)", ["tag_fin", "tag:fin", "费用字段", 0]);

  // 原生字段已在上面的 COL 循环里随列一起写入；这里只补派生字段（指标）
  for (const [id, obj, key, kind] of FIELDS) {
    if (kind !== "derived") continue;
    await ins("INSERT INTO fields (id,object_id,key,kind,display_name,enabled) VALUES (?,?,?,?,?,?)", [id, obj, key, kind, key, 1]);
  }
  for (const [id, inputs, description, code, status] of DERIVED) {
    await ins("INSERT INTO derived_fields (field_id,inputs,description,code,status) VALUES (?,?,?,?,?)", [id, inputs, description, code, status]);
  }

  // 账号：管理员 + 分析师（只被授权 fact_orders / fact_returns / legacy_sales / fact_fee）
  await ins("INSERT INTO users (id,email,name,password_hash,is_admin) VALUES (?,?,?,?,?)", ["u_admin", "a@x", "管理员", "x", 1]);
  await ins("INSERT INTO users (id,email,name,password_hash,is_admin) VALUES (?,?,?,?,?)", ["u_analyst", "b@x", "分析师", "x", 0]);
  for (const [subj, pattern] of [
    ["u_analyst", "fact_orders"],
    ["u_analyst", "fact_returns"],
    ["u_analyst", "legacy_sales"],
    ["u_analyst", "fact_fee"],
  ]) {
    await ins("INSERT INTO datasource_grants (id,subject_type,subject_id,datasource_id,table_pattern,effect) VALUES (?,?,?,?,?,?)", [
      "g_" + subj + "_" + pattern,
      "user",
      subj,
      "ds_trade",
      pattern,
      "allow",
    ]);
  }

  const adminCtx = await buildToolContext(
    { id: "u_admin", email: "a@x", name: "管理员", isAdmin: true, roleIds: [], permissions: [] },
    { origin: "eval", enableAudit: false },
  );
  const analystCtx = await buildToolContext(
    { id: "u_analyst", email: "b@x", name: "分析师", isAdmin: false, roleIds: [], permissions: [] },
    { origin: "eval", enableAudit: false },
  );
  const run = async (ctx, args) => {
    const { result } = await runTool(getToolDef("browse_catalog"), args, ctx);
    if (!result.ok) throw new Error("browse_catalog 失败：" + result.error.message);
    return result.data;
  };
  const fail = (msg) => {
    throw new Error(msg);
  };
  const eq = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) fail(msg + "：期望 " + JSON.stringify(b) + "，实际 " + JSON.stringify(a));
  };

  /* ---- 1) 业务域只来自启用列的标签 ---- */
  const map = await run(adminCtx, { assetType: "table" });
  const dmap = Object.fromEntries(map.domains.map((d) => [d.domain, d.count]));
  eq(dmap["销售交易"], 2, "fact_orders + fact_returns 应属于销售交易");
  eq(dmap["人力资源"], 1, "dim_emp 应属于人力资源");
  eq(dmap["财务结算"], 1, "fact_fee 显式归属财务结算（域与标签停用无关）");
  eq(dmap["(未分类)"], 1, "只有没指定域的 legacy_sales 才是未分类");

  const historyOnly = await run(adminCtx, { assetType: "table", domain: "销售交易" });
  const names = historyOnly.items.map((i) => i.name).sort();
  eq(names, ["fact_orders", "fact_returns"], "无标签的 legacy_sales 不应被召回");
  eq(historyOnly.items[0].certified, true, "认证的表应排在前面");
  eq(historyOnly.items[0].name, "fact_orders", "销售交易域里只有 fact_orders 已认证");

  const unc = await run(adminCtx, { assetType: "table", domain: "(未分类)" });
  eq(unc.items.map((i) => i.name).sort(), ["legacy_sales"], "(未分类) 过滤应精确命中未指定域的表");

  /* ---- 1b) 域是表级单值：objects.domain_id 指向 domains.id ---- */
  const info = await client.execute("PRAGMA table_info(objects)");
  if (info.rows.some((r) => String(r.name) === "domain")) fail("objects 表不该再有 domain 列（旧的多值字符串）");
  if (!info.rows.some((r) => String(r.name) === "domain_id")) fail("objects 应有 domain_id 列");

  /* ---- 2) 指标按涉及的表归属，且尊重权限 ---- */
  const metrics = await run(adminCtx, { assetType: "metric" });
  const paid = await run(analystCtx, { assetType: "metric" });
  eq(metrics.items.map((i) => i.name).sort(), ["emp_count", "gmv", "refund_amount"], "管理员应看到 3 个指标");
  eq(paid.items.map((i) => i.name).sort(), ["gmv", "refund_amount"], "员工数涉及的表不可见，分析师不应看到它");
  const refund = metrics.items.find((i) => i.name === "refund_amount");
  eq(refund.domain, "销售交易", "跨表指标应归属到它涉及的表所在业务域");
  eq(refund.tableNames, ["fact_returns"], "指标应带出涉及的表");

  const certifiedMetrics = await run(adminCtx, { assetType: "metric", certifiedOnly: true });
  eq(certifiedMetrics.items.map((i) => i.name).sort(), ["emp_count", "gmv"], "certifiedOnly 应过滤草稿指标");
  const certifiedTables = await run(adminCtx, { assetType: "table", certifiedOnly: true });
  eq(certifiedTables.items.map((i) => i.name), ["fact_orders"], "certifiedOnly 应只留认证表");

  /* ---- 4) 部分授权：不可见的表只给数量，不出现表名 ---- */
  const mine = await run(analystCtx, { assetType: "table", includeDomains: true });
  const myNames = mine.items.map((i) => i.name).sort();
  eq(myNames.join(","), "fact_fee,fact_orders,fact_returns,legacy_sales", "分析师应只看到被授权的 4 张表");
  eq(mine.inaccessibleTableCount, 1, "dim_emp 不可见，应只给出数量");
  if (JSON.stringify(mine).includes("dim_emp")) fail("结果里泄露了不可见表名 dim_emp");

  /* ---- 5) includeDomains=false 时不返回数据地图 ---- */
  const noMap = await run(adminCtx, { assetType: "table", includeDomains: false });
  if ("domains" in noMap) fail("includeDomains=false 时仍返回了 domains");

  /* ---- 6) 数据源不存在 → not_found ---- */
  const bad = await runTool(getToolDef("browse_catalog"), { datasourceId: "ds_nope" }, adminCtx);
  eq(bad.result.ok, false, "不存在的数据源应报错");
  if (bad.result.ok) fail("不存在的数据源应报错");
  eq(bad.result.error.code, "not_found", "不存在的数据源应返回 not_found");

  process.exit(0);
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
`;
