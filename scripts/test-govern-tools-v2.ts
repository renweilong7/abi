/**
 * 治理工具 v2（P0）：资源族工具 + 草稿 + 统一提案
 *
 *   npx tsx scripts/test-govern-tools-v2.ts
 *
 * 覆盖：
 *   - 工具只暂存：草稿期间资产表零改动
 *   - 一轮多资源暂存 → 一份提案 → 一个事务应用 → 一次回滚
 *   - 域 / 表 / 字段 / 标签 / 业务口径的新动作
 *   - P0.5 删除：影响面、确认串、管理员门禁、`__deleted` 回滚
 *   - 权限：metric:write 只能暂存口径，看不到表 / 字段工具
 */
import assert from "node:assert/strict";
const { setupTestSchema, cleanupTestSchema } = await import("./test-db");
const schema = await setupTestSchema("govern_tools_v2");
const { client } = await import("../src/server/db");
const { ensureSchema } = await import("../src/server/db/ddl");
const { migrate } = await import("../src/server/db/migrate");
const {
  applyProposal,
  discardDraft,
  getDraftRowOfTurn,
  getProposalView,
  revertProposal,
  submitDraft,
} = await import("../src/server/govern/proposals");
const {
  availableGovernTools,
  governColumnTool,
  governDefinitionTool,
  governDomainTool,
  governTableTool,
  governRelationTool,
  governSubmitTool,
  governTagTool,
} = await import("../src/server/agent/govern-tools");
const { pendingProposalOf } = await import("../src/server/govern/proposals");
const { registerProposalSession, resetProposalSessions, settleProposal } = await import("../src/server/govern/proposal-broker");
const { governInspect } = await import("../src/server/tools/govern-inspect");

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n    ${(e as Error).stack ?? (e as Error).message}`);
  }
}

const ins = (sql: string, args: unknown[] = []) => client.execute({ sql, args: args as never[] });
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> =>
  (await client.execute({ sql, args: args as never[] })).rows as unknown as T[];

const admin = { id: "u_admin", email: "a@x", name: "管理员", isAdmin: true, roleIds: [], permissions: [] } as never;
const metricUser = {
  id: "u_metric",
  email: "m@x",
  name: "口径治理",
  isAdmin: false,
  roleIds: [],
  permissions: ["metric:write", "catalog:read"],
} as never;
const catalogUser = {
  id: "u_catalog",
  email: "c@x",
  name: "资产治理",
  isAdmin: false,
  roleIds: [],
  permissions: ["catalog:write", "catalog:read"],
} as never;

await ensureSchema((sql) => client.execute(sql));
await migrate();

await ins("INSERT INTO datasources (id,name,type,status) VALUES (?,?,?,?)", ["ds_1", "测试库", "clickhouse", "ok"]);
await ins("INSERT INTO domains (id,key,name,description,core_entities,enabled,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,1,0,0,0)", [
  "dom_1",
  "t_dom_1",
  "测试域",
  "负责测试；【不含】生产",
  "[]",
]);
await ins("INSERT INTO objects (id,datasource_id,schema_name,name,enabled,missing) VALUES (?,?,?,?,1,0)", [
  "obj_1",
  "ds_1",
  "main",
  "t_fact",
]);
for (const [id, name, type] of [
  ["c_amount", "amount", "decimal"],
  ["c_status", "status", "string"],
] as const) {
  const fieldId = `fld_${id}`;
  await ins("INSERT INTO fields (id,object_id,key,kind,data_type,position,enabled) VALUES (?,?,?,'native',?,0,1)", [
    fieldId,
    "obj_1",
    name,
    type,
  ]);
  await ins("INSERT INTO native_fields (field_id,name) VALUES (?,?)", [fieldId, name]);
}
// 第二张表：给关联关系用
await ins("INSERT INTO objects (id,datasource_id,schema_name,name,enabled,missing) VALUES (?,?,?,?,1,0)", [
  "obj_2",
  "ds_1",
  "main",
  "t_dim",
]);
for (const [id, name, type] of [
  ["c_dim_id", "id", "string"],
  ["c_dim_name", "name", "string"],
  ["c_dim_status", "status", "string"],
] as const) {
  const fieldId = `fld_${id}`;
  await ins("INSERT INTO fields (id,object_id,key,kind,data_type,position,enabled) VALUES (?,?,?,'native',?,0,1)", [
    fieldId,
    "obj_2",
    name,
    type,
  ]);
  await ins("INSERT INTO native_fields (field_id,name) VALUES (?,?)", [fieldId, name]);
}

await ins("INSERT INTO field_tags (id,key,name,description,enabled,sort_order,created_at) VALUES (?,?,?,?,1,0,0)", [
  "ftag_1",
  "tag:boundary",
  "边界信息",
  "测试标签",
]);

const ctx = {
  user: admin,
  origin: "agent",
  conversationId: "conv_1",
  turnId: "turn_1",
  accessPlan: async () => ({ datasourceId: "ds_1", unrestricted: true, allowPatterns: ["*"], denyPatterns: [], scope: { scopes: [] } }),
  driver: async () => {
    throw new Error("治理模式不应打开业务库连接");
  },
  audit: () => {},
} as never;

function apiFor() {
  return { session: { closed: false }, emitProposal: () => {} };
}

async function fingerprint(): Promise<string> {
  const [domains, objects, fields, tags, defs, defInputs] = await Promise.all([
    q("SELECT id,name,description,core_entities,enabled FROM domains ORDER BY id"),
    q("SELECT id,domain_id,display_name,description,enabled,time_dimension,aliases,keywords FROM objects ORDER BY id"),
    q("SELECT id,enabled,display_name,comment,semantic_type,role,aliases,keywords,tags FROM fields ORDER BY id"),
    q("SELECT id,key,name,description,enabled FROM field_tags ORDER BY id"),
    q("SELECT id,key,name,definition,enabled,status FROM business_definitions ORDER BY id"),
    q("SELECT id,definition_id,alias,field_id,position FROM business_definition_inputs ORDER BY id"),
  ]);
  return JSON.stringify({ domains, objects, fields, tags, defs, defInputs });
}

async function submitDraftNow(title = "测试提案", summary = "测试依据") {
  const draft = await getDraftRowOfTurn("conv_1", "turn_1", "u_admin");
  assert.ok(draft, "应存在草稿");
  const r = await submitDraft(draft!.id, admin, { title, summary });
  assert.ok(!("empty" in r), "草稿不应为空");
  return draft!.id;
}

/* ------------------------------------------------------------------ 1. 工具只暂存 */

console.log("\n[工具只暂存：草稿期间零改动]");

await test("govern_domain 暂存后只生成 draft，资产表不变", async () => {
  const before = await fingerprint();
  const r = (await governDomainTool.handler(
    { action: "create", key: "t_dom_new", name: "新域", description: "负责新业务；【不含】旧业务", coreEntities: ["新实体"], enabled: true },
    ctx,
    apiFor(),
  )) as { status: string; draftId: string };
  assert.equal(r.status, "staged");
  assert.equal(await fingerprint(), before, "暂存阶段不应写任何资产表");
  const draft = await getDraftRowOfTurn("conv_1", "turn_1", "u_admin");
  assert.ok(draft);
  const view = await getProposalView(draft!.id, admin);
  assert.equal(view?.status, "draft");
  assert.equal(view?.canSubmit, true);
  assert.equal(view?.canApprove, false);
});

await test("govern_submit 之前，draft 不会被当作 pending 提案审批", async () => {
  const draft = await getDraftRowOfTurn("conv_1", "turn_1", "u_admin");
  await assert.rejects(() => applyProposal(draft!.id, admin), /无法应用|状态/);
});

await test("submitDraft 冻结成 pending；apply 后域存在；revert 后删除", async () => {
  const id = await submitDraftNow("新域", "测试");
  let view = await getProposalView(id, admin);
  assert.equal(view?.status, "pending");
  await applyProposal(id, admin);
  const rows = await q("SELECT id FROM domains WHERE key='t_dom_new'");
  assert.equal(rows.length, 1);
  await revertProposal(id, admin);
  const after = await q("SELECT id FROM domains WHERE key='t_dom_new'");
  assert.equal(after.length, 0);
});

/* ------------------------------------------------------------------ 2. 多资源一份提案 */

console.log("\n[多资源：一份提案、一个事务、一次回滚]");

await test("建域 + 归表 + 改字段，一次提交、一次回滚", async () => {
  await governDomainTool.handler(
    { action: "create", key: "t_dom_multi", name: "多资源域", description: "多资源测试；【不含】其它", coreEntities: [], enabled: true },
    ctx,
    apiFor(),
  );
  await governTableTool.handler({ action: "set_domain", objectIds: ["obj_1"], domainId: "dom_1" }, ctx, apiFor());
  await governColumnTool.handler({ action: "update", columnIds: ["c_amount"], patch: { displayName: "金额" } }, ctx, apiFor());

  const id = await submitDraftNow("多资源", "一次改三样");
  await applyProposal(id, admin);
  const [obj] = await q<{ domain_id: string }>("SELECT domain_id FROM objects WHERE id='obj_1'");
  assert.equal(obj.domain_id, "dom_1");
  const [field] = await q<{ display_name: string }>("SELECT display_name FROM fields WHERE id='fld_c_amount'");
  assert.equal(field.display_name, "金额");

  await revertProposal(id, admin);
  const [obj2] = await q<{ domain_id: string }>("SELECT domain_id FROM objects WHERE id='obj_1'");
  assert.equal(obj2.domain_id, "");
  const [field2] = await q<{ display_name: string }>("SELECT display_name FROM fields WHERE id='fld_c_amount'");
  assert.equal(field2.display_name, "");
});

/* ------------------------------------------------------------------ 3. 标签 */

console.log("\n[标签：词表与打标]");

await test("tag.create → apply → revert", async () => {
  await governTagTool.handler({ action: "create", key: "tag:new", name: "新标签", description: "测试" }, ctx, apiFor());
  const id = await submitDraftNow("新标签", "测试");
  await applyProposal(id, admin);
  assert.equal((await q("SELECT id FROM field_tags WHERE key='tag:new'")).length, 1);
  await revertProposal(id, admin);
  assert.equal((await q("SELECT id FROM field_tags WHERE key='tag:new'")).length, 0);
});

await test("tag.update → apply → revert", async () => {
  await governTagTool.handler({ action: "update", tagId: "ftag_1", name: "边界信息（新）" }, ctx, apiFor());
  const id = await submitDraftNow("改标签", "测试");
  await applyProposal(id, admin);
  assert.equal((await q<{ name: string }>("SELECT name FROM field_tags WHERE id='ftag_1'"))[0].name, "边界信息（新）");
  await revertProposal(id, admin);
  assert.equal((await q<{ name: string }>("SELECT name FROM field_tags WHERE id='ftag_1'"))[0].name, "边界信息");
});

await test("column.set_tags 追加 → apply → revert", async () => {
  await governColumnTool.handler({ action: "set_tags", columnIds: ["c_amount"], tags: ["tag:boundary"], mode: "append" }, ctx, apiFor());
  const id = await submitDraftNow("打标签", "测试");
  await applyProposal(id, admin);
  assert.equal((await q<{ tags: string }>("SELECT tags FROM fields WHERE id='fld_c_amount'"))[0].tags, '["tag:boundary"]');
  await revertProposal(id, admin);
  assert.equal((await q<{ tags: string }>("SELECT tags FROM fields WHERE id='fld_c_amount'"))[0].tags, "[]");
});

/* ------------------------------------------------------------------ 4. 业务口径 */

console.log("\n[业务口径：创建 / 整份更新 / 状态]");

const definitionDraft = {
  key: "t_gmv",
  name: "测试口径",
  definition: "金额之和，只算已支付订单。",
  aliases: ["成交额"],
  keywords: ["gmv"],
  tags: ["tag:boundary"],
  enabled: true,
  status: "draft",
  version: "v1",
  effectiveFrom: 0,
  owner: "张三",
  inputs: [{ alias: "A", fieldId: "fld_c_amount" }],
};

await test("definition.create → apply → revert", async () => {
  await governDefinitionTool.handler({ action: "create", ...definitionDraft }, ctx, apiFor());
  const draft = await getDraftRowOfTurn("conv_1", "turn_1", "u_admin");
  const view = await getProposalView(draft!.id, admin);
  const detail = view?.operations[0]?.detail as
    | { definitionText?: string; inputBindings?: { alias: string; path: string; resolved: boolean }[] }
    | undefined;
  assert.equal(detail?.definitionText, definitionDraft.definition);
  assert.equal(detail?.inputBindings?.[0]?.alias, "A");
  assert.ok(String(detail?.inputBindings?.[0]?.path ?? "").includes("t_fact.amount"));
  const id = await submitDraftNow("建口径", "测试");
  await applyProposal(id, admin);
  const defs = await q<{ id: string }>("SELECT id FROM business_definitions WHERE key='t_gmv'");
  assert.equal(defs.length, 1);
  assert.equal((await q("SELECT id FROM business_definition_inputs WHERE definition_id=?", [defs[0].id])).length, 1);
  await revertProposal(id, admin);
  assert.equal((await q("SELECT id FROM business_definitions WHERE key='t_gmv'")).length, 0);
});

await test("definition.update 整份替换 → apply → revert 精确恢复", async () => {
  await governDefinitionTool.handler({ action: "create", ...definitionDraft }, ctx, apiFor());
  const createId = await submitDraftNow("建口径", "测试");
  await applyProposal(createId, admin);
  const [created] = await q<{ id: string }>("SELECT id FROM business_definitions WHERE key='t_gmv'");

  await governDefinitionTool.handler(
    { action: "update", definitionId: created.id, ...definitionDraft, definition: "金额之和，只算已退款订单。", version: "v2" },
    ctx,
    apiFor(),
  );
  const updateId = await submitDraftNow("改口径", "测试");
  await applyProposal(updateId, admin);
  assert.equal((await q<{ definition: string }>("SELECT definition FROM business_definitions WHERE id=?", [created.id]))[0].definition, "金额之和，只算已退款订单。");
  await revertProposal(updateId, admin);
  assert.equal((await q<{ definition: string }>("SELECT definition FROM business_definitions WHERE id=?", [created.id]))[0].definition, "金额之和，只算已支付订单。");
});

await test("definition.set_status → apply → revert", async () => {
  const [def] = await q<{ id: string }>("SELECT id FROM business_definitions WHERE key='t_gmv'");
  await governDefinitionTool.handler({ action: "set_status", definitionId: def.id, enabled: false }, ctx, apiFor());
  const id = await submitDraftNow("停用口径", "测试");
  await applyProposal(id, admin);
  assert.equal((await q<{ enabled: number }>("SELECT enabled FROM business_definitions WHERE id=?", [def.id]))[0].enabled, 0);
  await revertProposal(id, admin);
  assert.equal((await q<{ enabled: number }>("SELECT enabled FROM business_definitions WHERE id=?", [def.id]))[0].enabled, 1);
});

/* ------------------------------------------------------------------ 4.5 提交工具 */

console.log("\n[govern_submit：冻结 → 等待审批 → 唤醒]");

await test("govern_submit 生成 pending，并在审批后返回 applied", async () => {
  resetProposalSessions();
  const session = registerProposalSession("conv_s");
  const api = { session, emitProposal: () => {} };
  const submitCtx = { ...(ctx as Record<string, unknown>), conversationId: "conv_s", turnId: "turn_s" } as never;

  await governDomainTool.handler(
    { action: "create", key: "t_dom_submit", name: "提交域", description: "提交测试；【不含】其它", coreEntities: [], enabled: true },
    submitCtx,
    api,
  );
  const waiting = governSubmitTool.handler({ title: "提交域", summary: "测试提交" }, submitCtx, api) as Promise<{ status: string }>;

  let pending = null;
  for (let i = 0; i < 50 && !pending; i++) {
    pending = await pendingProposalOf("conv_s");
    if (!pending) await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(pending, "应生成 pending 提案");
  const applied = await applyProposal(pending!.id, admin);
  settleProposal("conv_s", { status: "applied", proposalId: pending!.id, appliedCount: applied.appliedCount });
  const out = await waiting;
  assert.equal(out.status, "applied");
  assert.equal((await q("SELECT id FROM domains WHERE key='t_dom_submit'")).length, 1);
});

await test("metric:write 用户可以提交并应用自己的口径草稿", async () => {
  const metricCtx = {
    ...(ctx as Record<string, unknown>),
    user: metricUser,
    conversationId: "conv_m2",
    turnId: "turn_m2",
  } as never;
  await governDefinitionTool.handler(
    { action: "create", ...definitionDraft, key: "t_metric_only2", name: "口径用户2" },
    metricCtx,
    apiFor(),
  );
  const draft = await getDraftRowOfTurn("conv_m2", "turn_m2", "u_metric");
  assert.ok(draft);
  const submitted = await submitDraft(draft!.id, metricUser, { title: "口径用户", summary: "测试" });
  assert.ok(!("empty" in submitted));
  const id = (submitted as { row: { id: string } }).row.id;
  await applyProposal(id, metricUser);
  assert.equal((await q("SELECT id FROM business_definitions WHERE key='t_metric_only2'")).length, 1);
});

/* ------------------------------------------------------------------ 4.6 读侧新视图 */

console.log("\n[govern_inspect：标签 / 口径 / 草稿 / fieldId]");

await test("columns 视图同时给 columnId 与完整 fieldId", async () => {
  const r = (await governInspect({ view: "columns", columnNames: ["amount"] } as never, ctx)) as {
    columns: { fieldId: string; columnId: string }[];
  };
  const hit = r.columns.find((c) => c.columnId === "c_amount");
  assert.ok(hit);
  assert.equal(hit!.fieldId, "fld_c_amount");
});

await test("tags 视图返回标签与使用数", async () => {
  const r = (await governInspect({ view: "tags" } as never, ctx)) as { tags: { key: string; usedBy: number }[] };
  const tag = r.tags.find((t) => t.key === "tag:boundary");
  assert.ok(tag);
  assert.ok((tag!.usedBy ?? 0) >= 0);
});

await test("definitions 视图列表 + 单条全文", async () => {
  const list = (await governInspect({ view: "definitions" } as never, ctx)) as {
    definitions: { id: string; key: string }[];
  };
  const hit = list.definitions.find((d) => d.key === "t_gmv");
  assert.ok(hit, "应能列出测试口径");
  const one = (await governInspect({ view: "definitions", definitionId: hit!.id } as never, ctx)) as {
    definition: { definition: string; inputs: { alias: string; fieldId: string }[] };
  };
  assert.ok(one.definition.definition.includes("金额之和"));
  assert.equal(one.definition.inputs[0].fieldId, "fld_c_amount");
});

await test("draft 视图返回本轮草稿（或明确说没有）", async () => {
  const r = (await governInspect({ view: "draft" } as never, ctx)) as { draft: unknown };
  // conv_1/turn_1 的草稿在前面已被丢弃；这里只验证视图可用、不抛错
  assert.ok("draft" in r);
});

/* ------------------------------------------------------------------ 4.5 默认筛选 / 粒度（P1b） */

console.log("\n[P1b 默认筛选 / 业务粒度]");

await test("table.set_default_filter：apply 后强制条件生效，revert 恢复", async () => {
  const before = (await q<{ default_filter: string }>("SELECT default_filter FROM objects WHERE id='obj_1'"))[0].default_filter;
  await governTableTool.handler(
    {
      action: "set_default_filter",
      objectId: "obj_1",
      filter: { items: [{ column: "status", op: "=", values: ["paid"] }] },
    },
    ctx,
    apiFor(),
  );
  const draft = await getDraftRowOfTurn("conv_1", "turn_1", "u_admin");
  const view = await getProposalView(draft!.id, admin);
  assert.ok(String(view?.operations[0]?.detail?.note ?? "").includes("WHERE"));
  const id = await submitDraftNow("默认筛选", "测试");
  await applyProposal(id, admin);
  const stored = (await q<{ default_filter: string }>("SELECT default_filter FROM objects WHERE id='obj_1'"))[0].default_filter;
  assert.ok(stored.includes('"status"'));
  assert.equal(JSON.parse(stored).items[0].column, "status");
  await revertProposal(id, admin);
  const back = (await q<{ default_filter: string }>("SELECT default_filter FROM objects WHERE id='obj_1'"))[0].default_filter;
  assert.equal(JSON.parse(back).items.length, JSON.parse(before || "[]").items?.length ?? 0);
});

await test("table.set_grain：apply 后写入粒度键与说明，revert 恢复", async () => {
  const before = (await q<{ grain: string; grain_note: string }>("SELECT grain, grain_note FROM objects WHERE id='obj_1'"))[0];
  await governTableTool.handler(
    { action: "set_grain", objectId: "obj_1", grain: ["status"], grainNote: "一行一个状态" },
    ctx,
    apiFor(),
  );
  const id = await submitDraftNow("粒度", "测试");
  await applyProposal(id, admin);
  const after = (await q<{ grain: string; grain_note: string }>("SELECT grain, grain_note FROM objects WHERE id='obj_1'"))[0];
  assert.equal(after.grain, '["status"]');
  assert.equal(after.grain_note, "一行一个状态");
  await revertProposal(id, admin);
  const back = (await q<{ grain: string; grain_note: string }>("SELECT grain, grain_note FROM objects WHERE id='obj_1'"))[0];
  assert.equal(back.grain, before.grain);
  assert.equal(back.grain_note, before.grain_note);
});

/* ------------------------------------------------------------------ 4.6 关联关系（P1） */

console.log("\n[P1 关联关系：create / update / toggle / lookup / delete]");

const REL_EDGE = "t_fact.status → t_dim.status";

await test("relation.create → apply → revert", async () => {
  await governRelationTool.handler(
    {
      action: "create",
      leftTableId: "obj_1",
      leftColumns: ["status"],
      rightTableId: "obj_2",
      rightColumns: ["status"],
      joinType: "left",
      cardinality: "many_to_one",
      conditions: [],
      description: "测试关联",
    },
    ctx,
    apiFor(),
  );
  const id = await submitDraftNow("建关联", "测试");
  await applyProposal(id, admin);
  const rows = await q<{ id: string; left_column: string; right_column: string; role: string }>(
    "SELECT id, left_column, right_column, role FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].left_column, '["status"]');
  assert.equal(rows[0].right_column, '["status"]');
  assert.equal(rows[0].role, "join");
  await revertProposal(id, admin);
  assert.equal((await q("SELECT id FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'")).length, 0);
});

await test("relation.update：基数 / 说明 / 条件 → apply → revert", async () => {
  await governRelationTool.handler(
    { action: "create", leftTableId: "obj_1", leftColumns: ["status"], rightTableId: "obj_2", rightColumns: ["status"], cardinality: "many_to_one", description: "原说明" },
    ctx,
    apiFor(),
  );
  const createId = await submitDraftNow("建关联", "测试");
  await applyProposal(createId, admin);
  const [rel] = await q<{ id: string }>("SELECT id FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'");

  await governRelationTool.handler(
    {
      action: "update",
      relationId: rel.id,
      cardinality: "one_to_one",
      description: "新说明",
      conditions: [{ side: "RIGHT", column: "name", op: "IS NOT NULL", values: [] }],
    },
    ctx,
    apiFor(),
  );
  const updateId = await submitDraftNow("改关联", "测试");
  await applyProposal(updateId, admin);
  const [after] = await q<{ cardinality: string; description: string; conditions: string }>(
    "SELECT cardinality, description, conditions FROM semantic_relations WHERE id=?",
    [rel.id],
  );
  assert.equal(after.cardinality, "one_to_one");
  assert.equal(after.description, "新说明");
  assert.ok(after.conditions.includes("IS NOT NULL"));
  await revertProposal(updateId, admin);
  const [back] = await q<{ cardinality: string; description: string; conditions: string }>(
    "SELECT cardinality, description, conditions FROM semantic_relations WHERE id=?",
    [rel.id],
  );
  assert.equal(back.cardinality, "many_to_one");
  assert.equal(back.description, "原说明");
  assert.equal(back.conditions, "[]");
});

await test("relation.toggle → apply → revert", async () => {
  const [rel] = await q<{ id: string }>("SELECT id FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'");
  await governRelationTool.handler({ action: "toggle", relationId: rel.id, enabled: false }, ctx, apiFor());
  const id = await submitDraftNow("停用关联", "测试");
  await applyProposal(id, admin);
  assert.equal((await q<{ enabled: number }>("SELECT enabled FROM semantic_relations WHERE id=?", [rel.id]))[0].enabled, 0);
  await revertProposal(id, admin);
  assert.equal((await q<{ enabled: number }>("SELECT enabled FROM semantic_relations WHERE id=?", [rel.id]))[0].enabled, 1);
});

await test("declare_lookup → apply → revoke → apply → revert", async () => {
  const [rel] = await q<{ id: string }>("SELECT id FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'");
  await governRelationTool.handler({ action: "declare_lookup", relationId: rel.id, displayColumns: ["name"] }, ctx, apiFor());
  const declareId = await submitDraftNow("声明退化", "测试");
  await applyProposal(declareId, admin);
  const [lookup] = await q<{ role: string; display_columns: string }>("SELECT role, display_columns FROM semantic_relations WHERE id=?", [rel.id]);
  assert.equal(lookup.role, "lookup");
  assert.equal(lookup.display_columns, '["name"]');

  await governRelationTool.handler({ action: "revoke_lookup", relationId: rel.id }, ctx, apiFor());
  const revokeId = await submitDraftNow("撤销退化", "测试");
  await applyProposal(revokeId, admin);
  const [join] = await q<{ role: string; display_columns: string }>("SELECT role, display_columns FROM semantic_relations WHERE id=?", [rel.id]);
  assert.equal(join.role, "join");
  assert.equal(join.display_columns, "[]");
  await revertProposal(revokeId, admin);
  const [back] = await q<{ role: string; display_columns: string }>("SELECT role, display_columns FROM semantic_relations WHERE id=?", [rel.id]);
  assert.equal(back.role, "lookup");
  assert.equal(back.display_columns, '["name"]');
});

await test("relation.delete：管理员确认 edge，apply 后删除，revert 重建", async () => {
  const [rel] = await q<{ id: string }>("SELECT id FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'");
  await governRelationTool.handler({ action: "delete", relationId: rel.id, confirm: REL_EDGE }, ctx, apiFor());
  const id = await submitDraftNow("删关联", "测试");
  await applyProposal(id, admin);
  assert.equal((await q("SELECT id FROM semantic_relations WHERE id=?", [rel.id])).length, 0);
  await revertProposal(id, admin);
  assert.equal((await q("SELECT id FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'")).length, 1);
});

await test("relationship.delete 外键关系：只停用并标记 dismissed，回滚恢复", async () => {
  await ins(
    "INSERT INTO semantic_relations (id,left_datasource_id,left_table_id,left_column,right_datasource_id,right_table_id,right_column,join_type,cardinality,enabled,source,constraint_name,conditions,role,display_columns,description,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,'foreign_key',?,'[]','join','[]','源库外键 fk_test','system',0,0)",
    ["rel_fk", "ds_1", "obj_1", '["status"]', "ds_1", "obj_2", '["status"]', "left", "many_to_one", "fk_test"],
  );
  await governRelationTool.handler({ action: "delete", relationId: "rel_fk", confirm: REL_EDGE }, ctx, apiFor());
  const id = await submitDraftNow("删外键关联", "测试");
  await applyProposal(id, admin);
  const [soft] = await q<{ enabled: number; description: string }>("SELECT enabled, description FROM semantic_relations WHERE id='rel_fk'");
  assert.equal(soft.enabled, 0);
  assert.equal(soft.description, "dismissed:fk_test");
  await revertProposal(id, admin);
  const [back] = await q<{ enabled: number; description: string }>("SELECT enabled, description FROM semantic_relations WHERE id='rel_fk'");
  assert.equal(back.enabled, 1);
  assert.equal(back.description, "源库外键 fk_test");
  await ins("DELETE FROM semantic_relations WHERE id='rel_fk'");
});

await test("relation.delete：确认串不匹配 / 非管理员被拒绝", async () => {
  const [rel] = await q<{ id: string }>("SELECT id FROM semantic_relations WHERE left_table_id='obj_1' AND right_table_id='obj_2'");
  await assert.rejects(
    () => governRelationTool.handler({ action: "delete", relationId: rel.id, confirm: "错" }, ctx, apiFor()),
    /确认串不匹配/,
  );
  const catalogCtx = { ...(ctx as Record<string, unknown>), user: catalogUser } as never;
  await assert.rejects(
    () => governRelationTool.handler({ action: "delete", relationId: rel.id, confirm: REL_EDGE }, catalogCtx, apiFor()),
    /管理员/,
  );
});

await test("govern_inspect relations 视图返回 edge / ON", async () => {
  const r = (await governInspect({ view: "relations", objectIds: ["obj_1"] } as never, ctx)) as {
    relations: { edge: string; on: string; cardinality: string; role: string }[];
  };
  const hit = r.relations.find((x) => x.edge === REL_EDGE);
  assert.ok(hit);
  assert.ok(hit!.on.includes("t_fact.status = t_dim.status"));
  assert.equal(hit!.cardinality, "many_to_one");
  assert.equal(hit!.role, "lookup");
});

/* ------------------------------------------------------------------ 4.7 删除（P0.5） */

console.log("\n[P0.5 删除：影响面 / 快照 / 回滚 / 管理员门禁]");

await test("domain.delete：清空表归属与数据源默认域，回滚后重建并恢复", async () => {
  await ins("INSERT INTO domains (id,key,name,description,core_entities,enabled,sort_order,created_at,updated_at) VALUES (?,?,?,?,?,1,9,0,0)", [
    "dom_del",
    "t_dom_del",
    "待删域",
    "删除测试；【不含】其它",
    "[]",
  ]);
  await ins("UPDATE objects SET domain_id='dom_del' WHERE id='obj_1'");
  await ins("UPDATE datasources SET default_domain_id='dom_del' WHERE id='ds_1'");

  await governDomainTool.handler({ action: "delete", domainId: "dom_del", confirm: "待删域" }, ctx, apiFor());
  const delId = await submitDraftNow("删除域", "测试");
  await applyProposal(delId, admin);
  assert.equal((await q("SELECT id FROM domains WHERE id='dom_del'")).length, 0);
  assert.equal((await q<{ domain_id: string }>("SELECT domain_id FROM objects WHERE id='obj_1'"))[0].domain_id, "");
  assert.equal((await q<{ default_domain_id: string }>("SELECT default_domain_id FROM datasources WHERE id='ds_1'"))[0].default_domain_id, "");

  await revertProposal(delId, admin);
  const [restored] = await q<{ id: string }>("SELECT id FROM domains WHERE key='t_dom_del'");
  assert.ok(restored, "回滚应重建业务域");
  assert.equal((await q<{ domain_id: string }>("SELECT domain_id FROM objects WHERE id='obj_1'"))[0].domain_id, restored.id);
  assert.equal((await q<{ default_domain_id: string }>("SELECT default_domain_id FROM datasources WHERE id='ds_1'"))[0].default_domain_id, restored.id);
});

await test("domain.set_datasource_default：apply → revert 恢复数据源默认域", async () => {
  const before = (await q<{ default_domain_id: string }>("SELECT default_domain_id FROM datasources WHERE id='ds_1'"))[0].default_domain_id;
  await governDomainTool.handler({ action: "set_datasource_default", datasourceId: "ds_1", domainId: "dom_1" }, ctx, apiFor());
  const id = await submitDraftNow("设默认域", "测试");
  await applyProposal(id, admin);
  assert.equal((await q<{ default_domain_id: string }>("SELECT default_domain_id FROM datasources WHERE id='ds_1'"))[0].default_domain_id, "dom_1");
  await revertProposal(id, admin);
  assert.equal((await q<{ default_domain_id: string }>("SELECT default_domain_id FROM datasources WHERE id='ds_1'"))[0].default_domain_id, before);
});

await test("tag.delete：从字段摘除标签，回滚后重建词表并恢复字段标签", async () => {
  await ins("INSERT INTO field_tags (id,key,name,description,enabled,sort_order,created_at) VALUES (?,?,?,?,1,9,0)", [
    "ftag_del",
    "tag:del",
    "待删标签",
    "删除测试",
  ]);
  await ins("UPDATE fields SET tags=? WHERE id='fld_c_amount'", ['["tag:del"]']);

  await governTagTool.handler({ action: "delete", tagId: "ftag_del", confirm: "待删标签" }, ctx, apiFor());
  const delId = await submitDraftNow("删除标签", "测试");
  await applyProposal(delId, admin);
  assert.equal((await q("SELECT id FROM field_tags WHERE id='ftag_del'")).length, 0);
  assert.equal((await q<{ tags: string }>("SELECT tags FROM fields WHERE id='fld_c_amount'"))[0].tags, "[]");

  await revertProposal(delId, admin);
  assert.equal((await q("SELECT id FROM field_tags WHERE key='tag:del'")).length, 1);
  assert.equal((await q<{ tags: string }>("SELECT tags FROM fields WHERE id='fld_c_amount'"))[0].tags, '["tag:del"]');
});

await test("definition.delete：删除定义与绑定，回滚后重建并恢复绑定", async () => {
  const [def] = await q<{ id: string }>("SELECT id FROM business_definitions WHERE key='t_gmv'");
  assert.ok(def, "前置口径应存在");
  await governDefinitionTool.handler({ action: "delete", definitionId: def.id, confirm: "测试口径" }, ctx, apiFor());
  const delId = await submitDraftNow("删除口径", "测试");
  await applyProposal(delId, admin);
  assert.equal((await q("SELECT id FROM business_definitions WHERE key='t_gmv'")).length, 0);

  await revertProposal(delId, admin);
  const [restored] = await q<{ id: string }>("SELECT id FROM business_definitions WHERE key='t_gmv'");
  assert.ok(restored);
  assert.equal((await q("SELECT id FROM business_definition_inputs WHERE definition_id=?", [restored.id])).length, 1);
});

await test("删除确认串必须与名称完全一致", async () => {
  const [def] = await q<{ id: string }>("SELECT id FROM business_definitions WHERE key='t_gmv'");
  await assert.rejects(
    () => governDefinitionTool.handler({ action: "delete", definitionId: def.id, confirm: "错的名字" }, ctx, apiFor()),
    /确认串不匹配/,
  );
});

await test("删除类动作仅管理员可暂存 / 审批", async () => {
  const metricCtx = { ...(ctx as Record<string, unknown>), user: metricUser } as never;
  const [def] = await q<{ id: string }>("SELECT id FROM business_definitions WHERE key='t_gmv'");
  await assert.rejects(
    () => governDefinitionTool.handler({ action: "delete", definitionId: def.id, confirm: "测试口径" }, metricCtx, apiFor()),
    /管理员/,
  );
});

/* ------------------------------------------------------------------ 5. 权限 */

console.log("\n[权限：按动作而不是按工具]");

await test("metric:write 用户看不到表 / 字段 / 标签工具，只能用口径工具", () => {
  const tools = availableGovernTools({ ...(ctx as Record<string, unknown>), user: metricUser } as never);
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("govern_definition"));
  assert.ok(!names.includes("govern_table"));
  assert.ok(!names.includes("govern_column"));
  assert.ok(!names.includes("govern_tag"));
});

await test("metric:write 用户调 govern_table 被拒绝", async () => {
  const metricCtx = { ...(ctx as Record<string, unknown>), user: metricUser } as never;
  await assert.rejects(
    () => governTableTool.handler({ action: "set_recall", objectIds: ["obj_1"], enabled: false }, metricCtx, apiFor()),
    /catalog:write/,
  );
});

await test("metric:write 用户可以暂存口径（草稿隔离到自己的会话）", async () => {
  const metricCtx = {
    ...(ctx as Record<string, unknown>),
    user: metricUser,
    conversationId: "conv_m",
    turnId: "turn_m",
  } as never;
  const r = (await governDefinitionTool.handler(
    { action: "create", ...definitionDraft, key: "t_metric_only", name: "口径用户" },
    metricCtx,
    apiFor(),
  )) as { status: string };
  assert.equal(r.status, "staged");
  const draft = await getDraftRowOfTurn("conv_m", "turn_m", "u_metric");
  assert.ok(draft);
});

/* ------------------------------------------------------------------ 5.5 并发暂存 */

console.log("\n[并发暂存：同一轮动作合并到同一份草稿]");

await test("并行 govern_table 调用不会产生多份草稿", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `obj_race_${i}`);
  for (const id of ids) {
    await ins("INSERT INTO objects (id,datasource_id,schema_name,name,enabled,missing) VALUES (?,?,?,?,1,0)", [
      id,
      "ds_1",
      "main",
      `t_race_${id}`,
    ]);
  }
  const raceCtx = { ...(ctx as Record<string, unknown>), conversationId: "conv_race", turnId: "turn_race" } as never;
  await Promise.all(
    ids.map((id) =>
      governTableTool.handler({ action: "set_recall", objectIds: [id], enabled: false }, raceCtx, apiFor()),
    ),
  );

  const rows = await q(
    "SELECT id FROM governance_proposals WHERE conversation_id='conv_race' AND turn_id='turn_race' AND status='draft'",
  );
  assert.equal(rows.length, 1, "并发暂存只应产生一份草稿");
  const draft = await getDraftRowOfTurn("conv_race", "turn_race", "u_admin");
  assert.ok(draft);
  const view = await getProposalView(draft!.id, admin);
  assert.equal(view?.operations.length, 10, "10 个动作都应在同一份草稿里");
});

/* ------------------------------------------------------------------ 6. 丢弃 */

console.log("\n[草稿丢弃]");

await test("discardDraft 只删 draft，不碰资产表", async () => {
  const draft = await getDraftRowOfTurn("conv_1", "turn_1", "u_admin");
  if (draft) await discardDraft(draft.id, admin);
  assert.equal(await getDraftRowOfTurn("conv_1", "turn_1", "u_admin"), null);
});

console.log(`\n${failed === 0 ? "全部通过" : "存在失败"}：${passed} passed, ${failed} failed`);

await cleanupTestSchema(schema);
process.exit(failed === 0 ? 0 : 1);
