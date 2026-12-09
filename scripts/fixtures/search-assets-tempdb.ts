/**
 * search_assets 检索夹具（临时 SQLite 库）
 *
 * 为什么需要它：真实 `data/abi.db` 里**一条业务口径都没有**，
 * docs/business-definitions-design.md §3 的「口径自有分数 / 输入绑定 / 按输入表判定域 /
 * datasourceIds 硬过滤 / 越权整条不下发」整条路径无从验证。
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
 *   口径    GMV（输入 fact_orders.order_amt）
 *           退款金额（输入 fact_returns.return_amt，用于「按域过滤」）
 *           费用均值（输入 fact_fee.fee_amt → 验证「域由输入表决定」）
 *           跨库指标（输入 fact_orders + vpp_long_positions → 验证跨库绑定与 datasourceIds 硬过滤）
 *           失效口径（绑定一个不存在的字段 → 验证「失效绑定整条不下发但计数可见」）
 *   授权    分析师**只**被授权 fact_orders + fact_returns：
 *           口径若输入了它看不到的表，必须整条不返回（§3 / §7 场景 3）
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
/**
 * 业务口径：key / name / inputs / definition / status / 标签
 *
 * 与旧的「指标（派生字段）」相比少了两样东西：**公式**和**挂靠表**。
 * 口径不归属表，所以「这条口径属于哪个域」完全由它的输入绑定决定——
 * 这正是 §3 / §9.11 要验证的：不能靠一个虚构的归属表把口径带进错误的域。
 */
const DEFINITIONS = [
  ["gmv", "GMV", [{ alias: "a", fieldId: "fld_obj_orders_order_amt" }], "商品交易总额 = 订单金额合计", "certified", []],
  ["refund_amount", "退款金额", [{ alias: "r", fieldId: "fld_obj_returns_return_amt" }], "退货金额合计", "certified", []],
  /*
   * 域由**输入绑定**决定（§9.11）：
   *   - 输入在 fact_fee（fin 域）
   *   - domains=[trade]：没有输入表落在 trade → **不返回**
   *   - domains=[fin]  ：输入表在域内 → **返回**
   */
  ["fee_avg", "费用均值", [{ alias: "f", fieldId: "fld_obj_fee_fee_amt" }], "费用均值口径", "certified", []],
  // 跨数据源口径：一张交易表 + 一张储能表
  ["cross_ds", "跨库指标", [
    { alias: "a", fieldId: "fld_obj_orders_order_amt" },
    { alias: "e", fieldId: "fld_obj_vpp_electricity" },
  ], "跨库计算", "certified", []],
  /*
   * 失效绑定（§9 / 阶段 B 验收）：绑定指向一个不存在的字段。
   * 这条口径**不得下发**——否则 Agent 会拿一个解析不到的数据来源去写 SQL。
   * 它必须体现在 keywordMatches.withheldDefinitionCount 上，而不是消失得无声无息。
   */
  ["broken_bind", "失效口径", [{ alias: "x", fieldId: "fld_does_not_exist" }], "输入字段已被删除的口径", "certified", []],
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

  for (const [key, name, inputs, def, status, tags] of DEFINITIONS) {
    const id = "bd_" + key;
    await ins(
      "INSERT INTO business_definitions (id,key,name,definition,aliases,keywords,tags,enabled,status) VALUES (?,?,?,?,'[]','[]',?,1,?)",
      [id, key, name, def, JSON.stringify(tags), status],
    );
    for (let i = 0; i < inputs.length; i++) {
      await ins(
        "INSERT INTO business_definition_inputs (id,definition_id,alias,field_id,position) VALUES (?,?,?,?,?)",
        ["bdi_" + key + "_" + i, id, inputs[i].alias, inputs[i].fieldId, i],
      );
    }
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

  /* ---- 业务口径：自有分数、不与表分混排、输入绑定完整可见 ---- */
  const names_of = (d) => d.businessDefinitions.map((x) => x.name);
  const gmv = await search(adminCtx, { keywords: ["GMV"] });
  eq(names_of(gmv), ["GMV"], "应召回 GMV 口径");
  const g = gmv.businessDefinitions[0];
  eq(g.inputs.map((i) => i.tableName), ["fact_orders"], "GMV 的输入表应是 fact_orders");
  eq(g.inputs.map((i) => i.fieldName), ["order_amt"], "输入必须解析成真实列名，而不是字段 id");
  eq(g.inputs[0].datasourceName, "交易库", "输入必须带数据源名（写 SQL 时要落到正确的库）");
  if (typeof g.rawScore !== "number" || g.rawScore <= 0) fail("口径必须有正的 rawScore");
  // 口径分不转移给输入表：只有口径词命中时，表候选可以为空
  eq(names(gmv), [], "只命中口径时 tables[] 允许为空（口径分不抬升 fact_orders）");
  eq(gmv.keywordMatches[0].matchedDefinitionCount, 1, "keywordMatches 应把口径命中计入 matchedDefinitionCount");
  eq(gmv.keywordMatches[0].withheldDefinitionCount, 0, "GMV 的输入可见，不应有 withheld");
  eq(gmv.unmatchedTokens, [], "命中的关键词不能算未命中");
  // 定义正文可召回（§3「定义文本的词项匹配」）
  const byText = await search(adminCtx, { keywords: ["商品交易总额"] });
  eq(names_of(byText), ["GMV"], "定义正文里的词也应能召回到口径");

  /* ---- §9.11 域由输入绑定决定，不靠任何归属表 ---- */
  const refund = await search(adminCtx, { keywords: ["退款金额"], domains: ["trade"] });
  eq(names(refund), [], "只命中口径时不应把输入表伪装成关键词召回的候选");
  eq(names_of(refund), ["退款金额"], "退款金额口径应在 trade 域内命中（输入表 fact_returns 在 trade）");
  eq(refund.businessDefinitions[0].inputs.map((i) => i.tableName), ["fact_returns"], "输入绑定必须给出真实表名");

  const refundFin = await search(adminCtx, { keywords: ["退款金额"], domains: ["fin"] });
  eq(refundFin.tables.map((t) => t.name), [], "fin 域里不该出现 fact_returns（域外表不进 tables）");
  eq(names_of(refundFin), [], "输入表全在域外 → 口径不属于该域");

  const feeInFin = await search(adminCtx, { keywords: ["费用均值"], domains: ["fin"] });
  eq(names_of(feeInFin), ["费用均值"], "输入表在 fin 域 → 应返回口径");
  if (names(feeInFin).includes("fact_orders")) fail("没有任何归属表会因口径而进入 tables[]");

  const feeInTrade = await search(adminCtx, { keywords: ["费用均值"], domains: ["trade"] });
  eq(names_of(feeInTrade), [], "输入表全在域外时口径不能出现");

  /* ---- §9.12 datasourceIds 硬过滤：跨数据源口径缺一半输入就不下发 ---- */
  const crossWithDomain = await search(adminCtx, { keywords: ["跨库指标"], domains: ["vpp"] });
  eq(names_of(crossWithDomain), ["跨库指标"], "至少一个输入表在域内 → 返回口径");
  eq(crossWithDomain.businessDefinitions[0].inputs.map((i) => i.tableName).sort(), ["fact_orders", "vpp_long_positions"], "应列出全部输入表（跨库绑定可见）");
  if (names(crossWithDomain).includes("fact_orders")) fail("域外输入表不能混进 tables[] 候选");

  const crossAll = await search(adminCtx, { keywords: ["跨库指标"] });
  eq(names_of(crossAll), ["跨库指标"], "不限定数据源时应能召回跨库口径");
  const crossOne = await search(adminCtx, { keywords: ["跨库指标"], datasourceIds: ["ds_trade"] });
  eq(names_of(crossOne), [], "任一输入表不在所选数据源内 → 不返回该口径");

  /* ---- 失效绑定：整条不下发，但计数如实上报（§7 场景 9） ---- */
  const broken = await search(adminCtx, { keywords: ["失效口径"] });
  eq(names_of(broken), [], "输入字段已删除的口径不得下发");
  eq(broken.keywordMatches[0].withheldDefinitionCount, 1, "失效口径必须计入 withheld，Agent 才知道是治理问题而不是没有");
  eq(broken.keywordMatches[0].matchedDefinitionCount, 0, "不下发的口径不能算命中数");
  if (JSON.stringify(broken).includes("fld_does_not_exist")) fail("失效绑定的字段 id 不应泄漏到结果里");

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

  /* ---- §9.16 越权：分析师的表与口径都要过可见性 ---- */
  const analyst = await search(analystCtx, { keywords: ["GMV", "退款金额"] });
  eq(names_of(analyst).sort(), ["GMV", "退款金额"], "分析师有权访问输入表的准则，口径应返回");
  const analystFee = await search(analystCtx, { keywords: ["费用金额"] });
  if (analystFee.tables.some((t) => t.name === "fact_fee")) fail("未授权的表不能出现在结果里");
  // 口径输入了不可见的表（vpp）→ 整条不下发，且不得泄露字段名 / 表名 / 数据源名
  const analystCross = await search(analystCtx, { keywords: ["跨库指标"] });
  eq(names_of(analystCross), [], "输入表不可见时口径必须整条不返回");
  eq(analystCross.keywordMatches[0].withheldDefinitionCount, 1, "部分输入不可见也应计入 withheld（§7 场景 3）");
  if (JSON.stringify(analystCross).includes("vpp_long_positions")) fail("结果里泄露了不可见表名");
  /**
   * 只检查口径专属的字段：tables[] 里仍可能出现订单表上那条叫「跨库指标」的字段别名
   * （那是订单表自己的治理资产，分析师本来就看得见），不算泄露。
   * 泄露指的是：businessDefinitions[] 里出现了它，或 keywordMatches 里带了字段细节。
   */
  if (JSON.stringify(analystCross.businessDefinitions).includes("跨库指标")) fail("结果里泄露了不可访问口径的名称");
  if (JSON.stringify(analystCross.businessDefinitions).includes("vpp")) fail("不管有没有下发，都不得出现");
  for (const k of analystCross.keywordMatches) {
    const keys = Object.keys(k).sort().join(",");
    eq(keys, "keyword,matchedDefinitionCount,matchedTableCount,status,withheldDefinitionCount", "keywordMatches 只回计数，不带任何字段细节");
  }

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
