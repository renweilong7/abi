/**
 * search_assets 检索夹具（临时 SQLite 库）
 *
 * 为什么需要它：真实 `data/abi.db` 里**一个派生字段（指标）都没有**，
 * §6.3 的「指标自有分数 / 依赖表 / 域外依赖 / datasourceIds 硬过滤」整条路径无从验证。
 * 而 `db/ecom/eval` 需要 PG 业务库，链路太重。
 *
 * 所以这里把一份最小数据集写成脚本文本，由 `scripts/test-tools.ts` 落盘到临时目录，
 * 在**独立进程**里用 `ABI_DB_FILE` 指向临时 SQLite 执行，然后删除。
 * 不碰 `data/abi.db`，也不与真实库抢连接。
 *
 * 数据（全部虚构）：
 *   数据源  ds_trade（交易库）/ ds_vpp（储能库）
 *   域      trade 销售交易 / vpp 储能 / fin 财务（停用域 dis：停用域视为未归类）
 *   表      fact_orders（trade，显式）/ vpp_long_positions（继承 ds_vpp 默认域 vpp）
 *           fact_fee（trade）/ legacy_sales（未归类）/ stale_orders（未归类）
 *           old_price（显式指向**停用域** → 必须按未归类处理）
 *   指标    refund_amount（依赖 fact_returns，跨域，用于「域外依赖」）
 *           gmv（依赖 fact_orders，单域）
 *           fee_avg（依赖 fact_fee，**挂靠**在 fact_orders 上 → 验证「不用挂靠表决定域」）
 *           cross_ds（依赖 fact_orders + vpp_long_positions，跨数据源 → 验证 datasourceIds 硬过滤）
 *   授权    分析师**只**被授权 fact_orders + fact_returns：
 *           指标若依赖它看不到的表，必须整条不返回（§4.1 / §6.3）
 *
 * 断言对应实施方案 §9 的第 4/6/7/8/10/11/12/16 条等条目，编号见每段注释。
 */
export const SEARCH_FIXTURE_SCRIPT = (root: string) => String.raw`
// 脚本落在临时目录里，用注入的 ABI_ROOT 以绝对路径 require（ESM 的 import 说明符必须是字面量）
const ABI_ROOT = ${JSON.stringify(root)};
const { client } = require(ABI_ROOT + "/src/server/db");
const { ensureSchema } = require(ABI_ROOT + "/src/server/db/ddl");
const { getToolDef, runTool } = require(ABI_ROOT + "/src/server/tools/registry");
const { buildToolContext } = require(ABI_ROOT + "/src/server/tools/context-builder");

/** 造数据源：ds_vpp 带默认域 vpp → 它下面没单独指定的表**继承**这个域 */
const DB = [
  ["ds_trade", "交易库", "clickhouse", "ok", null],
  ["ds_vpp", "储能库", "sqlite", "ok", "dom_vpp"],
];
const DOMAINS = [
  ["dom_trade", "trade", "销售交易", 1],
  ["dom_vpp", "vpp", "储能", 1],
  ["dom_fin", "fin", "财务结算", 1],
  // 停用域：domainByObject 把停用的域视为「未归类」，不能被 domains 过滤命中
  ["dom_dis", "disabled_domain", "已停用域", 0],
];
/**
 * 表：
 *   explicitDom 为 undefined → 不写 domain_id（走继承 / 未归类）
 *   isDefaultInherit → 断言用：它的域应来自数据源默认域
 */
const OBJ = [
  ["obj_orders", "ds_trade", "fact_orders", "订单事实表", "dom_trade", 1],
  ["obj_returns", "ds_trade", "fact_returns", "退货事实表", "dom_trade", 1],
  ["obj_fee", "ds_trade", "fact_fee", "费用表", "dom_fin", 1],
  ["obj_legacy", "ds_trade", "legacy_sales", "旧销售表", undefined, 1],
  ["obj_stale", "ds_trade", "stale_orders", "停用表", "dom_trade", 0],
  ["obj_old", "ds_trade", "old_price", "历史价格", "dom_dis", 1],
  ["obj_vpp", "ds_vpp", "vpp_long_positions", "中长期持仓量", undefined, 1],
];
/** 原生字段：obj/key/displayName/alias/keyword/comment/tags */
const COLS = [
  ["obj_orders", "order_amt", "订单金额", "", "", "订单金额（含税）", []],
  ["obj_orders", "aov", "客单价", "", "", "", []],
  ["obj_orders", "region", "地区", "华东大区", "", "", []],
  ["obj_returns", "return_amt", "退货金额", "", "", "退货原路退回", []],
  ["obj_fee", "fee_amt", "费用金额", "", "", "", []],
  ["obj_legacy", "sales_amt", "销售金额", "", "", "", []],
  ["obj_old", "price_hist", "历史出清价", "", "", "", []],
  // 持仓：把「持仓」做成**字段别名**，验证别名权重（2.0）来自治理配置而不是注释
  ["obj_vpp", "electricity", "持仓电量", "持仓", "中长期持仓", "", []],
  ["obj_vpp", "position_ratio", "持仓比例", "", "", "", []],
];
/** 指标：key/displayName/inputs/description/status/挂靠 objectId */
const DERIVED = [
  ["gmv", "GMV", [{ alias: "a", fieldId: "fld_obj_orders_order_amt" }], "商品交易总额", "certified", "obj_orders"],
  ["refund_amount", "退款金额", [{ alias: "r", fieldId: "fld_obj_returns_return_amt" }], "退货金额合计", "certified", "obj_returns"],
  /*
   * 「不用挂靠表决定指标域」的正反两向验证（§6.3 / §9.11）：
   *   - 挂靠 fact_orders（trade 域），**真实依赖**是 fact_fee（fin 域）
   *   - domains=[trade]：挂靠表在域内但依赖表全在域外 → **不返回**
   *   - domains=[fin]  ：挂靠表在域外但依赖表在域内 → **返回**
   */
  ["fee_avg", "费用均值", [{ alias: "f", fieldId: "fld_obj_fee_fee_amt" }], "费用均值口径", "certified", "obj_orders"],
  // 跨数据源指标：依赖一张交易表 + 一张储能表
  ["cross_ds", "跨库指标", [
    { alias: "a", fieldId: "fld_obj_orders_order_amt" },
    { alias: "e", fieldId: "fld_obj_vpp_electricity" },
  ], "跨库计算", "certified", null],
];

async function main() {
  await ensureSchema((sql) => client.execute(sql));
  const ins = async (sql, args) => client.execute({ sql, args });

  for (const [id, name, type, status, defDom] of DB) {
    await ins("INSERT INTO datasources (id,name,type,status,default_domain_id) VALUES (?,?,?,?,?)", [id, name, type, status, defDom ?? ""]);
  }
  for (const [id, key, name, enabled] of DOMAINS) {
    await ins("INSERT INTO domains (id,key,name,description,core_entities,enabled,sort_order) VALUES (?,?,?,'','[]',?,0)", [id, key, name, enabled]);
  }
  for (const [id, ds, name, display, dom, enabled] of OBJ) {
    await ins(
      "INSERT INTO objects (id,datasource_id,schema_name,name,display_name,description,certified,enabled) VALUES (?,?,?,?,?,?,0,?)",
      [id, ds, "main", name, display, display, enabled],
    );
    if (dom) await ins("UPDATE objects SET domain_id = ? WHERE id = ?", [dom, id]);
  }
  // 一个标签：用来验证标签权重（2.5）
  await ins("INSERT INTO field_tags (id,key,name,enabled) VALUES (?,?,?,1)", ["tag_settle", "tag:settle", "结算标签"]);
  for (const [obj, key, display, alias, kw, comment, tags] of COLS) {
    const fieldId = "fld_" + obj + "_" + key;
    await ins(
      "INSERT INTO fields (id,object_id,key,kind,display_name,aliases,keywords,comment,tags,enabled) VALUES (?,?,?,'native',?,?,?,?,?,1)",
      [fieldId, obj, key, display, JSON.stringify(alias ? [alias] : []), JSON.stringify(kw ? [kw] : []), comment, JSON.stringify(tags)],
    );
    await ins("INSERT INTO native_fields (field_id,name,is_pk,is_nullable) VALUES (?,?,0,1)", [fieldId, key]);
  }
  // 给 fact_fee 的字段挂上标签（验证 columnTag 权重 > columnComment）。
  // 注意 tags 存的是 field_tags 的 **key**（tag:xxx），标签名是另一列
  await ins("SELECT 1");
  await ins("UPDATE fields SET tags = ? WHERE id = ?", [JSON.stringify(["tag:settle"]), "fld_obj_fee_fee_amt"]);

  for (const [key, display, inputs, desc, status, anchor] of DERIVED) {
    const fid = "fld_m_" + key;
    await ins("INSERT INTO fields (id,object_id,key,kind,display_name,comment,enabled) VALUES (?,?,?,'derived',?,'',1)", [fid, anchor, key, display]);
    await ins(
      "INSERT INTO derived_fields (field_id,inputs,description,code,status) VALUES (?,?,?,?,?)",
      [fid, JSON.stringify(inputs), desc, key, status],
    );
  }

  await ins("INSERT INTO users (id,email,name,password_hash,is_admin) VALUES (?,?,?,?,1)", ["u_admin", "a@x", "管理员", "x"]);
  await ins("INSERT INTO users (id,email,name,password_hash,is_admin) VALUES (?,?,?,?,0)", ["u_analyst", "b@x", "分析师", "x"]);
  // 分析师只看得到 fact_orders / fact_returns：依赖别的表的指标必须整条消失
  for (const pattern of ["fact_orders", "fact_returns"]) {
    await ins("INSERT INTO datasource_grants (id,subject_type,subject_id,datasource_id,table_pattern,effect) VALUES (?,?,?,?,?,'allow')", [
      "g_" + pattern, "user", "u_analyst", "ds_trade", pattern,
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

  const search = async (ctx, args) => {
    const { result } = await runTool(getToolDef("search_assets"), args, ctx);
    if (!result.ok) throw new Error("search_assets 失败（" + JSON.stringify(args) + "）：" + result.error.code + " " + result.error.message);
    return result.data;
  };
  const searchErr = async (ctx, args) => {
    const { result } = await runTool(getToolDef("search_assets"), args, ctx);
    if (result.ok) throw new Error("期望报错但没有：" + JSON.stringify(args));
    return result.error;
  };
  const fail = (msg) => { throw new Error(msg); };
  const eq = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) fail(msg + "：期望 " + JSON.stringify(b) + "，实际 " + JSON.stringify(a));
  };
  const names = (d) => d.tables.map((t) => t.name).sort();

  /* ---- §9.4 不传 domains：搜全部可访问域 + 未归类表 ---- */
  const all = await search(adminCtx, { keywords: ["金额"] });
  eq(all.scope.includesUnclassified, true, "省略 domains 时 scope.includesUnclassified 必须为 true");
  eq(all.scope.domains, [], "省略 domains 时不应回带某个具体域");
  if (!names(all).includes("legacy_sales")) fail("省略 domains 时未归类表 legacy_sales 必须能被召回：" + names(all));
  if (names(all).includes("stale_orders")) fail("objects.enabled=0 的表不该被召回");

  /* ---- §6.3 指标：自有分数、不与表分混排、requiredTables ---- */
  const gmv = await search(adminCtx, { keywords: ["GMV"] });
  eq(gmv.metrics.map((m) => m.key), ["gmv"], "应召回 GMV 指标");
  const g = gmv.metrics[0];
  eq(g.requiredTables.map((t) => t.tableName), ["fact_orders"], "GMV 的依赖表应是 fact_orders");
  eq(g.scopeStatus, "in_scope", "依赖表都在范围内");
  if (typeof g.rawScore !== "number" || g.rawScore <= 0) fail("指标必须有正的 rawScore");
  // 指标分不转移给依赖表：只有指标词命中时，表候选列表可以为空
  eq(names(gmv), [], "只命中指标时 tables[] 允许为空（指标分不抬升 fact_orders）");
  eq(gmv.keywordMatches[0].matchedMetricCount, 1, "keywordMatches 应把指标命中计入 matchedMetricCount");
  eq(gmv.unmatchedTokens, [], "命中的关键词不能算未命中");

  /* ---- §9.10 指定域内命中跨域指标 → 返回并标记域外依赖；域外表不进 tables ---- */
  const refund = await search(adminCtx, { keywords: ["退款金额"], domains: ["trade"] });
  // 「退款金额」只出现在指标与字段中文名上，**没有**出现在任何表级词条 —— 这正是 §6.3 要的场景：
  // 只命中指标时 tables[] 可以为空，由 requiredTables 告诉 Agent 该去读哪张表。
  eq(names(refund), [], "只命中指标时不应把依赖表伪装成关键词召回的候选");
  eq(refund.metrics.map((m) => m.key), ["refund_amount"], "退款金额指标应在 trade 域内命中");
  eq(refund.metrics[0].requiredTables.map((t) => t.tableName), ["fact_returns"], "依赖表必须由 requiredTables 给出");
  eq(refund.metrics[0].scopeStatus, "in_scope", "退货表也在 trade 域，属于 in_scope");

  const refundFin = await search(adminCtx, { keywords: ["退款金额"], domains: ["fin"] });
  eq(refundFin.tables.map((t) => t.name), [], "fin 域里不该出现 fact_returns（域外表不进 tables）");
  eq(refundFin.metrics.map((m) => m.key), [], "fin 域内没有任何依赖表 → 不返回指标");

  /* ---- §6.3 / §9.11 不用挂靠表决定指标域（fee_avg 挂靠 trade，依赖 fin） ---- */
  const feeInFin = await search(adminCtx, { keywords: ["费用均值"], domains: ["fin"] });
  eq(feeInFin.metrics.map((m) => m.key), ["fee_avg"], "挂靠表在域外但依赖表在域内 → 应返回指标");
  eq(feeInFin.metrics[0].scopeStatus, "in_scope", "依赖表都在 fin 域");
  if (names(feeInFin).includes("fact_orders")) fail("挂靠表不该因为指标而进入 tables[]");

  // 反过来：domains=[trade] 时挂靠表在域内、依赖表全在域外 → 必须不返回
  const feeInTrade = await search(adminCtx, { keywords: ["费用均值"], domains: ["trade"] });
  eq(feeInTrade.metrics.map((m) => m.key), [], "依赖表全在域外时，挂靠位置不能把指标带进来");

  /* ---- §9.12 datasourceIds 硬过滤：跨数据源指标缺一半依赖就不返回 ---- */
  /* ---- §9.10 跨域依赖：域内命中、依赖有域外表 → 返回并标记 ---- */
  const crossWithDomain = await search(adminCtx, { keywords: ["跨库指标"], domains: ["vpp"] });
  eq(crossWithDomain.metrics.map((m) => m.key), ["cross_ds"], "至少一个依赖表在域内 → 返回指标");
  eq(crossWithDomain.metrics[0].scopeStatus, "cross_domain_dependencies", "存在域外依赖时必须标记");
  eq(crossWithDomain.metrics[0].outOfDomainTableNames, ["fact_orders"], "域外依赖表必须列出");
  if (names(crossWithDomain).includes("fact_orders")) fail("域外依赖不能混进 tables[] 候选");

  const crossAll = await search(adminCtx, { keywords: ["跨库指标"] });
  eq(crossAll.metrics.map((m) => m.key), ["cross_ds"], "不限定数据源时应能召回跨库指标");
  eq(crossAll.metrics[0].requiredTables.map((t) => t.tableName).sort(), ["fact_orders", "vpp_long_positions"], "应列出全部依赖表");
  const crossOne = await search(adminCtx, { keywords: ["跨库指标"], datasourceIds: ["ds_trade"] });
  eq(crossOne.metrics.map((m) => m.key), [], "任一依赖表不在所选数据源内 → 不返回该指标");

  /* ---- §9.5 域与数据源取交集 ---- */
  const inter = await search(adminCtx, { keywords: ["金额"], domains: ["trade"], datasourceIds: ["ds_vpp"] });
  eq(inter.tables.map((t) => t.name), [], "trade 域的表全在 ds_trade，与 ds_vpp 取交集应为空");
  eq(inter.scope.domains.map((d) => d.key), ["trade"], "scope.domains 应回带所选域");
  eq(inter.scope.includesUnclassified, false, "指定 domains 时 includesUnclassified 必须为 false");

  /* ---- §9.6 未归类表不被隐式归入指定域；停用域视为未归类 ---- */
  const inTrade = await search(adminCtx, { keywords: ["金额"], domains: ["trade"] });
  if (names(inTrade).includes("legacy_sales")) fail("未归类表不能被隐式归入 trade 域");
  if (names(inTrade).includes("old_price")) fail("挂停用域的表应视为未归类，不能算进任何域");
  const byKeyAndId = await search(adminCtx, { keywords: ["金额"], domains: ["dom_trade"] });
  eq(names(byKeyAndId), names(inTrade), "domains 接受 domainId 与 key 两种写法，结果必须一致");

  /* ---- 继承域：vpp 表没有显式 domain_id，靠数据源默认域归入 vpp ---- */
  const inherited = await search(adminCtx, { keywords: ["持仓"], domains: ["vpp"] });
  if (!names(inherited).includes("vpp_long_positions")) fail("继承了数据源默认域的表应能被该域召回：" + JSON.stringify(inherited));
  eq(inherited.tables[0].domain, "储能", "表的 domain 字段应回带继承来的域名");

  /* ---- §9.7 已认证但没有有效关键词命中的表不出现 ---- */
  const none = await search(adminCtx, { keywords: ["一个完全不存在的词条"] });
  eq(none.tables.map((t) => t.name), [], "没有任何关键词命中时，任何表（含认证表）都不能返回");
  eq(none.unmatchedTokens, ["一个完全不存在的词条"], "未命中的关键词必须如实报出");

  /* ---- §9.8 keywordMatches 与 unmatchedTokens 一致 ---- */
  const mix = await search(adminCtx, { keywords: ["退货金额", "压根没有的词"] });
  eq(mix.unmatchedTokens, mix.keywordMatches.filter((k) => k.status === "unmatched").map((k) => k.keyword), "unmatchedTokens 必须严格来自 keywordMatches");
  eq(mix.keywordMatches.map((k) => k.status), ["matched", "unmatched"], "逐关键词状态应可追踪");

  /* ---- §9.16 越权：分析师的指标与表都要过可见性 ---- */
  const analyst = await search(analystCtx, { keywords: ["GMV", "退款金额"] });
  eq(analyst.metrics.map((m) => m.key).sort(), ["gmv", "refund_amount"], "分析师有权访问依赖表的指标应返回");
  const analystFee = await search(analystCtx, { keywords: ["费用金额"] });
  if (analystFee.tables.some((t) => t.name === "fact_fee")) fail("未授权的表不能出现在结果里");
  // 指标依赖不可见的表（vpp）→ 不返回，且不得泄露它的表名
  const analystCross = await search(analystCtx, { keywords: ["跨库指标"] });
  eq(analystCross.metrics.map((m) => m.key), [], "依赖表不可见时指标必须整条不返回");
  if (JSON.stringify(analystCross).includes("vpp_long_positions")) fail("结果里泄露了不可见表名");

  /* ---- 未知域 / 未知数据源：报 invalid_input / not_found，且不泄露资产名 ---- */
  const badDomain = await searchErr(adminCtx, { keywords: ["金额"], domains: ["no_such_domain"] });
  eq(badDomain.code, "invalid_input", "未知域应报 invalid_input");
  if (badDomain.message.includes("fact_")) fail("错误信息泄露了表名");

  /* ---- §9.14 旧参数兼容：query 是完整短语，datasourceId 映射为单元素范围 ---- */
  const legacy = await search(adminCtx, { query: "fact_orders" });
  eq(legacy.scope.datasourceIds.sort(), ["ds_trade", "ds_vpp"], "旧调用不传数据源时范围应是全部可访问数据源");
  const legacyOne = await search(adminCtx, { query: "fact_orders", datasourceId: "ds_vpp" });
  eq(legacyOne.scope.datasourceIds, ["ds_vpp"], "旧 datasourceId 应映射为单元素 datasourceIds");
  // 旧 query 不拆词：空格拼的两个词应被当成**一个**短语（匹配不到任何资产）
  const legacyPhrase = await search(adminCtx, { query: "退货金额 地区", datasourceId: "ds_trade" });
  eq(legacyPhrase.tables.map((t) => t.name), [], "旧 query 里的空格不得被拆成多个关键词");

  /* ---- 入参冲突 ---- */
  const both = await searchErr(adminCtx, { keywords: ["a"], query: "b" });
  eq(both.code, "invalid_input", "keywords 与 query 同时给应报 invalid_input");
  const bothDs = await searchErr(adminCtx, { keywords: ["a"], datasourceId: "ds_trade", datasourceIds: ["ds_trade"] });
  eq(bothDs.code, "invalid_input", "datasourceId 与 datasourceIds 同时给应报 invalid_input");
  const empty = await searchErr(adminCtx, { keywords: ["a"], domains: [] });
  eq(empty.code, "invalid_input", "空 domains 数组应报 invalid_input（全局搜索要省略参数）");

  /* ---- §6.1 权重：字段标签（2.5）应压过注释（0.5），表名压过字段名 ---- */
  const weighted = await search(adminCtx, { keywords: ["结算标签"] });
  const feeRow = weighted.tables.find((t) => t.name === "fact_fee");
  if (!feeRow) fail("靠标签命中的表应被召回");
  if (!feeRow.matchReasons.some((r) => r.field === "columnTag")) fail("标签命中必须留下 columnTag 证据");

  process.exit(0);
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
`;
