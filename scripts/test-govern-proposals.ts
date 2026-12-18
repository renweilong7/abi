/**
 * AI 辅助治理的端到端测试
 *
 *   npx tsx scripts/test-govern-proposals.ts
 *
 * 覆盖 docs/ai-governance-design.md §10「验收标准」里能自动化验证的部分：
 *
 *   1. **协议隔离**：govern_inspect / 资源族治理工具不在 ALL_TOOLS（`/api/mcp` 看不到），
 *      两个模式的工具集互斥（治理模式拿不到 execute_sql）
 *   2. **未确认零副作用**：pending / rejected 时 domains / objects / fields 无任何写入
 *   3. **冲突保护**：停用被 timeDimension / grain / defaultFilter / business_definition_inputs /
 *      semantic_relations 引用的列时，该项被标记 conflict 且默认不勾选
 *   4. **持久性与回滚**：提案跨进程可读（数据库是真相）；apply → revert 精确恢复；
 *      目标被后续修改时 revert 拒绝覆盖（409）；双击 apply 不会执行两次
 *   5. **审计一致**：apply / revert 的审计能通过 `via=ai_proposal proposalId=` /
 *      `via=ai_revert` 回溯到具体提案
 *
 * 全程在测试库的独立 schema 里跑（需要 ABI_TEST_DB_URL / ABI_DB_URL），不碰真实平台库。
 */
import assert from "node:assert/strict";
const { setupTestSchema, cleanupTestSchema } = await import("./test-db");
const schema = await setupTestSchema("govern_proposals");
const { client } = await import("../src/server/db");
const { ensureSchema } = await import("../src/server/db/ddl");
const { migrate } = await import("../src/server/db/migrate");
const { ALL_TOOLS } = await import("../src/server/tools/registry");
const { expandProposal, createProposal, applyProposal, rejectProposal, revertProposal, getProposalView, RevertConflictError } =
  await import("../src/server/govern/proposals");
const { GovernError } = await import("../src/server/govern/audit-meta");
const { treeReferencesColumn } = await import("../src/server/govern/conflicts");
const { buildAgentSystemPrompt } = await import("../src/server/agent/system-prompt");
const { TaskFolder } = await import("../src/server/agent/run-stream");
const { governInspect } = await import("../src/server/tools/govern-inspect");
const { proposeGovernanceInput } = await import("../src/server/govern/proposal-types");
const { registerProposalSession, closeProposalSession, waitForProposal, resetProposalSessions } =
  await import("../src/server/govern/proposal-broker");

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
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
  (await client.execute({ sql, args: args as never[] })).rows as unknown as T[];

/** 测试用户：管理员（治理权限来自 isAdmin，权限数组为空） */
const admin = { id: "u_admin", email: "a@x", name: "管理员", isAdmin: true, roleIds: [], permissions: [] } as never;
/** 无治理权限的普通用户 */
const viewer = { id: "u_viewer", email: "v@x", name: "访客", isAdmin: false, roleIds: [], permissions: ["ask:use"] } as never;

/* ------------------------------------------------------------------ 夹具 */

await ensureSchema((sql) => client.execute(sql));
await migrate();

await ins("INSERT INTO datasources (id,name,type,status,default_domain_id) VALUES (?,?,?,?,?)", ["ds_a", "商丘库", "clickhouse", "ok", "dom_pub"]);
await ins("INSERT INTO datasources (id,name,type,status) VALUES (?,?,?,?)", ["ds_b", "储能库", "clickhouse", "ok"]);

/** 两个域：公有数据（空说明，待完善）与财务结算（有默认域） */
await ins("INSERT INTO domains (id,key,name,description,core_entities,enabled,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,1,0,0,0)", [
  // key 用测试专属前缀，避免和已有业务域撞车
  "dom_pub", "t_public_data", "公有数据", "", "[]",
]);
await ins("INSERT INTO domains (id,key,name,description,core_entities,enabled,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,1,1,0,0)", [
  "dom_fin", "t_finance", "财务结算", "支付、发票、结算；【不含】销售订单明细", '["发票","结算单"]',
]);

/** 表：t_order（4 列，create_time 是时间维度、grain），t_user（3 列） */
const TABLES: [string, string, string, string][] = [
  ["obj_order", "ds_a", "pd_shanxi", "t_order"],
  ["obj_user", "ds_a", "pd_shanxi", "t_user"],
  ["obj_vpp", "ds_b", "main", "vpp_position"],
];
for (const [id, ds, schema, name] of TABLES) {
  await ins("INSERT INTO objects (id,datasource_id,schema_name,name,enabled,missing) VALUES (?,?,?,?,1,0)", [id, ds, schema, name]);
}
const COLUMNS: [string, string, string, string][] = [
  ["c_order_create_user", "obj_order", "create_user", "string"],
  ["c_order_create_time", "obj_order", "create_time", "timestamp"],
  ["c_order_amount", "obj_order", "amount", "decimal"],
  ["c_order_status", "obj_order", "status", "string"],
  ["c_user_create_user", "obj_user", "create_user", "string"],
  ["c_user_create_time", "obj_user", "create_time", "timestamp"],
  ["c_user_name", "obj_user", "name", "string"],
  ["c_vpp_elec", "obj_vpp", "electricity", "decimal"],
];
for (const [colId, objectId, name, type] of COLUMNS) {
  const fieldId = `fld_${colId}`;
  await ins("INSERT INTO fields (id,object_id,key,kind,data_type,position,enabled) VALUES (?,?,?,'native',?,0,1)", [fieldId, objectId, name, type]);
  await ins("INSERT INTO native_fields (field_id,name) VALUES (?,?)", [fieldId, name]);
}
/** t_order.create_time 是时间维度 + 粒度键；status 出现在默认筛选里 */
await ins("UPDATE objects SET time_dimension='create_time', grain='[\"create_time\",\"amount\"]', default_filter=? WHERE id='obj_order'", [
  JSON.stringify({ items: [{ column: "status", op: "=", values: ["paid"] }] }),
]);
/** 业务口径绑定 create_user 字段（objects 表的字段） */
await ins("INSERT INTO business_definitions (id,key,name,definition,enabled,status) VALUES (?,?,?,?,1,'certified')", [
  "bd_1", "order_creator", "下单人", "下单的人",
]);
await ins("INSERT INTO business_definition_inputs (id,definition_id,alias,field_id,position) VALUES (?,?,?,?,0)", [
  "bdi_1", "bd_1", "A", "fld_c_order_create_user",
]);
/** 关联关系：t_user.name → 在 t_order 一侧被 lookup 带出（展示列） */
await ins(
  "INSERT INTO semantic_relations (id,left_datasource_id,left_table_id,left_column,right_datasource_id,right_table_id,right_column,enabled,role,display_columns) VALUES (?,?,?,?,?,?,?,1,'lookup',?)",
  ["rel_1", "ds_a", "obj_order", '["create_user"]', "ds_a", "obj_user", '["create_user"]', '["name"]'],
);

const toolCtx = {
  user: admin,
  origin: "agent",
  conversationId: "conv_1",
  turnId: "turn_1",
  accessPlan: async () => ({ datasourceId: "ds_a", unrestricted: true, allowPatterns: ["*"], denyPatterns: [], scope: { scopes: [] } }),
  driver: async () => {
    throw new Error("治理模式不应打开业务库连接");
  },
  audit: () => {},
} as never;

/** 各资产表的当前快照（用于「未确认零副作用」的比较） */
async function assetFingerprint(): Promise<string> {
  const [d, o, f, ds] = await Promise.all([
    q("SELECT id,name,description,core_entities,enabled,sort_order FROM domains ORDER BY id"),
    q("SELECT id,domain_id,display_name,description,enabled,time_dimension,aliases,keywords FROM objects ORDER BY id"),
    q("SELECT id,enabled,display_name,comment,semantic_type,role,aliases,keywords,tags FROM fields ORDER BY id"),
    q("SELECT id,default_domain_id FROM datasources ORDER BY id"),
  ]);
  return JSON.stringify({ d, o, f, ds });
}

/* ------------------------------------------------------------------ 1. 协议与模式隔离 */

console.log("\n[协议隔离：治理工具不进 MCP，两种模式工具集互斥]");

await test("govern_inspect / 资源族治理工具不在 ALL_TOOLS（/api/mcp 看不到）", () => {
  const names = ALL_TOOLS.map((t) => t.name);
  assert.ok(!names.includes("govern_inspect"), "govern_inspect 不应出现在 ALL_TOOLS");
  assert.ok(!names.includes("propose_governance"), "propose_governance 不应出现在 ALL_TOOLS");
  // 反向保护：问数工具仍然全在（防止有人为了「统一」把 ALL_TOOLS 清空）
  assert.ok(names.includes("execute_sql"));
  assert.ok(names.includes("search_assets"));
});

await test("治理模式提示词不含 SQL / 图表约束，且写明「禁止口头承诺」", () => {
  const govern = buildAgentSystemPrompt({ user: admin, mode: "govern", today: "2026-12-10" });
  const ask = buildAgentSystemPrompt({ user: admin, mode: "ask", today: "2026-12-10" });
  assert.ok(!govern.includes("execute_sql("), "治理提示词不该讲 execute_sql 的用法");
  assert.ok(!govern.includes("abi://"), "治理提示词不该提结果表引用");
  assert.ok(govern.includes("govern_submit"), "必须点名提交工具");
  assert.ok(govern.includes("govern_domain"), "必须点名资源族工具");
  assert.ok(!govern.includes("propose_governance"), "旧提案工具不应再出现在提示词里");
  assert.ok(govern.includes("禁止口头承诺"), "必须有「禁止口头承诺」");
  assert.ok(govern.includes("【不含】"), "必须写清域说明的负向边界规范");
  assert.ok(ask.includes("execute_sql"), "问数提示词不受影响");
});

await test("govern_inspect 对无 catalog:write 的用户拒绝", async () => {
  await assert.rejects(
    () => governInspect({ view: "domains" }, { ...(toolCtx as Record<string, unknown>), user: viewer } as never),
    (e: Error) => /catalog:write/.test(e.message),
  );
});

/**
 * 事件必须能走到前端。
 *
 * 回归测试：`TaskFolder.push` 的 switch 曾经没有 `case "proposal"`，提案事件落进
 * `default: break` 被静默丢弃。表现是「点了治理、模型已经提交了提案，但界面上什么都不出现，
 * 一直转圈，刷新页面卡片才冒出来」（因为卡片只存在于数据库，前端要靠重新拉会话才看到）。
 * 这条断言把「proposal 事件会被转发给 SSE 消费者」钉死。
 */
await test("TaskFolder 会把 proposal 事件转发给前端（曾经被 default 吞掉）", async () => {
  const seen: { type: string }[] = [];
  const folder = new TaskFolder((e) => seen.push(e as { type: string }), "u1", Date.now());
  await folder.push({ type: "proposal", proposalId: "prop_abc", turnId: "turn_1" } as never);
  const hit = seen.find((e) => e.type === "proposal") as { proposalId?: string } | undefined;
  assert.ok(hit, "proposal 事件必须出现在下发流里");
  assert.equal(hit.proposalId, "prop_abc");
});

await test("proposal 事件不产生步骤、也不进轨迹（它是「等你做事」，不是执行进度）", async () => {
  const seen: { type: string }[] = [];
  const folder = new TaskFolder((e) => seen.push(e as { type: string }), "u1", Date.now());
  await folder.push({ type: "proposal", proposalId: "prop_abc", turnId: "turn_1" } as never);
  assert.equal(seen.filter((e) => e.type === "step").length, 0, "不应产生步骤");
  assert.equal(seen.filter((e) => e.type === "trace").length, 0, "不应产生轨迹项");
});

/* ------------------------------------------------------------------ 2. govern_inspect */

console.log("\n[govern_inspect：治理视角能看到问数视角看不到的东西]");

await test("domains 视图返回每个数据源下的 schemas（区分 datasource 与 schemaName）", async () => {
  const r = (await governInspect({ view: "domains" }, toolCtx)) as Record<string, never> & {
    domains: { id: string; needsAttention: boolean }[];
    datasourceDefaults: { datasourceName: string; schemas: { schemaName: string; tableCount: number }[]; defaultDomainName: string }[];
    unclassifiedTableCount: number;
  };
  const a = r.datasourceDefaults.find((d) => d.datasourceName === "商丘库")!;
  assert.deepEqual(
    a.schemas.map((s) => s.schemaName),
    ["pd_shanxi"],
    "商丘库下应列出 pd_shanxi 这个 schema",
  );
  assert.equal(a.defaultDomainName, "公有数据", "数据源默认域应能解析出名字");
  assert.ok(r.domains.find((d) => d.id === "dom_pub")?.needsAttention, "空说明的域应标记 needsAttention");
});

await test("columns 视图能看到已停用的列（问数工具看不到）", async () => {
  await ins("UPDATE fields SET enabled=0 WHERE id='fld_c_user_name'");
  const r = (await governInspect({ view: "columns", schemaName: "pd_shanxi", columnNames: ["name"] }, toolCtx)) as {
    total: number;
    columns: { name: string; enabled: boolean }[];
  };
  assert.equal(r.total, 1, "已停用的列也应当能查到");
  assert.equal(r.columns[0].enabled, false);
  await ins("UPDATE fields SET enabled=1 WHERE id='fld_c_user_name'");
});

await test("columns 视图给出 usedBy，模型能提前知道停用会断什么", async () => {
  const r = (await governInspect(
    { view: "columns", objectIds: ["obj_order"], columnNames: ["create_time", "status", "amount", "create_user"] },
    toolCtx,
  )) as { columns: { name: string; usedBy: string[] }[] };
  const by = new Map(r.columns.map((c) => [c.name, c.usedBy]));
  assert.ok(by.get("create_time")!.some((u) => u.includes("时间维度")), "create_time 应标注是时间维度");
  assert.ok(by.get("create_time")!.some((u) => u.includes("粒度")), "create_time 应标注是粒度键");
  assert.ok(by.get("status")!.some((u) => u.includes("默认筛选")), "status 应标注被默认筛选引用");
  assert.ok(by.get("create_user")!.some((u) => u.includes("业务口径")), "create_user 应标注被口径绑定");
});

await test("table_sample_meta 批量读表结构（每表最多 20 列 + 截断说明）", async () => {
  const r = (await governInspect({ view: "table_sample_meta", datasource: "商丘库" }, toolCtx)) as {
    total: number;
    tables: { name: string; columns: { name: string }[]; omittedColumnCount: number }[];
  };
  assert.equal(r.total, 2);
  const order = r.tables.find((t) => t.name === "t_order")!;
  assert.ok(order.columns.length <= 20);
  assert.ok(order.omittedColumnCount >= 0);
});

/* ------------------------------------------------------------------ 3. 未确认零副作用 */

console.log("\n[提案 ≠ 执行：未确认时资产表零改动]");

const disableTechColumns = {
  title: "停用技术列",
  summary: "取审核字段",
  operations: [
    {
      op: "column.batch_patch" as const,
      columnIds: ["c_order_create_user", "c_order_create_time", "c_user_create_user", "c_user_create_time", "c_order_status"],
      patch: { enabled: false },
    },
  ],
};

let proposalId = "";

await test("展开提案只读：pending 时 domains / objects / fields / datasources 完全不变", async () => {
  const before = await assetFingerprint();
  const expanded = await expandProposal(proposeGovernanceInput.parse(disableTechColumns));
  assert.equal(expanded.empty, false);
  const created = await createProposal({
    input: proposeGovernanceInput.parse(disableTechColumns),
    conversationId: "conv_1",
    turnId: "turn_1",
    user: admin,
  });
  proposalId = created.row.id;
  assert.equal(created.row.status, "pending");
  assert.equal(await assetFingerprint(), before, "生成提案不得写任何资产表");
});

/**
 * 夹具校验：t_order.create_time 必须是**生效的**时间维度。
 *
 * 曾经在这里失败过一次：`migrate()` 会清理「指向不存在字段的时间维度」，
 * 而夹具把 objects 插在 fields 之前，清理时这一列还不存在，写入值随后被抹掉 ——
 * 于是「时间维度冲突」永远扫不出来。断言把「夹具真的摆好了」这件事钉死，
 * 免得后面每一条冲突断言都在测一个不存在的配置。
 */
await test("夹具：t_order 的时间维度 / 粒度 / 默认筛选都已生效", async () => {
  const [row] = await q<{ time_dimension: string; grain: string; default_filter: string }>(
    "SELECT time_dimension,grain,default_filter FROM objects WHERE id='obj_order'",
  );
  assert.equal(row.time_dimension, "create_time", "时间维度被 migrate 清掉了？检查夹具顺序");
  assert.ok(row.grain.includes("create_time"));
  assert.ok(row.default_filter.includes("status"));
});

await test("整个五类引用都能被扫出来，且冲突项排在最前", async () => {
  const expanded = await expandProposal(proposeGovernanceInput.parse(disableTechColumns));
  const items = expanded.operations[0].items;
  /** 按「表.列」索引：列名会在多张表重复（create_time 在两表都有），不能只按列名 */
  const at = (table: string, column: string) => items.find((it) => it.tableName === table && it.columnName === column)!;
  // 冲突行置顶
  assert.ok(items[0].conflict, "第一行必须是冲突项（标黄置顶）");
  const firstOk = items.findIndex((it) => !it.conflict);
  assert.ok(firstOk === -1 || items.slice(firstOk).every((it) => !it.conflict), "冲突项必须全部排在前面");
  // timeDimension + grain
  assert.ok(at("t_order", "create_time").conflict, "t_order.create_time 被 timeDimension/grain 引用");
  // defaultFilter
  assert.ok(at("t_order", "status").conflict, "status 被默认筛选引用");
  // businessDefinition
  assert.ok(at("t_order", "create_user").conflict, "t_order.create_user 被业务口径绑定");
  // semanticRelation
  assert.ok(at("t_user", "create_user").conflict, "t_user.create_user 是关联键");
  // 无冲突的列：t_user.create_time（既非时间维度、也没被任何配置引用）
  assert.ok(!at("t_user", "create_time").conflict, "t_user.create_time 没有任何引用，不该被标冲突");
});

await test("幂等剔除：已经是目标值的列不进入清单", async () => {
  await ins("UPDATE fields SET enabled=0 WHERE id='fld_c_order_status'");
  // status 本来就已停用，同时又没有其他目标要改 → 整份提案为空
  const only = await expandProposal(
    proposeGovernanceInput.parse({
      title: "x",
      summary: "y",
      operations: [{ op: "column.batch_patch", columnIds: ["c_order_status"], patch: { enabled: false } }],
    }),
  );
  assert.equal(only.empty, true, "全是已满足项时应为空提案");
  assert.equal(only.preview.skippedAlreadyMatchedCount, 1);
  await ins("UPDATE fields SET enabled=1 WHERE id='fld_c_order_status'");
});

await test("创建空提案被拒绝（「无需修改」不是一张空卡片）", async () => {
  await assert.rejects(
    () =>
      createProposal({
        input: proposeGovernanceInput.parse({
          title: "x",
          summary: "y",
          operations: [{ op: "domain.update", domainId: "dom_fin", description: "支付、发票、结算；【不含】销售订单明细" }],
        }),
        conversationId: "conv_1",
        turnId: "turn_1",
        user: admin,
      }),
    (e: Error) => /无需修改/.test(e.message),
  );
});

await test("rejected 后资产仍无改动", async () => {
  const before = await assetFingerprint();
  await rejectProposal(proposalId, admin);
  assert.equal(await assetFingerprint(), before);
  const v = await getProposalView(proposalId, admin);
  assert.equal(v?.status, "rejected");
});

/* ------------------------------------------------------------------ 4. apply / revert */

console.log("\n[审批：apply 精确执行选中项，revert 精确恢复]");

let appliedProposalId = "";
/** apply 之前的字段状态（revert 断言恢复到这个基线，而不是「提交提案时」） */
let fieldsBeforeApply: { id: string; enabled: number }[] = [];

await test("apply 只应用选中项，冲突项默认跳过", async () => {
  fieldsBeforeApply = await q<{ id: string; enabled: number }>("SELECT id,enabled FROM fields ORDER BY id");
  const created = await createProposal({
    input: proposeGovernanceInput.parse(disableTechColumns),
    conversationId: "conv_1",
    turnId: "turn_2",
    user: admin,
  });
  appliedProposalId = created.row.id;
  const expanded = await expandProposal(proposeGovernanceInput.parse(disableTechColumns));
  // 模拟前端：默认勾选除冲突项以外的一切
  const excluded = expanded.operations[0].items.filter((it) => it.conflict).map((it) => it.itemId);

  const r = await applyProposal(appliedProposalId, admin, { excludedItemIds: excluded });
  assert.equal(r.appliedCount, expanded.operations[0].items.length - excluded.length);

  const rows = await q<{ id: string; enabled: number }>("SELECT id,enabled FROM fields ORDER BY id");
  const by = new Map(rows.map((x) => [x.id, x.enabled]));
  assert.equal(by.get("fld_c_order_create_time"), 1, "冲突列 create_time 不应被停用");
  assert.equal(by.get("fld_c_order_status"), 1, "冲突列 status 不应被停用");
  assert.equal(by.get("fld_c_order_create_user"), 1, "冲突列 create_user 不应被停用");
  assert.equal(by.get("fld_c_user_create_user"), 1, "关联键不应被停用");
  assert.equal(by.get("fld_c_user_create_time"), 0, "无冲突列应被停用");
  assert.equal(by.get("fld_c_order_amount"), 1, "不在提案里的列不应被动");
});

/* ------------------------------------------------------------------ 4.1 逐动作审批 */

console.log("\n[逐动作审批：确认一个只应用一个，不再整单批量确认]");

function grainProposalInput() {
  return proposeGovernanceInput.parse({
    title: "两张表分别配粒度",
    summary: "逐动作审批测试",
    operations: [
      { op: "table.set_grain", objectId: "obj_user", grain: ["name"], grainNote: "逐动作 A" },
      { op: "table.set_grain", objectId: "obj_vpp", grain: ["electricity"], grainNote: "逐动作 B" },
    ],
  });
}

async function resetGrains() {
  await ins("UPDATE objects SET grain='[]', grain_note='' WHERE id IN ('obj_user','obj_vpp')");
}

await test("逐动作 apply：只应用指定动作，其余继续 pending；全部处理后才 applied", async () => {
  await resetGrains();
  const created = await createProposal({ input: grainProposalInput(), conversationId: "conv_1", turnId: "turn_per_op_1", user: admin });
  const id = created.row.id;

  const r1 = await applyProposal(id, admin, { opIndexes: [0] });
  assert.equal(r1.status, "pending", "只处理了一个动作，提案应继续 pending");
  assert.equal(r1.appliedCount, 1);
  assert.equal(r1.remainingCount, 1);
  let view = await getProposalView(id, admin);
  assert.deepEqual(view?.userEdits.appliedOpIndexes, [0]);
  assert.equal(view?.status, "pending");
  const afterFirst = await q<{ id: string; grain: string }>("SELECT id,grain FROM objects WHERE id IN ('obj_user','obj_vpp') ORDER BY id");
  assert.equal(afterFirst.find((r) => r.id === "obj_user")?.grain, '["name"]', "第一个动作应已生效");
  assert.equal(afterFirst.find((r) => r.id === "obj_vpp")?.grain, "[]", "第二个动作还没确认，不应生效");

  const r2 = await applyProposal(id, admin, { opIndexes: [1] });
  assert.equal(r2.status, "applied", "全部动作处理完后提案进入 applied");
  assert.equal(r2.totalAppliedCount, 2);
  assert.equal(r2.remainingCount, 0);
  view = await getProposalView(id, admin);
  assert.deepEqual(view?.userEdits.appliedOpIndexes, [0, 1]);

  await revertProposal(id, admin);
  const afterRevert = await q<{ id: string; grain: string }>("SELECT id,grain FROM objects WHERE id IN ('obj_user','obj_vpp') ORDER BY id");
  assert.ok(afterRevert.every((r) => r.grain === "[]"), "撤销应恢复两个动作涉及的对象");
});

await test("逐动作 cancel：已应用的部分保留，剩余动作取消后整体收尾", async () => {
  await resetGrains();
  const created = await createProposal({ input: grainProposalInput(), conversationId: "conv_1", turnId: "turn_per_op_2", user: admin });
  const id = created.row.id;

  await applyProposal(id, admin, { opIndexes: [0] });
  const r = await rejectProposal(id, admin, undefined, { opIndexes: [1] });
  assert.equal(r.status, "applied", "取消剩余动作后，已有应用动作的提案应收尾为 applied");
  assert.equal(r.rejectedCount, 1);
  const view = await getProposalView(id, admin);
  assert.deepEqual(view?.userEdits.appliedOpIndexes, [0]);
  assert.deepEqual(view?.userEdits.rejectedOpIndexes, [1]);
  const rows = await q<{ id: string; grain: string }>("SELECT id,grain FROM objects WHERE id IN ('obj_user','obj_vpp') ORDER BY id");
  assert.equal(rows.find((x) => x.id === "obj_user")?.grain, '["name"]');
  assert.equal(rows.find((x) => x.id === "obj_vpp")?.grain, "[]", "被取消的动作不应生效");

  await revertProposal(id, admin);
  const after = await q<{ id: string; grain: string }>("SELECT id,grain FROM objects WHERE id IN ('obj_user','obj_vpp') ORDER BY id");
  assert.ok(after.every((x) => x.grain === "[]"), "撤销只恢复已应用的动作");
});

await test("逐动作 cancel：全部取消后提案才是 rejected", async () => {
  await resetGrains();
  const created = await createProposal({ input: grainProposalInput(), conversationId: "conv_1", turnId: "turn_per_op_3", user: admin });
  const id = created.row.id;
  const r1 = await rejectProposal(id, admin, undefined, { opIndexes: [0] });
  assert.equal(r1.status, "pending");
  const r2 = await rejectProposal(id, admin, undefined, { opIndexes: [1] });
  assert.equal(r2.status, "rejected");
  const view = await getProposalView(id, admin);
  assert.equal(view?.status, "rejected");
  assert.deepEqual(view?.userEdits.rejectedOpIndexes, [0, 1]);
  const rows = await q<{ id: string; grain: string }>("SELECT id,grain FROM objects WHERE id IN ('obj_user','obj_vpp')");
  assert.ok(rows.every((x) => x.grain === "[]"), "全部取消不应有任何资产变化");
});

await test("审计能精确回溯到提案（via=ai_proposal proposalId=）", async () => {
  const rows = await q<{ action: string; detail: string }>(
    "SELECT action,detail FROM audit_logs WHERE detail LIKE ?",
    [`%proposalId=${appliedProposalId}%`],
  );
  assert.ok(rows.length > 0, "应至少有一条带 proposalId 的审计");
  assert.ok(rows.every((r) => r.detail.includes("via=ai_proposal")), "来源应为 ai_proposal");
});

await test("双击 apply 不会执行第二次（条件 UPDATE 抢占）", async () => {
  await assert.rejects(
    () => applyProposal(appliedProposalId, admin, {}),
    (e: Error) => e instanceof GovernError && (e as { status: number }).status === 409,
  );
});

await test("revert 精确恢复到执行前（只动被改过的列）", async () => {
  const r = await revertProposal(appliedProposalId, admin);
  assert.equal(r.reverted, 1, "本次只改过 1 列，撤销也只该恢复 1 列");
  const after = await q<{ id: string; enabled: number }>("SELECT id,enabled FROM fields ORDER BY id");
  assert.deepEqual(after, fieldsBeforeApply, "应精确恢复到 apply 之前的状态");
  const v = await getProposalView(appliedProposalId, admin);
  assert.equal(v?.status, "reverted");
  const audit = await q("SELECT detail FROM audit_logs WHERE detail LIKE ?", [`%via=ai_revert proposalId=${appliedProposalId}%`]);
  assert.ok(audit.length > 0, "撤销也要写审计");
});

await test("目标被后续修改后 revert 拒绝覆盖（409 RevertConflictError）", async () => {
  const created = await createProposal({
    input: proposeGovernanceInput.parse({
      title: "停用 user 表时间列",
      summary: "另一个技术列",
      operations: [{ op: "column.batch_patch", columnIds: ["c_user_create_time"], patch: { enabled: false } }],
    }),
    conversationId: "conv_1",
    turnId: "turn_3",
    user: admin,
  });
  await applyProposal(created.row.id, admin, {});
  // 别人通过表单把它改回去（模拟「应用之后又有人动过」）
  await ins("UPDATE fields SET enabled=1 WHERE id='fld_c_user_create_time'");
  await assert.rejects(
    () => revertProposal(created.row.id, admin),
    (e: Error) => e instanceof RevertConflictError,
  );
  // 冲突时状态放回 applied，资产保持别人改后的值
  const v = await getProposalView(created.row.id, admin);
  assert.equal(v?.status, "applied");
  const [row] = await q<{ enabled: number }>("SELECT enabled FROM fields WHERE id='fld_c_user_create_time'");
  assert.equal(row.enabled, 1, "拒绝覆盖：值保持别人改后的样子");
});

/* ------------------------------------------------------------------ 5. 域级操作与权限 */

console.log("\n[域级操作：文本微调、归属、默认域]");

await test("domain.update 可以在卡内微调描述（overrides 覆盖 after 并记入快照）", async () => {
  const input = proposeGovernanceInput.parse({
    title: "完善公有数据业务域",
    summary: "补边界说明",
    operations: [
      {
        op: "domain.update",
        domainId: "dom_pub",
        // 夹具里 dom_pub 的说明为空、实体为空，所以这两项都会产生真实的 diff
        description: "负责公共基础数据；【不含】交易明细",
        coreEntities: ["组织机构", "行政区划"],
      },
    ],
  });
  const created = await createProposal({ input, conversationId: "conv_1", turnId: "turn_4", user: admin });
  const edited = "负责公共基础数据；【不含】交易明细、财务结算";
  await applyProposal(created.row.id, admin, { overrides: { "0": { description: edited } } });
  const [row] = await q<{ description: string }>("SELECT description FROM domains WHERE id='dom_pub'");
  assert.equal(row.description, edited, "应当写入用户在卡内改过的文案");
  // 撤销后恢复为空（微调版本也照样能精确回滚）
  await revertProposal(created.row.id, admin);
  const [back] = await q<{ description: string; core_entities: string }>("SELECT description,core_entities FROM domains WHERE id='dom_pub'");
  assert.equal(back.description, "", "撤销后说明应回到空");
  assert.equal(back.core_entities, "[]", "撤销后核心实体应回到空");
});

await test("domain.assign_tables 把表归入域；撤销后回到未归类", async () => {
  const input = proposeGovernanceInput.parse({
    title: "归类储能表",
    summary: "vpp_position 属于财务结算",
    operations: [{ op: "domain.assign_tables", domainId: "dom_fin", objectIds: ["obj_vpp"] }],
  });
  const created = await createProposal({ input, conversationId: "conv_1", turnId: "turn_5", user: admin });
  await applyProposal(created.row.id, admin, {});
  const [row] = await q<{ domain_id: string }>("SELECT domain_id FROM objects WHERE id='obj_vpp'");
  assert.equal(row.domain_id, "dom_fin");
  await revertProposal(created.row.id, admin);
  const [back] = await q<{ domain_id: string }>("SELECT domain_id FROM objects WHERE id='obj_vpp'");
  assert.equal(back.domain_id, "", "撤销后应回到未归类（跟随数据源默认域）");
});

await test("无写权限的用户不能审批别人的提案", async () => {
  // 保证有真实的 diff（否则提案会被判成「无需修改」而创建失败）
  await ins("UPDATE datasources SET default_domain_id='' WHERE id='ds_b'");
  const input = proposeGovernanceInput.parse({
    title: "改默认域",
    summary: "储能库默认财务结算",
    operations: [{ op: "domain.set_datasource_default", datasourceId: "ds_b", domainId: "dom_fin" }],
  });
  const created = await createProposal({ input, conversationId: "conv_1", turnId: "turn_6", user: admin });
  await assert.rejects(
    () => applyProposal(created.row.id, viewer, {}),
    (e: Error) => e instanceof GovernError && (e as { status: number }).status === 403,
  );
  // 无权限也读不到
  assert.equal(await getProposalView(created.row.id, viewer), null);
});

/* ------------------------------------------------------------------ 6. broker */

console.log("\n[ProposalBroker：唤醒与超时退化为 pending_offline]");

await test("审批完成能唤醒等待中的工具调用", async () => {
  resetProposalSessions();
  const session = registerProposalSession("conv_1");
  const waiting = waitForProposal(session, "prop_x", {});
  const { settleProposal } = await import("../src/server/govern/proposal-broker");
  setTimeout(() => settleProposal("conv_1", { status: "applied", proposalId: "prop_x", appliedCount: 3 }), 0);
  const outcome = await waiting;
  assert.equal(outcome.status, "applied");
  closeProposalSession(session);
});

await test("本轮结束时等待立刻返回 run_ended（提案仍 pending，卡片可稍后点）", async () => {
  resetProposalSessions();
  const session = registerProposalSession("conv_2");
  const waiting = waitForProposal(session, "prop_y", {});
  closeProposalSession(session);
  const outcome = await waiting;
  assert.equal(outcome.status, "run_ended");
});

await test("条件树引用检测覆盖嵌套分组与大小写", () => {
  const tree = JSON.stringify({ items: [{ column: "a", op: "=", values: ["1"] }, { items: [{ column: "STATUS", op: "IN", values: ["paid"] }], link: "or" }] });
  assert.equal(treeReferencesColumn(tree, "status"), true);
  assert.equal(treeReferencesColumn(tree, "nope"), false);
  assert.equal(treeReferencesColumn("", "status"), false);
});

/* ------------------------------------------------------------------ 收尾 */

await cleanupTestSchema(schema);
console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed, 0 skipped`);
process.exit(failed === 0 ? 0 : 1);
