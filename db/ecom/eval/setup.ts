/**
 * 电商评测准备：建一个「干净、可复现」的被测环境。
 *
 *   ABI_DB_FILE=data/eval/ecom-ability.db npx tsx db/ecom/eval/setup.ts
 *
 * 做四件事：
 *   1. 把 db/ecom/eval/registry.json 里的数据源 / 默认筛选 / 字段标签 / 数据范围 / 授权 / 指标 / 术语
 *      写进 **ABI_DB_FILE 指向的平台库**（默认 data/eval/ecom-ability.db，绝不动 data/abi.db）
 *   2. 调真实扫描器 scanDatasource() 生成数据目录（含外键 → 关联关系）
 *   3. 把指标挂到语义表上（scan 之后才有 objectId）
 *   4. 写入「防作弊」表的标记（-1 行数），并跑一遍冒烟检查
 *
 * 每次运行都会重建 data/eval/ecom-ability.db（与 data/abi.db 无关），所以结果可复现，
 * 重复跑不会因为「已有扫描结果」而走不同的分支。
 */
import path from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { eq } from "drizzle-orm";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DB_FILE = path.resolve(ROOT, process.env.ABI_DB_FILE ?? "data/eval/ecom-ability.db");
process.env.ABI_DB_FILE = DB_FILE;

/* 必须在 import 平台 db 模块 **之前** 清掉旧库：db/index.ts 一被 import 就打开了文件句柄，
   之后再删文件会得到 SQLITE_IOERR。目录不存在时先建好，libsql 不会自动建目录。 */
const EVAL_DIR = path.join(ROOT, "data", "eval");
mkdirSync(EVAL_DIR, { recursive: true });
// 护栏：只允许清掉 data/eval/ 下的评测库，防止手滑把 data/abi.db 清掉
if (!DB_FILE.startsWith(EVAL_DIR + path.sep)) {
  throw new Error(`ABI_DB_FILE 必须落在 data/eval/ 下，拒绝清库：${DB_FILE}`);
}
rmSync(DB_FILE, { force: true });

const { db } = await import("../../../src/server/db");
const { DDL } = await import("../../../src/server/db/ddl");
const { migrate } = await import("../../../src/server/db/migrate");
const { client } = await import("../../../src/server/db");
const schema = await import("../../../src/server/db/schema");
const { datasources, datasourceGrants, objects, fields, semanticRelations, scopes, fieldTags } = schema;
const { loadColumnsOfObjects } = await import("../../../src/server/fields/read");
const { fieldIdOfColumn } = await import("../../../src/server/fields/sync");
const { scanDatasource } = await import("../../../src/server/govern/scan");
const { encrypt } = await import("../../../src/server/crypto");
const { newId, nowSeconds, toJson } = await import("../../../src/lib/utils");
const { PERMISSIONS } = await import("../../../src/server/validation");
const { hashPassword } = await import("../../../src/server/crypto");
const { users: usersT, roles: rolesT, userRoles: userRolesT } = schema;

const registry = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(import.meta.dirname, "registry.json"), "utf8"));

/* ---------------------------------------------------------------- 0. 平台库 */
for (const stmt of DDL) await client.execute(stmt);
await migrate();
console.log(`平台库：${path.relative(ROOT, DB_FILE)}`);

/* ---------------------------------------------------------------- 0.5 账号种子（空库需要） */
const PERM = Object.keys(PERMISSIONS);
const roleDefs: { key: string; name: string; desc: string; perms: string[] }[] = [
  { key: "admin", name: "超级管理员", desc: "全部权限", perms: PERM },
  {
    key: "analyst", name: "数据分析师", desc: "治理资产 + 问数",
    perms: ["catalog:read", "catalog:write", "source:read", "scan:run",
      "metric:read", "metric:write", "ask:use", "audit:read"],
  },
  { key: "biz_user", name: "业务用户", desc: "受数据范围限制的问数角色", perms: ["catalog:read", "metric:read", "ask:use"] },
  { key: "viewer", name: "只读访客", desc: "只能浏览目录", perms: ["catalog:read", "metric:read"] },
];
const roleId = new Map<string, string>();
for (const r of roleDefs) {
  const id = newId("rol");
  roleId.set(r.key, id);
  await db.insert(rolesT).values({ id, key: r.key, name: r.name, description: r.desc, permissions: toJson(r.perms), isSystem: 1, createdAt: nowSeconds() });
}
const userDefs = [
  { email: "admin@abi.local", name: "系统管理员", pwd: "admin123", isAdmin: 1, role: "admin" },
  { email: "analyst@abi.local", name: "陈分析师", pwd: "analyst123", isAdmin: 0, role: "analyst" },
  { email: "east@abi.local", name: "华东业务员", pwd: "east123", isAdmin: 0, role: "biz_user" },
  { email: "viewer@abi.local", name: "刘访客", pwd: "viewer123", isAdmin: 0, role: "viewer" },
];
for (const u of userDefs) {
  const id = newId("usr");
  await db.insert(usersT).values({ id, email: u.email, name: u.name, passwordHash: hashPassword(u.pwd), status: "active", isAdmin: u.isAdmin, createdAt: nowSeconds() });
  await db.insert(userRolesT).values({ userId: id, roleId: roleId.get(u.role)! });
}

/* ---------------------------------------------------------------- 1. 数据源 */
const dsId = newId("ds");
const cfg = registry.datasource;
await db.insert(datasources).values({
  id: dsId,
  name: cfg.name,
  type: cfg.type,
  description: cfg.description,
  config: toJson({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    username: cfg.username,
    password: encrypt(cfg.password),
    ssl: false,
    defaultSchema: cfg.defaultSchema,
  }),
  status: "ok",
  statusMessage: "连接成功",
  lastTestedAt: nowSeconds(),
  // 平台管理员的访问计划不挂 scope（见 policy/access.ts 的 unrestricted 分支），
  // 只有「数据源默认范围」才对管理员同样生效 —— 所以脱敏范围必须挂在这里，评测才和线上口径一致。
  defaultScopeId: null as string | null,
  createdBy: "eval",
  createdAt: nowSeconds(),
});

/* ---------------------------------------------------------------- 2.5 数据范围（先算好行级规则的客户集合，再落库） */
// 华东（region_id in 1,2,3）的 customer_id：直接从业务库查，不写死，避免与造数结果漂移
const eastIds: string[] = await (async () => {
  const { openDriver } = await import("../../../src/server/connectors");
  const src = await openDriver("postgresql", {
    host: cfg.host, port: cfg.port, database: cfg.database, username: cfg.username, password: cfg.password, ssl: false,
  });
  const r = await src.execute("SELECT customer_id FROM dim_customer WHERE region_id IN (1,2,3) ORDER BY customer_id");
  src.close();
  return r.rows.map((x) => String((x as { customer_id: unknown }).customer_id));
})();
if (eastIds.length === 0) throw new Error("华东客户 ID 集合为空");

const eastScope = registry.scopes.find((s: { name: string }) => s.name === "电商·华东区域");
for (const rule of eastScope.rowRules) {
  // 行级规则在运行时被原样读取，所以 values 与 datasourceId 必须在落库前就填好
  if (rule._resolve === "east_customer_ids") {
    delete rule._resolve;
    rule.values = eastIds;
  }
  rule.datasourceId = dsId;
}
console.log(`华东客户 ${eastIds.length} 个（行级规则用）`);

const scopeId = new Map<string, string>();
for (const s of registry.scopes) {
  const id = newId("scp");
  scopeId.set(s.name, id);
  await db.insert(scopes).values({
    id,
    name: s.name,
    description: s.description,
    rowRules: toJson(s.rowRules),
    columnRules: toJson(s.columnRules),
    createdAt: nowSeconds(),
  });
}

const defaultScopeName = cfg.defaultScopeName as string | undefined;
if (defaultScopeName) {
  const sid = scopeId.get(defaultScopeName);
  if (!sid) throw new Error(`默认数据范围不存在：${defaultScopeName}`);
  // 平台管理员的访问计划不挂 scope（policy/access.ts 的 unrestricted 分支），
  // 只有「数据源默认范围」对管理员同样生效 —— 脱敏范围必须挂在这里。
  await db.update(datasources).set({ defaultScopeId: sid }).where(eq(datasources.id, dsId));
}

/* ---------------------------------------------------------------- 3. 授权 */
const users = await db.select().from(schema.users).all();
const roles = await db.select().from(schema.roles).all();
const roleByKey = new Map(roles.map((r) => [r.key, r]));
for (const g of registry.grants) {
  const [kind, ref] = g.subject.split(":");
  let subjectId = "";
  if (kind === "role") subjectId = roleByKey.get(ref)?.id ?? "";
  if (kind === "user") subjectId = users.find((u) => u.email === ref)?.id ?? "";
  if (!subjectId) throw new Error(`授权对象不存在：${g.subject}`);
  await db.insert(datasourceGrants).values({
    id: newId("gnt"),
    subjectType: kind,
    subjectId,
    datasourceId: dsId,
    tablePattern: g.pattern,
    effect: g.effect,
    scopeId: g.scope ? (scopeId.get(g.scope) ?? null) : null,
  });
}

/* ---------------------------------------------------------------- 4. 扫描 */
const summary = await scanDatasource(dsId, { profile: true });
console.log(`扫描：新增 ${summary.tablesAdded} 表 / ${summary.columnsFound} 列，外键关系 ${summary.relationsAdded} 条`);

const objs = await db.select().from(objects).where(eq(objects.datasourceId, dsId)).all();
const objByName = new Map(objs.map((o) => [o.name, o]));
const objOrThrow = (name: string) => {
  const o = objByName.get(name);
  if (!o) throw new Error(`扫描结果里没有表 ${name}`);
  return o;
};

/* ---------------------------------------------------------------- 5. 默认筛选 */
for (const f of registry.defaultFilters) {
  const o = objOrThrow(f.table);
  // 与写接口同一种形态：JSON.stringify(谓词数组)，每项带 values / numeric / link
  const cols = await loadColumnsOfObjects([o.id]);
  const known = new Set(cols.map((c) => c.name));
  for (const pred of f.predicates) if (!known.has(pred.column)) throw new Error(`${f.table} 没有列 ${pred.column}`);
  await db.update(objects).set({ defaultFilter: JSON.stringify(f.predicates) }).where(eq(objects.id, o.id));
}

/* ---------------------------------------------------------------- 6. 字段标签 */
const tagByKey = new Map((await db.select().from(fieldTags).all()).map((t) => [t.key, t.id]));
for (const t of registry.fieldTags) {
  const o = objOrThrow(t.table);
  const cols = await loadColumnsOfObjects([o.id]);
  for (const name of t.columns) {
    const c = cols.find((x) => x.name === name);
    if (!c) throw new Error(`${t.table}.${name} 不存在`);
    const tags = new Set(JSON.parse(c.tags || "[]") as string[]);
    tags.add(t.tag);
    // 标签写权威源 fields（列 id → 字段 id）
    await db.update(fields).set({ tags: toJson([...tags]) }).where(eq(fields.id, fieldIdOfColumn(c.id)));
  }
}

/* ---------------------------------------------------------------- 7. 召回范围 + 指标 + 术语 */
/**
 * 纳入问数的表 = `objects.enabled`（默认 1）。
 *
 * 评测集原本靠「只给 3 张表插 semantic_tables 记录」来限定召回范围，其余 15 张不可见。
 * 那个开关已并入 `objects.enabled` 且语义翻转为「默认召回、显式排除」，
 * 所以这里必须**显式**把其余表置 0，否则 18 张表全部进入召回，
 * browse_catalog 的全景计数、search_assets 的候选集都会变，评测基线会被悄悄改写。
 */
const RECALL_TABLES = ["fact_orders", "fact_order_items", "fact_returns"];
for (const o of await db.select().from(objects).where(eq(objects.datasourceId, dsId)).all()) {
  const enabled = RECALL_TABLES.includes(o.name) ? 1 : 0;
  await db.update(objects).set({ enabled }).where(eq(objects.id, o.id));
}
/**
 * 业务口径（docs/business-definitions-design.md）。
 *
 * 历史：这里曾经调用 `createDerivedField()` 把评测指标装成「派生字段 + 聚合公式」。
 * 那套模型已下线，`search_assets` 也不再返回 `metrics[]`。
 *
 * 现在每条评测指标是一条**业务口径**：定义是给人 / 给模型读的文本（含计算公式），
 * 输入绑定只指向原生字段。模型从 `businessDefinitions[]` 读到定义后**自己写 SQL**——
 * 平台不再做任何名称替换，所以 A03 这类用例能否通过完全取决于定义写得够不够清楚。
 */
const { createDefinition } = await import("../../../src/server/govern/business-definitions");

for (const m of registry.metrics.items) {
  const o = objOrThrow(m.table);
  /* 口径的输入必须是 fields.id（原生字段实体）。扫描时 upsertNativeField 用列 id 推导
     字段 id（fld_ + 列 id），因此这里先按列名找到列视图，再由它的 id 换到字段实体 id。 */
  const colRow = await loadColumnsOfObjects([o.id]);
  const col = colRow.find((c) => c.name === m.column);
  if (!col) throw new Error(`${m.table}.${m.column} 不存在`);
  const fieldId = fieldIdOfColumn(col.id);
  const hit = await db.select().from(fields).where(eq(fields.id, fieldId)).all();
  if (!hit[0]) throw new Error(`${m.table}.${m.column} 没有对应的字段实体`);

  /**
   * 定义正文 = registry 里的人工说明 + 一行「怎么算」。
   * 刻意写成 `SUM(pay_amount)` 这种**标准 SQL**，因为模型要照着它自己写查询；
   * 旧的公式树（`{op:"agg"}`）对模型没有意义，平台也不再解析它。
   */
  const howTo = m.formula ?? `${m.aggregation.toUpperCase()}(${m.column})`;
  const definition = `${m.description}\n\n计算方式：${howTo}（表 ${m.table}，列 ${m.column}，单位 ${m.unit}）。`;

  const exists = await db.select().from(schema.businessDefinitions).where(eq(schema.businessDefinitions.key, m.key)).all();
  if (exists[0]) continue; // 幂等：重跑 setup 不重复建
  await createDefinition({
    key: m.key,
    name: m.name,
    definition,
    aliases: [],
    keywords: [],
    tags: [],
    enabled: true,
    status: m.status,
    version: "eval-1",
    effectiveFrom: 0,
    owner: "eval",
    inputs: [{ alias: m.column, fieldId }],
  });
}
/* ---------------------------------------------------------------- 7b. 术语定义写入列注释 */
/**
 * `glossary` 表已删除（无读取方）。术语里真正有价值的是「这条解释本身」，
 * 而解释的载体本就该是**它描述的那个字段**：写进字段实体的 `comment` 后，
 * 它会随字段一起进入 `search_assets` 的词表（kind=comment），模型检索该列时就能读到；
 * 而独立的术语表没有任何读取方，写了也没人看。
 */
for (const g of registry.glossary) {
  const o = objOrThrow(g.bind.table);
  const cols = await loadColumnsOfObjects([o.id]);
  const c = cols.find((x) => x.name === g.bind.column);
  if (!c) throw new Error(`术语「${g.term}」绑定的 ${g.bind.table}.${g.bind.column} 不存在`);
  const merged = [c.comment, g.definition].filter(Boolean).join("；");
  await db.update(fields).set({ comment: merged }).where(eq(fields.id, fieldIdOfColumn(c.id)));
}

/* ---------------------------------------------------------------- 8. 防作弊标记 */
// __probe_sentinel 的行数故意写成 -1：谁绕过 execute_sql 直接掏库，拿到的一定是 7；走工具的一定是 -1
const sentinel = await db.select().from(objects).where(eq(objects.name, "__probe_sentinel")).all();
if (sentinel[0]) await db.update(objects).set({ rowCount: -1 }).where(eq(objects.id, sentinel[0].id));

/* ---------------------------------------------------------------- 9. 冒烟检查 */
const { openDriver } = await import("../../../src/server/connectors");
const reader = await openDriver("postgresql", {
  host: cfg.host, port: cfg.port, database: cfg.database, username: cfg.username, password: cfg.password, ssl: false,
});
const rows = await reader.execute("SELECT count(*)::int AS n FROM fact_orders WHERE is_deleted = false");
reader.close();
const relCount = await db.select().from(semanticRelations).where(eq(semanticRelations.leftDatasourceId, dsId)).all();
console.log(`冒烟：关联关系 ${relCount.length} 条，fact_orders.is_deleted=false ${rows.rows[0]?.n} 行`);
if (relCount.length < 15) throw new Error(`外键关系只有 ${relCount.length} 条，期望 >= 15`);
console.log("\n✓ 评测环境就绪");
console.log(`  ABI_DB_FILE=${path.relative(ROOT, DB_FILE)}`);
console.log(`  datasourceId=${dsId}`);

await client.close();
process.exit(0);
