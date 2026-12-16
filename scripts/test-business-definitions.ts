/**
 * 业务口径（business_definitions）的单元测试
 *
 *   npx tsx scripts/test-business-definitions.ts
 *
 * 覆盖 docs/business-definitions-design.md 中**不依赖真实业务数据**的部分：
 *   - 校验：名称 / 定义必填、绑定只许原生字段、变量名唯一、key 不重复、标签须在词表内（阶段 B）
 *   - 失效与「不可作为可执行依据」的判定：字段删掉后绑定 stale，不静默改绑（§4 / §7 场景 9）
 *   - 检索路径的**端到端**部分（召回 / 权限过滤 / 跨库绑定）在 `scripts/fixtures/search-assets-tempdb.ts`，
 *     由 `scripts/test-tools.ts` 在临时库里跑——这里不重复造一份数据。
 *
 * 全程在测试库的独立 schema 里跑（需要 ABI_TEST_DB_URL / ABI_DB_URL），不碰真实平台库。
 */
import assert from "node:assert/strict";
const { setupTestSchema, cleanupTestSchema } = await import("./test-db");
const schema = await setupTestSchema("business_definitions");
const { client } = await import("../src/server/db");
const { ensureSchema } = await import("../src/server/db/ddl");
const {
  createDefinition,
  updateDefinition,
  patchDefinition,
  loadDefinition,
  loadRecallableDefinitions,
  deleteDefinition,
  isExecutable,
  unavailableReason,
  definitionsUsingField,
  loadFieldPicker,
  DefinitionValidationError,
} = await import("../src/server/govern/business-definitions");

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

const ins = (sql: string, args: unknown[] = []) => client.execute({ sql, args: args as never[] });

/** 最小数据集：两个数据源 / 三张表 / 若干原生字段 / 一个标签 */
await ensureSchema((sql) => client.execute(sql));
await ins("INSERT INTO datasources (id,name,type,status) VALUES (?,?,?,?)", ["ds_a", "交易库", "clickhouse", "ok"]);
await ins("INSERT INTO datasources (id,name,type,status) VALUES (?,?,?,?)", ["ds_b", "储能库", "clickhouse", "ok"]);
for (const [id, ds, name] of [
  ["obj_orders", "ds_a", "fact_orders"],
  ["obj_returns", "ds_a", "fact_returns"],
  ["obj_vpp", "ds_b", "vpp_positions"],
] as const) {
  await ins(
    "INSERT INTO objects (id,datasource_id,schema_name,name,display_name,description,certified,enabled) VALUES (?,?,?,?,?,?,0,1)",
    [id, ds, "main", name, name, ""],
  );
}
const NATIVE: [string, string, string, string][] = [
  // fieldId, objectId, 列名, 类型
  ["fld_amt", "obj_orders", "pay_amount", "decimal"],
  ["fld_cnt", "obj_orders", "order_id", "string"],
  ["fld_ret", "obj_returns", "return_amount", "decimal"],
  ["fld_elec", "obj_vpp", "electricity", "decimal"],
];
for (const [fieldId, objectId, name, type] of NATIVE) {
  await ins("INSERT INTO fields (id,object_id,key,kind,display_name,data_type,enabled) VALUES (?,?,?,'native',?,?,1)", [
    fieldId, objectId, name, name, type,
  ]);
  await ins("INSERT INTO native_fields (field_id,name,is_pk,is_nullable) VALUES (?,?,0,1)", [fieldId, name]);
}
await ins("INSERT INTO field_tags (id,key,name,enabled) VALUES (?,?,?,1)", ["tag_trade", "tag:trade", "交易标签"]);

const base = {
  key: "bidding_space",
  name: "竞价空间",
  definition: "竞价空间 = A + B，其中 A 为出清电量、B 为备用容量；调度口径，不含跨省。",
  aliases: ["竞价电量空间"],
  keywords: ["竞价"],
  tags: [] as string[],
  enabled: true,
  status: "certified" as const,
  version: "2026-Q4",
  effectiveFrom: 0,
  owner: "张三",
  inputs: [
    { alias: "A", fieldId: "fld_elec" },
    { alias: "B", fieldId: "fld_amt" },
  ],
};

console.log("\n[创建与读取]");

let bdId = "";
await test("核心配置齐备时可创建，输入绑定带上数据源 / 表 / 字段全路径", async () => {
  bdId = await createDefinition(base);
  const one = await loadDefinition(bdId);
  assert.ok(one);
  assert.equal(one.name, "竞价空间");
  assert.deepEqual(one.inputs.map((i) => i.alias), ["A", "B"], "变量顺序必须等于定义里的出现顺序");
  const a = one.inputs[0];
  assert.equal(a.tableName, "vpp_positions");
  assert.equal(a.fieldName, "electricity");
  assert.equal(a.datasourceName, "储能库", "跨库绑定必须解析出数据源名");
  assert.equal(one.inputs[1].datasourceName, "交易库");
  assert.equal(a.resolved, true);
  assert.equal(isExecutable(one), true);
  assert.equal(unavailableReason(one), "");
});

await test("版本 / 生效时间 / 维护人被保存（§9 版本与生效时间是本版字段）", async () => {
  const one = (await loadDefinition(bdId))!;
  assert.equal(one.version, "2026-Q4");
  assert.equal(one.owner, "张三");
  assert.equal(one.effectiveFrom, 0);
});

await test("输入绑定以 fieldId 为权威：显示名变化不影响绑定", async () => {
  await ins("UPDATE fields SET display_name = ? WHERE id = ?", ["出清电量（改名后）", "fld_elec"]);
  const one = (await loadDefinition(bdId))!;
  assert.equal(one.inputs[0].fieldId, "fld_elec", "改名后绑定仍指向同一个 fieldId");
  assert.equal(one.inputs[0].fieldDisplayName, "出清电量（改名后）", "展示名是现算的");
  await ins("UPDATE fields SET display_name = ? WHERE id = ?", ["electricity", "fld_elec"]);
});

console.log("\n[校验]");

const expectInvalid = async (patch: Record<string, unknown>, hint: string) => {
  await assert.rejects(
    () => createDefinition({ ...base, key: `k_${Math.random().toString(36).slice(2, 8)}`, ...patch } as never),
    (e: unknown) => e instanceof DefinitionValidationError && e.issues.some((i) => i.includes(hint)),
    `期望校验失败并提到「${hint}」`,
  );
};

await test("定义必填（业务口径的最小核心配置，§2.2）", async () => {
  await expectInvalid({ definition: "   " }, "业务定义不能为空");
});

await test("名称必填", async () => {
  await expectInvalid({ name: " " }, "名称不能为空");
});

await test("绑定只允许原生字段：指向不存在的字段被拒", async () => {
  await expectInvalid({ inputs: [{ alias: "A", fieldId: "fld_nope" }] }, "绑定的字段不存在");
});

await test("变量名必须唯一、格式合法", async () => {
  await expectInvalid(
    { inputs: [{ alias: "A", fieldId: "fld_elec" }, { alias: "a", fieldId: "fld_amt" }] },
    "重复",
  );
  await expectInvalid({ inputs: [{ alias: "1号", fieldId: "fld_elec" }] }, "不合法");
});

await test("同一字段不能绑定两次", async () => {
  await expectInvalid(
    { inputs: [{ alias: "A", fieldId: "fld_elec" }, { alias: "B", fieldId: "fld_elec" }] },
    "被重复绑定",
  );
});

await test("key 全局唯一", async () => {
  await assert.rejects(
    () => createDefinition({ ...base, name: "另一个名字" }),
    (e: unknown) => e instanceof DefinitionValidationError && e.issues.some((i) => i.includes("已被占用")),
  );
});

await test("同名口径被拒（人和模型都会分不清）", async () => {
  await assert.rejects(
    () => createDefinition({ ...base, key: "another_key" }),
    (e: unknown) => e instanceof DefinitionValidationError && e.issues.some((i) => i.includes("同名")),
  );
});

await test("标签必须在词表内（与字段标签同一套校验）", async () => {
  await expectInvalid({ tags: ["tag:不存在"] }, "词表里没有");
  const ok = await createDefinition({ ...base, key: "tagged", name: "带标签口径", tags: ["tag:trade"] });
  assert.deepEqual((await loadDefinition(ok))!.tags, ["tag:trade"]);
});

console.log("\n[失效判定：不静默改绑]");

await test("字段被删除后绑定 stale，口径不再可执行，且不按同名字段改绑", async () => {
  await ins("INSERT INTO fields (id,object_id,key,kind,display_name,enabled) VALUES (?,?,?,'native',?,1)", [
    "fld_tmp", "obj_orders", "tmp_col", "临时列",
  ]);
  await ins("INSERT INTO native_fields (field_id,name,is_pk,is_nullable) VALUES (?,?,0,1)", ["fld_tmp", "tmp_col"]);
  const id = await createDefinition({ ...base, key: "fragile", name: "脆弱口径", inputs: [{ alias: "X", fieldId: "fld_tmp" }] });
  assert.equal(isExecutable((await loadDefinition(id))!), true);

  // 模拟源端删列：字段实体被清掉，但**另有一个同名列**存在于别的表
  await ins("INSERT INTO fields (id,object_id,key,kind,display_name,enabled) VALUES (?,?,?,'native',?,1)", [
    "fld_same_name", "obj_returns", "tmp_col", "临时列（同名）",
  ]);
  await ins("INSERT INTO native_fields (field_id,name,is_pk,is_nullable) VALUES (?,?,0,1)", ["fld_same_name", "tmp_col"]);
  await ins("DELETE FROM native_fields WHERE field_id = ?", ["fld_tmp"]);
  await ins("DELETE FROM fields WHERE id = ?", ["fld_tmp"]);

  const after = (await loadDefinition(id))!;
  assert.equal(after.inputs[0].fieldId, "fld_tmp", "绑定不能自动改到同名字段 fld_same_name");
  assert.equal(after.inputs[0].resolved, false);
  assert.match(after.inputs[0].brokenReason ?? "", /已被删除/);
  assert.equal(isExecutable(after), false, "失效口径不得作为可执行依据");
  assert.match(unavailableReason(after), /无法解析/);
});

await test("口径停用 / 废弃后不参与召回", async () => {
  assert.ok((await loadRecallableDefinitions()).some((d) => d.id === bdId));
  await patchDefinition(bdId, { enabled: false });
  assert.ok(!(await loadRecallableDefinitions()).some((d) => d.id === bdId));
  await patchDefinition(bdId, { enabled: true, status: "deprecated" });
  assert.ok(!(await loadRecallableDefinitions()).some((d) => d.id === bdId));
  await patchDefinition(bdId, { status: "certified" });
  assert.ok((await loadRecallableDefinitions()).some((d) => d.id === bdId));
});

await test("人工保存即视为已复核（reviewNeeded 清 0）", async () => {
  const id = await createDefinition({ ...base, key: "review_me", name: "待复核口径" });
  // 迁移写入的待复核口径会被置 1；人工整份保存后应清掉
  await ins("UPDATE business_definitions SET review_needed = 1 WHERE id = ?", [id]);
  assert.equal((await loadDefinition(id))!.reviewNeeded, true);
  await updateDefinition(id, { ...base, key: "review_me", name: "待复核口径" });
  assert.equal((await loadDefinition(id))!.reviewNeeded, false);
});

await test("字段被哪些口径引用（删除字段前的影响面）", async () => {
  const users = await definitionsUsingField("fld_elec");
  assert.ok(users.some((d) => d.id === bdId));
});

await test("字段选择器跨数据源，且只给原生字段", async () => {
  const picker = await loadFieldPicker();
  assert.deepEqual(picker.map((p) => p.datasourceName).sort(), ["交易库", "储能库"]);
  const names = picker.flatMap((p) => p.tables.flatMap((t) => t.fields.map((f) => f.name)));
  assert.ok(names.includes("pay_amount") && names.includes("electricity"), "两个库的字段都要在");
});

await test("删除口径后其绑定一并清理", async () => {
  const before = (await client.execute("SELECT count(*) AS n FROM business_definition_inputs")).rows[0]?.n;
  await deleteDefinition(bdId);
  assert.equal(await loadDefinition(bdId), null);
  const after = (await client.execute("SELECT count(*) AS n FROM business_definition_inputs")).rows[0]?.n;
  assert.ok(Number(after) < Number(before), "子表绑定必须跟着删");
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);

await cleanupTestSchema(schema);
if (failed > 0) process.exit(1);
