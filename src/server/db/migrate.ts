import { client } from "./index";
import { CN_WORDS } from "../govern/profile";
import { DOMAIN_SEEDS } from "./schema";

/**
 * 幂等迁移：老库补列、清理历史遗留的自动生成名。
 * 在 seed 与启动时调用，可安全重复执行。
 */
/**
 * 代码依赖、但**可能不存在于老库**的列 —— 迁移必须补齐的清单。
 *
 * 这张表同时服务两件事：
 *   1. `migrate()` 按它补列；
 *   2. `verifySchema()` 按它校验「库里的列」是否满足「代码的期望」。
 * 加新列时**只改这里一处**，两边自动保持一致。
 */
const COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "objects", column: "synced_comment", ddl: "ALTER TABLE objects ADD COLUMN synced_comment TEXT NOT NULL DEFAULT ''" },
  { table: "objects", column: "time_dimension", ddl: "ALTER TABLE objects ADD COLUMN time_dimension TEXT NOT NULL DEFAULT ''" },
  // 表级默认筛选：JSON Predicate[]，下游使用该表时强制带入（见 govern/default-filter.ts）
  { table: "objects", column: "default_filter", ddl: "ALTER TABLE objects ADD COLUMN default_filter TEXT NOT NULL DEFAULT '[]'" },
  // 业务粒度：JSON string[] 选哪些列作为粒度键（见 govern/grain.ts）；只下发给模型做口径判断，不参与 SQL 改写。
  // 注意：早期版本把它建成了自由文本，由 migrateGrainToColumnKeys 兜底改造
  { table: "objects", column: "grain", ddl: "ALTER TABLE objects ADD COLUMN grain TEXT NOT NULL DEFAULT '[]'" },
  // 粒度补充说明：自然语言，解释粒度键之外的口径（如「每天只保留首条」）
  { table: "objects", column: "grain_note", ddl: "ALTER TABLE objects ADD COLUMN grain_note TEXT NOT NULL DEFAULT ''" },
  // 表级别的别名 / 关键词：与 fields.aliases / fields.keywords 同一个概念，作用在表上。
  // 加这两个字段是为了让 semantic_terms（同义词表）整体下线——「表有多个叫法」不再是独立实体。
  { table: "objects", column: "aliases", ddl: "ALTER TABLE objects ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'" },
  { table: "objects", column: "keywords", ddl: "ALTER TABLE objects ADD COLUMN keywords TEXT NOT NULL DEFAULT '[]'" },
  // 表级召回开关：默认纳入问数，治理人员显式取消才置 0。
  // 与 fields.enabled 对称；原先由 semantic_tables.enabled（有记录=召回，fail-closed）承担。
  { table: "objects", column: "enabled", ddl: "ALTER TABLE objects ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1" },
  // 表级业务域归属（domains.id）。表级**直接指定**，一张表至多一个域——见 schema.ts 与 field-assets.ts。
  { table: "objects", column: "domain_id", ddl: "ALTER TABLE objects ADD COLUMN domain_id TEXT NOT NULL DEFAULT ''" },
  // 数据源级默认业务域：表 domain_id 为空时跟随它（动态继承，不是快照）。
  { table: "datasources", column: "default_domain_id", ddl: "ALTER TABLE datasources ADD COLUMN default_domain_id TEXT NOT NULL DEFAULT ''" },
  // 结果血统：这条 run 实际读过哪些物理表（JSON SourceTableRef[]）。
  // 工作区里的 JOIN 只能看到 run_cache.<runId>，靠它翻译回物理表名才能做治理校验。
  { table: "query_runs", column: "source_tables", ddl: "ALTER TABLE query_runs ADD COLUMN source_tables TEXT NOT NULL DEFAULT '[]'" },
  // 会话模式：ask（智能问数）| govern（资产治理）。模式隔离提示词与工具集，见 docs/ai-governance-design.md §2
  // 存量会话一律为 ask —— 治理模式是新增能力，不能让老会话突然多出治理工具。
  { table: "conversations", column: "mode", ddl: "ALTER TABLE conversations ADD COLUMN mode TEXT NOT NULL DEFAULT 'ask'" },
  // 澄清 checkpoint：独立于 conversations.context，避免被成功轮的 bumpConversation 覆盖
  { table: "conversations", column: "clarify_checkpoint", ddl: "ALTER TABLE conversations ADD COLUMN clarify_checkpoint TEXT NOT NULL DEFAULT ''" },
  { table: "columns", column: "role", ddl: "ALTER TABLE columns ADD COLUMN role TEXT NOT NULL DEFAULT 'none'" },
  { table: "columns", column: "enabled", ddl: "ALTER TABLE columns ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1" },
  // 字段级召回资产：别名 / 关键词 / 标签。三者语义不同，见 schema.ts 注释与 docs/field-recall-assets-v2-concept.md
  { table: "columns", column: "aliases", ddl: "ALTER TABLE columns ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'" },
  { table: "columns", column: "keywords", ddl: "ALTER TABLE columns ADD COLUMN keywords TEXT NOT NULL DEFAULT '[]'" },
  { table: "columns", column: "tags", ddl: "ALTER TABLE columns ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'" },
  { table: "semantic_relations", column: "source", ddl: "ALTER TABLE semantic_relations ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'" },
  { table: "semantic_relations", column: "constraint_name", ddl: "ALTER TABLE semantic_relations ADD COLUMN constraint_name TEXT NOT NULL DEFAULT ''" },
  { table: "semantic_relations", column: "conditions", ddl: "ALTER TABLE semantic_relations ADD COLUMN conditions TEXT NOT NULL DEFAULT '[]'" },
  // 维度退化：role=lookup 的关系会被引擎自动展开，display_columns 是带出的展示列
  { table: "semantic_relations", column: "role", ddl: "ALTER TABLE semantic_relations ADD COLUMN role TEXT NOT NULL DEFAULT 'join'" },
  { table: "semantic_relations", column: "display_columns", ddl: "ALTER TABLE semantic_relations ADD COLUMN display_columns TEXT NOT NULL DEFAULT '[]'" },
  { table: "semantic_relations", column: "description", ddl: "ALTER TABLE semantic_relations ADD COLUMN description TEXT NOT NULL DEFAULT ''" },
  { table: "semantic_relations", column: "created_by", ddl: "ALTER TABLE semantic_relations ADD COLUMN created_by TEXT NOT NULL DEFAULT ''" },
  { table: "semantic_relations", column: "created_at", ddl: "ALTER TABLE semantic_relations ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0" },
  // 跨库关联：两端各自记数据源。老库的 `datasource_id` 由 migrateRelationDatasourceIds() 重命名而来，
  // 所以这两条只对新库/缺列场景生效。
  { table: "semantic_relations", column: "left_datasource_id", ddl: "ALTER TABLE semantic_relations ADD COLUMN left_datasource_id TEXT NOT NULL DEFAULT ''" },
  { table: "semantic_relations", column: "right_datasource_id", ddl: "ALTER TABLE semantic_relations ADD COLUMN right_datasource_id TEXT NOT NULL DEFAULT ''" },
  { table: "semantic_relations", column: "updated_at", ddl: "ALTER TABLE semantic_relations ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0" },
  // 轨迹：模型与工具调用的完整记录（DSH 风格轨迹面板的数据源）
  { table: "turns", column: "trace", ddl: "ALTER TABLE turns ADD COLUMN trace TEXT NOT NULL DEFAULT '[]'" },
  // 本轮模型对话原文（含 ask_user 问答）：进程重启后据它重建 session
  { table: "turns", column: "agent_messages", ddl: "ALTER TABLE turns ADD COLUMN agent_messages TEXT NOT NULL DEFAULT '[]'" },

  /* ---- 多步分析：结果表台账（docs/multi-step-analysis-landing.md §2.1） ----
   * 每次 execute_sql 成功都会把结果物化成 mcp_workspace.run_cache.<runId>，
   * 这些列描述那张表的形状与生命周期。老库补列后 cache_active 默认 0 ——
   * 语义即「没有结果表」，历史页与查询照常。 */
  { table: "query_runs", column: "source_run_ids", ddl: "ALTER TABLE query_runs ADD COLUMN source_run_ids TEXT NOT NULL DEFAULT '[]'" },
  { table: "query_runs", column: "label", ddl: "ALTER TABLE query_runs ADD COLUMN label TEXT NOT NULL DEFAULT ''" },
  { table: "query_runs", column: "columns_json", ddl: "ALTER TABLE query_runs ADD COLUMN columns_json TEXT NOT NULL DEFAULT '[]'" },
  { table: "query_runs", column: "masked_columns", ddl: "ALTER TABLE query_runs ADD COLUMN masked_columns TEXT NOT NULL DEFAULT '[]'" },
  // 未被 maxRows 截断；0 表示原库还有更多数据没取（语义护栏 TRUNCATED_SOURCE 依赖它）
  { table: "query_runs", column: "is_complete", ddl: "ALTER TABLE query_runs ADD COLUMN is_complete INTEGER NOT NULL DEFAULT 1" },
  { table: "query_runs", column: "error_code", ddl: "ALTER TABLE query_runs ADD COLUMN error_code TEXT NOT NULL DEFAULT ''" },
  // 结果表是否仍在 PG 里（降级/失败/过期 GC 后置 0）
  { table: "query_runs", column: "cache_active", ddl: "ALTER TABLE query_runs ADD COLUMN cache_active INTEGER NOT NULL DEFAULT 0" },
  { table: "query_runs", column: "expires_at", ddl: "ALTER TABLE query_runs ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0" },
  // 调用凭证（pat:<last4> / conv:<id>），仅观测用，不参与访问判定
  { table: "query_runs", column: "scope_key", ddl: "ALTER TABLE query_runs ADD COLUMN scope_key TEXT NOT NULL DEFAULT ''" },
  // 产出这条结果的轮次：把「同一句提问里跑过的多次查询」聚成一堆（资产面板按轮分组）。
  // 老数据补成空串 = 归属未知，前端退化到按时间展示，不影响任何读取。
  { table: "query_runs", column: "turn_id", ddl: "ALTER TABLE query_runs ADD COLUMN turn_id TEXT NOT NULL DEFAULT ''" },
  // 导出：④⑤⑥ 之后、补探针 LIMIT 之前的那一版 SQL。老数据补空串 = 不可导出，不影响任何读取。
  { table: "query_runs", column: "export_sql", ddl: "ALTER TABLE query_runs ADD COLUMN export_sql TEXT NOT NULL DEFAULT ''" },
  // 导出：是否可当明细导出（1 = purpose=export 且 SQL 不含 GROUP BY）
  { table: "query_runs", column: "export_ready", ddl: "ALTER TABLE query_runs ADD COLUMN export_ready INTEGER NOT NULL DEFAULT 0" },
  // 提问时的**可选范围**（JSON TaskScope）：空串 = 全部可问范围。
  // 老库补成 ''，读取侧一律按「全部可问范围」解释 —— 与老数据「用户当时选过一个库」相比更宽，
  // 但老轮次已经跑完，这一列只影响回放展示里的「范围」一句，不会放宽任何已发生的权限判定。
  { table: "turns", column: "scope", ddl: "ALTER TABLE turns ADD COLUMN scope TEXT NOT NULL DEFAULT ''" },
  // 本轮**实际用到**的数据源（JSON id 数组）：老数据补 '[]'，读取侧回落到 datasource_id 单值。
  { table: "turns", column: "datasource_ids", ddl: "ALTER TABLE turns ADD COLUMN datasource_ids TEXT NOT NULL DEFAULT '[]'" },
  // 会话级可选范围：'{}' = 全部可问范围（老会话从不写这个字段，行为不变）。
  { table: "conversations", column: "scope", ddl: "ALTER TABLE conversations ADD COLUMN scope TEXT NOT NULL DEFAULT '{}'" },
];

/**
 * 字段角色枚举收敛：旧值 time/id/text/boolean → dimension。
 * 幂等：只更新仍然存在的旧值。
 */
async function migrateSemanticTypes(): Promise<number> {
  /**
   * `columns` 已在下一次迁移中被删除（见 `dropColumnsTable`）。
   * 老库首次升级时它还在，这里仍需要归一；升级完成后这段会因表不存在而跳过。
   */
  const colsExist = await client.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='columns'");
  if (colsExist.rows.length === 0) {
    // 表已删：只剩 fields 侧的归一，保持 role 取值统一
    const only = await client.execute("UPDATE fields SET role = 'measure' WHERE role = 'metric'");
    return Number(only.rowsAffected ?? 0);
  }
  // 语义类型枚举去掉了「维度」：旧的 dimension 归一为「文本」
  const r = await client.execute("UPDATE columns SET semantic_type = 'text' WHERE semantic_type = 'dimension'");
  /**
   * `columns.role` 的历史写法统一为 `measure`。
   *
   * 旧版这里写的是 `role = 'metric'`——那是 `role` 的旧取值，含义是「这一列可被聚合」，
   * 与「指标（派生字段）」完全是两回事（见 docs/field-entity-design.md §4 的术语表）。
   * 统一字段实体后 `fields.role` 走 `normalizeRole()` 归一为 `measure`，
   * 而这条 SQL 仍在往 `columns` 里写 `metric`，于是每次启动迁移都**重新制造**两表分叉
   * （实测 713 列 `columns.role='metric'` 而 `fields.role='measure'`）。
   */
  const r2 = await client.execute(
    "UPDATE columns SET role = 'measure' WHERE role IN ('none', 'metric') AND semantic_type = 'measure'",
  );
  const r3 = await client.execute(
    "UPDATE columns SET role = 'dimension' WHERE role = 'none' AND semantic_type IN ('time', 'id', 'text', 'boolean')",
  );
  /** 统一字段实体：`fields.role` 也归一，保持两表同口径（历史行可能残留 metric） */
  const r4 = await client.execute("UPDATE fields SET role = 'measure' WHERE role = 'metric'");
  return Number(r.rowsAffected ?? 0) + Number(r2.rowsAffected ?? 0) + Number(r3.rowsAffected ?? 0) + Number(r4.rowsAffected ?? 0);
}

/**
 * 已下线的表：它们的 DDL 只为「老库升级」保留，但表一旦被 drop* 删掉，
 * 再跑 ALTER / PRAGMA 校验就会报 `no such table`。
 * `migrate()` 的补列循环与 `verifySchema()` 都跳过它们。
 */
const DROPPED_TABLES = new Set([
  "columns",
  "glossary",
  "metrics",
  "semantic_terms",
  "quality_rules",
  "quality_results",
  "derived_fields",
]);

export async function migrate(): Promise<string[]> {
  const applied: string[] = [];

  /**
   * 必须先做：把老的 `datasource_id` 改名为 `left_datasource_id` 并回填 right。
   * 否则下面的补列循环会用空串默认值新增同义列，导致数据分居两列。
   */
  const relDs = await migrateRelationDatasourceIds();
  if (relDs) applied.push(`semantic_relations(${relDs} 条关联改为双端数据源，同库关系 right=left)`);

  for (const c of COLUMNS) {
    if (DROPPED_TABLES.has(c.table)) continue;
    const info = await client.execute(`PRAGMA table_info(${c.table})`);
    const has = info.rows.some((r) => String(r.name) === c.column);
    if (!has) {
      await client.execute(c.ddl);
      applied.push(`${c.table}.${c.column}`);
    }
  }
  const normalized = await migrateSemanticTypes();
  if (normalized > 0) applied.push(`columns.semantic_type(${normalized} 行归一)`);

  /**
   * 旧派生指标 → 业务口径（docs/business-definitions-design.md §5）。
   *
   * 必须排在 `purgeOrphanObjects()` **之前**：那个函数会删除孤儿表的字段实体，
   * 并被新口径的输入绑定引用着；搬完绑定之后它才知道哪些字段还得留着（停用即可）。
   * 函数本身幂等（按 legacy_* key 判重），所以每次启动都可以安全重跑。
   */
  const migratedDefs = await migrateDerivedFieldsToBusinessDefinitions();
  if (migratedDefs && migratedDefs.migrated > 0) {
    applied.push(
      `business_definitions(旧派生指标迁移 ${migratedDefs.migrated} 条，其中 ${migratedDefs.review} 条标记待复核)`,
    );
  }

  const colsWrapped = await migrateRelationColumnsToJson();
  if (colsWrapped > 0) applied.push(`semantic_relations.column(JSON 数组，${colsWrapped} 行)`);

  const grainFixed = await migrateGrainToColumnKeys();
  if (grainFixed > 0) applied.push(`objects.grain(改为粒度键，${grainFixed} 行)`);

  // 补建可能缺失的索引（新表在 ensureSchema 里建，这里兜住老库）
  for (const stmt of [
    "CREATE INDEX IF NOT EXISTS rel_left_idx ON semantic_relations(left_table_id)",
    "CREATE INDEX IF NOT EXISTS rel_right_idx ON semantic_relations(right_table_id)",
    // 多步分析：按数据源列历史（list_query_runs）、按过期时间做 GC
    "CREATE INDEX IF NOT EXISTS run_user_list_idx ON query_runs(user_id, datasource_id, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS run_gc_idx ON query_runs(expires_at) WHERE cache_active = 1",
    // 资产面板按轮次取「这一句提问跑过哪些查询」
    "CREATE INDEX IF NOT EXISTS run_turn_idx ON query_runs(turn_id) WHERE turn_id != ''",
    // AI 辅助治理：提案卡的读取路径是按会话倒序（历史对话回放）、按状态审批
    "CREATE INDEX IF NOT EXISTS gov_prop_conv_idx ON governance_proposals(conversation_id, created_at)",
    "CREATE INDEX IF NOT EXISTS gov_prop_turn_idx ON governance_proposals(turn_id)",
    "CREATE INDEX IF NOT EXISTS gov_prop_user_idx ON governance_proposals(user_id, status)",
  ]) {
    try {
      await client.execute(stmt);
    } catch {
      // 索引已存在
    }
  }

  /**
   * 拆掉「域寄生在字段标签上」的旧结构。必须在 seedDomains 之前——
   * 那个索引建在 field_tags(domain) 上，列删掉后再建索引会报 no such column。
   */
  const droppedTagDomain = await dropFieldTagsDomain();
  if (droppedTagDomain) applied.push("field_tags.domain(列已删除：业务域独立成 domains 表 + objects.domain_id)");

  /** 删掉「域寄生在标签上」时代的遗留标签（domain:*），见函数据释 */
  const droppedTags = await dropLegacyDomainTags();
  if (droppedTags > 0) applied.push(`field_tags(删除遗留的 domain:* 标签 ${droppedTags} 条)`);

  const seededDomains = await seedDomains();
  if (seededDomains > 0) applied.push(`domains(基线 ${seededDomains} 个业务域，说明待补全)`);

  const freed = await makeFieldsObjectIdNullable();
  if (freed) applied.push("fields.object_id(改为可空：兼容历史派生行；指标已迁出为 business_definitions)");

  const droppedDomain = await dropObjectsDomain();
  if (droppedDomain) applied.push(`objects.domain(已删除：业务域改由列标签推导，丢弃 ${droppedDomain} 行历史值)`);

  const droppedSens = await dropObjectsSensitivity();
  if (droppedSens) applied.push(`objects.sensitivity(已删除：无工具消费且为派生值，丢弃 ${droppedSens} 行历史值)`);

  const droppedGlossary = await dropGlossaryTable();
  if (droppedGlossary !== null) applied.push(`glossary(表已删除：术语链路下线，丢弃 ${droppedGlossary} 行)`);

  /**
   * 最后一步：删除 `columns`（上一代字段存储）。
   * 必须排在所有依赖它的迁移之后——`migrateSemanticTypes()` 仍会写 `columns.role`。
   */
  const droppedColumns = await dropColumnsTable();
  if (droppedColumns !== null) applied.push(`columns(表已删除：字段实体统一到 fields + native_fields，丢弃 ${droppedColumns} 行)`);

  /**
   * 删除旧指标表：指标的唯一形态是派生字段。
   * 旧记录无法自动转换（自由文本表达式），需在指标中心按「输入 + 公式」重建。
   */
  const droppedTerms = await dropSemanticTermsTable();
  if (droppedTerms.dropped) {
    applied.push(
      `semantic_terms(表已删除：同义词统一到表/字段的别名，${droppedTerms.moved} 条并入 objects.aliases，其余 ${droppedTerms.total - droppedTerms.moved} 条因目标已删而丢弃)`,
    );
  }

  const droppedQuality = await dropQualityTables();
  if (droppedQuality) {
    applied.push(
      `quality_rules / quality_results(表已删除：无任何工具消费，丢弃 ${droppedQuality.rules} 条规则、${droppedQuality.results} 条结果)`,
    );
  }

  /**
   * 必须排在 `purgeOrphanObjects` 之前：那个函数还在读 `semantic_tables` 统计孤儿语义记录，
   * 表删掉之后它的 SQL 会直接报错。
   */
  const mergedSemantic = await mergeSemanticTablesIntoObjects();
  if (mergedSemantic) {
    applied.push(
      `semantic_tables(表已删除：召回开关并入 objects.enabled；${mergedSemantic.total} 条记录中 ${mergedSemantic.excluded} 条为显式排除)`,
    );
  }

  const purged = await purgeOrphanObjects();
  if (purged) {
    applied.push(
      `孤儿数据清理(所属数据源已删)：表 ${purged.tables} 张 / 关联 ${purged.relations} 条 / 语义记录 ${purged.semanticTables} 条`,
    );
  }

  const droppedMetrics = await dropMetricsTable();
  if (droppedMetrics.dropped) {
    applied.push(`metrics(表已删除：指标统一为派生字段，丢弃 ${droppedMetrics.rows} 条旧记录，需人工重建)`);
  }

  /**
   * 删除旧派生指标的公式存储：它支撑的「执行期按名称展开 SQL」已整体下线，
   * 业务语义改由 `business_definitions` 承载（迁移在上述「旧派生指标 → 业务口径」一步完成）。
   */
  const droppedDerived = await dropDerivedFieldsTable();
  if (droppedDerived !== null) {
    applied.push(`derived_fields(表已删除：指标不再编译成 SQL，定义与输入绑定见 business_definitions，丢弃 ${droppedDerived} 条公式记录)`);
  }

  // 角色权限对齐当前 PERMISSIONS：清掉已下线功能的废键，补给内置角色该有的新权限
  const rolesReconciled = await reconcileRolePermissions();
  if (rolesReconciled > 0) applied.push(`roles.permissions(对齐当前权限清单，${rolesReconciled} 个角色)`);
  return applied;
}

/**
 * 删除 `objects.domain`（历史遗留的表级业务域）。
 *
 * 为什么删：它是扫描期自动归类（`guessDomain`）留下的值，写入入口关闭后只剩残留；
 * 而 `search_assets` / `get_table_detail` 仍在直读它，于是同一张表在召回工具里是「能源能耗」、
 * 在浏览工具里是「公有数据」。表级业务域的唯一来源改为**启用列标签的 domain 并集**
 * （`govern/field-assets.ts` 的 `tableDomains()`），不再需要一个列来存第二份。
 *
 * 幂等：列已不存在时直接返回 0。
 * 数据后果：丢弃有值的历史行（本库 25 行「能源能耗 / 设备物联」等）——这些域在 `field_tags`
 * 里没有对应标签，本来就只作只读展示，不参与任何召回。
 */
async function dropObjectsDomain(): Promise<number> {
  const info = await client.execute("PRAGMA table_info(objects)");
  const has = info.rows.some((r) => String(r.name) === "domain");
  if (!has) return 0;

  // SQLite 3.35+ 支持 DROP COLUMN。objects.domain 没被任何索引引用，可以直接删。
  // 更老的引擎（理论上不会出现）退化成重建表：把除 domain 之外的列拷过去。
  const version = await client.execute("SELECT sqlite_version() AS v");
  const [major, minor] = String(version.rows[0]?.v ?? "0.0").split(".").map(Number);
  const supportsDrop = major > 3 || (major === 3 && minor >= 35);

  const discarded = await client.execute("SELECT count(*) AS n FROM objects WHERE domain != ''");
  const rows = Number(discarded.rows[0]?.n ?? 0);

  if (supportsDrop) {
    await client.execute("ALTER TABLE objects DROP COLUMN domain");
  } else {
    const keep = (info.rows.map((r) => String(r.name)) as string[]).filter((n) => n !== "domain");
    const cols = keep.join(", ");
    await client.execute("ALTER TABLE objects RENAME TO objects_old");
    await client.execute(OBJECTS_DDL_WITHOUT_DOMAIN);
    await client.execute(`INSERT INTO objects (${cols}) SELECT ${cols} FROM objects_old`);
    await client.execute("DROP TABLE objects_old");
    await client.execute("CREATE UNIQUE INDEX IF NOT EXISTS objects_uq ON objects(datasource_id, schema_name, name)");
  }
  return rows;
}

/**
 * 删除 `glossary` 表（已下线的术语链路）。
 *
 * 为什么删：该表**无任何读取方**——`search_assets` / `browse_catalog` / API 路由 / 前端
 * 都不读它，权限键 `glossary:*` 也已下线（`test-permissions.ts` 在守护这一点）。
 * 它只剩下 schema 定义、DDL 建表和 seed 插入 4 条数据，属于「写了没人看」的死链路。
 * 术语的职责已收窄到：计算口径归派生字段（`derived_fields`）、业务叫法归
 * `semantic_terms`（同义词）、字段说明归 `columns.comment`，不需要第四份术语存储。
 *
 * 幂等：表已不存在时返回 null（不参与「这次迁移改了什么」的播报）。
 */
async function dropGlossaryTable(): Promise<number | null> {
  const exists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'glossary'",
  );
  if (exists.rows.length === 0) return null;
  const counted = await client.execute("SELECT count(*) AS n FROM glossary");
  const rows = Number(counted.rows[0]?.n ?? 0);
  await client.execute("DROP TABLE glossary");
  return rows;
}

async function dropColumnsTable(): Promise<number | null> {
  const exists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'columns'",
  );
  if (exists.rows.length === 0) return null;

  /**
   * 删表前先把 `columns` 里**仍是权威来源**的治理属性搬到 `fields`。
   *
   * 为什么必须先搬：`fields` 是按需创建的（第一次扫描 / 字段配置时），
   * 而 `columns` 一直由扫描全量维护。若某张表的字段实体还没建，
   * 直接删表会让这张表的治理数据（中文名 / 别名 / 标签 / 敏感级）彻底丢失。
   * 搬的规则与 `sync.ts` 一致：`fields` 侧为空才采用 `columns` 的值，绝不覆盖已有的人工结果。
   */
  const colRows = await client.execute("SELECT * FROM columns");
  const fieldRows = await client.execute("SELECT id, display_name, comment, aliases, keywords, tags, classification FROM fields");
  const byId = new Map(fieldRows.rows.map((r) => [String(r.id), r]));

  let backfilled = 0;
  for (const c of colRows.rows) {
    const columnId = String(c.id);
    const fieldId = `fld_${columnId.replace(/^col_/, "")}`;
    const f = byId.get(fieldId);
    if (!f) continue;

    const patch: Record<string, string> = {};
    const empty = (v: unknown) => !v || v === "[]" || v === "{}";
    if (empty(f.display_name) && c.display_name) patch.display_name = String(c.display_name);
    if (empty(f.comment) && c.comment) patch.comment = String(c.comment);
    if (empty(f.aliases) && !empty(c.aliases)) patch.aliases = String(c.aliases);
    if (empty(f.keywords) && !empty(c.keywords)) patch.keywords = String(c.keywords);
    if (empty(f.tags) && !empty(c.tags)) patch.tags = String(c.tags);
    if ((f.classification === "none" || !f.classification) && c.classification && c.classification !== "none") {
      patch.classification = String(c.classification);
    }
    if (Object.keys(patch).length === 0) continue;

    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(", ");
    await client.execute({ sql: `UPDATE fields SET ${sets} WHERE id = ?`, args: [...Object.values(patch), fieldId] });
    backfilled++;
  }

  const counted = await client.execute("SELECT count(*) AS n FROM columns");
  const rows = Number(counted.rows[0]?.n ?? 0);
  await client.execute("DROP INDEX IF EXISTS columns_uq");
  await client.execute("DROP TABLE columns");
  return rows;
}

/**
 * 删除 `metrics` 表（旧的指标模型）。
 *
 * 为什么删：指标的唯一形态是「派生字段」（`fields.kind = "derived"` + `derived_fields`），
 * 设计依据 docs/field-entity-design.md。旧表是另一套实现（度量列 + 聚合方式 + 自由文本表达式），
 * 与派生字段并存导致「同一个指标有两种存法」，模型和人都不知道该信哪个。
 *
 * 与派生字段的关键差别（也解释了为什么不能简单数据搬运）：
 *   - 旧模型：`agg` 让用户手选 8 种聚合，`expression` 是**自由文本**，无法解析、无法校验
 *   - 新模型：`formula` 是结构化表达式树，能类型推导、循环检测、编译成 SQL
 * 因此旧记录**无法自动转换**，只能在指标中心按「输入 + 公式」重建。
 *
 * 幂等：表已不存在时返回 null。
 */
async function dropMetricsTable(): Promise<{ dropped: boolean; rows: number }> {
  const exists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'metrics'",
  );
  if (exists.rows.length === 0) return { dropped: false, rows: 0 };
  const counted = await client.execute("SELECT count(*) AS n FROM metrics");
  const rows = Number(counted.rows[0]?.n ?? 0);
  await client.execute("DROP TABLE metrics");
  return { dropped: true, rows };
}

/** 公式树（`derived_fields.formula` 的 JSON 形态），只取迁移需要的字段 */
type LegacyFormula =
  | { op: "num"; value: number }
  | { op: "ref"; alias: string }
  | { op: "agg"; fn: string; arg?: LegacyFormula }
  | { op: "binary"; binop: "add" | "sub" | "mul" | "div"; left: LegacyFormula; right: LegacyFormula };

const LEGACY_AGG: Record<string, string> = {
  sum: "SUM",
  count: "COUNT",
  count_distinct: "COUNT(DISTINCT …)",
  avg: "AVG",
  min: "MIN",
  max: "MAX",
};

/**
 * 把旧的结构化公式渲染成**给人读的表达式文本**，作为业务口径的定义正文（§5.3）。
 *
 * 明确不做的事：
 *   - 不尝试「公式 → 自然语言」的一对一翻译。公式只描述**怎么算数**，不描述
 *     「哪些订单算数」「什么时间范围生效」「缺失值怎么办」——那些是业务语义，
 *     只能在 `description` 里由人写。机械翻译出来的句子看起来完整、实际缺语义，
 *     比留一段诚实的表达式文本更危险。
 *   - 不认识的结构直接返回 null（调用方保留原 JSON 并标记待复核），不猜。
 *
 * 输入别名形如 `v`，渲染结果里保留别名，并在下方由输入绑定解释含义。
 */
function renderFormula(node: LegacyFormula): string | null {
  const walk = (n: LegacyFormula): string | null => {
    switch (n.op) {
      case "num":
        return String(n.value);
      case "ref":
        return n.alias;
      case "agg": {
        const name = LEGACY_AGG[n.fn];
        if (!name || !n.arg) return null;
        if (n.fn === "count_distinct") {
          const inner = walk(n.arg);
          return inner === null ? null : `COUNT(DISTINCT ${inner})`;
        }
        const inner = walk(n.arg);
        return inner === null ? null : `${name}(${inner})`;
      }
      case "binary": {
        const l = walk(n.left);
        const r = walk(n.right);
        if (l === null || r === null) return null;
        const sym = { add: "+", sub: "-", mul: "*", div: "/" }[n.binop];
        return `(${l} ${sym} ${r})`;
      }
      default:
        return null;
    }
  };
  return walk(node);
}

/**
 * 把旧派生指标（`fields.kind = "derived"` + `derived_fields`）迁成业务口径（§5）。
 *
 * 迁移规则：
 *   1. 名称 / 别名 / 关键词 / 标签 / 启用状态 / 状态 / 维护人 一并搬过来；
 *   2. 输入绑定：旧 `inputs[]` 若**全部**指向原生字段，则原样迁成 `business_definition_inputs`；
 *      只要有一个输入指向另一个派生字段（旧实现允许父子指标），这条口径就没有可执行的
 *      原生字段绑定 —— 置空绑定并标记待复核，**不编造映射**（§5.4）；
 *   3. 定义正文：优先用人工写的 `description`；没有时退化为渲染后的表达式文本；
 *      两者都没有则写一句说明并标记待复核；
 *   4. 原公式 JSON 一律**附在定义末尾**（代码块），无论是否渲染成功 ——
 *      它是业务语义的唯一原始载体，丢掉就再也找不回来。
 *
 * 幂等：已迁移过的记录（`business_definitions.migrated_from` 命中）不重复插入。
 * 旧表 `derived_fields` 本身由 `dropDerivedFieldsTable()` 在最后删除。
 */
async function migrateDerivedFieldsToBusinessDefinitions(): Promise<{ migrated: number; review: number } | null> {
  const hasDerived = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'derived_fields'",
  );
  if (hasDerived.rows.length === 0) return null;

  /**
   * 幂等标记存在 `key` 上：迁移生成的口径 key 以 `legacy_` 开头且带旧字段 id，
   * 不新增列（`business_definitions` 已经够大，迁移标记不值得占一列）。
   */
  const legacyKey = (fieldId: string) => `legacy_${fieldId.replace(/^fld_/, "")}`;

  const rows = await client.execute(
    `SELECT f.id AS id, f.key AS fkey, f.display_name AS display_name, f.enabled AS enabled,
            f.aliases AS aliases, f.keywords AS keywords, f.tags AS tags,
            d.description AS description, d.formula AS formula, d.inputs AS inputs,
            d.code AS code, d.status AS status, d.owner AS owner
       FROM fields f JOIN derived_fields d ON d.field_id = f.id
      WHERE f.kind = 'derived'`,
  );
  if (rows.rows.length === 0) {
    await client.execute("DROP TABLE derived_fields");
    return { migrated: 0, review: 0 };
  }

  /** 原生字段集合：只有它们才能成为绑定，也是「这条口径能否执行」的判据 */
  const nativeRows = await client.execute("SELECT field_id FROM native_fields");
  const nativeIds = new Set(nativeRows.rows.map((r) => String(r.field_id)));

  const exist = await client.execute("SELECT key FROM business_definitions");
  const takenKeys = new Set(exist.rows.map((r) => String(r.key)));

  let migrated = 0;
  let review = 0;

  for (const r of rows.rows) {
    const fieldId = String(r.id);
    if (takenKeys.has(legacyKey(fieldId))) continue; // 已迁移过

    const parse = <T,>(raw: unknown, fallback: T): T => {
      try {
        const v = JSON.parse(String(raw ?? ""));
        return (v ?? fallback) as T;
      } catch {
        return fallback;
      }
    };

    const inputs = parse<{ alias: string; fieldId: string }[]>(r.inputs, []);
    const formula = parse<LegacyFormula | null>(r.formula, null);
    const description = String(r.description ?? "").trim();
    const rendered = formula ? renderFormula(formula) : null;

    /** 绑定只有当**每个**输入都能解析到原生字段时才完整（§2.3：口径不引用口径） */
    const allNative = inputs.length > 0 && inputs.every((i) => nativeIds.has(String(i.fieldId)));
    const brokenInputs = inputs.filter((i) => !nativeIds.has(String(i.fieldId))).map((i) => i.alias);

    const parts: string[] = [];
    if (description) parts.push(description);
    else parts.push(`【迁移说明】原派生指标未填写业务说明，以下仅为公式的机械还原，业务语义需人工补全。`);
    if (rendered) parts.push(`计算式：${rendered}`);
    if (!allNative && inputs.length === 0 && !rendered) {
      parts.push("（原记录既无说明也无可用公式）");
    }
    parts.push(
      [
        "原派生指标公式（JSON，迁移保留作原始依据）：",
        "```json",
        JSON.stringify(formula ?? {}, null, 2),
        "```",
      ].join("\n"),
    );
    if (brokenInputs.length > 0) {
      parts.push(`【待复核】输入 ${brokenInputs.join("、")} 指向的不是原生字段（旧实现允许指标引用指标），未能自动建立绑定。`);
    }

    const needsReview = !allNative || (!description && !rendered) || Boolean(r.status === "draft");

    const displayName = String(r.display_name || r.fkey || "").trim() || String(r.code || fieldId);
    const parsedAliases = parse<unknown>(r.aliases, []);
    const aliases = Array.isArray(parsedAliases) ? parsedAliases.filter((x): x is string => typeof x === "string") : [];
    const parsedKeywords = parse<unknown>(r.keywords, []);
    const keywords = Array.isArray(parsedKeywords) ? parsedKeywords.filter((x): x is string => typeof x === "string") : [];
    const parsedTags = parse<unknown>(r.tags, []);
    const tags = Array.isArray(parsedTags) ? parsedTags.filter((x): x is string => typeof x === "string") : [];

    const id = `bd_${fieldId.replace(/^fld_/, "")}`;
    await client.execute({
      sql: `INSERT INTO business_definitions
              (id, key, name, definition, aliases, keywords, tags, enabled, status, version, effective_from, owner, review_needed)
            VALUES (?,?,?,?,?,?,?,?,?,'',0,?,?)`,
      args: [
        id,
        legacyKey(fieldId),
        displayName,
        parts.join("\n\n"),
        JSON.stringify(aliases),
        JSON.stringify(keywords),
        JSON.stringify(tags),
        Number(r.enabled ?? 1),
        String(r.status ?? "draft"),
        String(r.owner ?? ""),
        needsReview ? 1 : 0,
      ],
    });

    // 只有完整的一组原生绑定才落库：残缺绑定会让口径「看起来能执行」而实际算错
    if (allNative) {
      for (let i = 0; i < inputs.length; i++) {
        await client.execute({
          sql: "INSERT INTO business_definition_inputs (id, definition_id, alias, field_id, position) VALUES (?,?,?,?,?)",
          args: [`bdi_${fieldId.replace(/^fld_/, "")}_${i}`, id, String(inputs[i].alias), String(inputs[i].fieldId), i],
        });
      }
    }

    takenKeys.add(legacyKey(fieldId));
    migrated++;
    if (needsReview) review++;
  }

  await client.execute("DROP TABLE derived_fields");
  return { migrated, review };
}

/**
 * 删除 `derived_fields`（旧派生指标的公式存储）。
 *
 * 为什么删（§5.6）：它支撑的是「指标 = 可执行派生字段」这个已被取代的产品方向，
 * 对应一整条执行期链路：`compileDerived()` 编译 → `expandDerivedFields()` 在 `execute_sql`
 * 里按名称扫描并替换 SQL。那套机制分不清指标引用、物理列名与 SQL 别名，
 * 也无法表达带条件的业务规则。现在业务语义归 `business_definitions`，
 * **平台不再把任何名称展开成 SQL**。
 *
 * 前置条件：`migrateDerivedFieldsToBusinessDefinitions()` 已经搬走需要保留的内容
 * （每一步都把原始公式 JSON 附在口径定义里）。这里只是把空壳表删掉。
 *
 * 幂等：表已不存在时返回 null。
 */
async function dropDerivedFieldsTable(): Promise<number | null> {
  const exists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'derived_fields'",
  );
  if (exists.rows.length === 0) return null;
  const counted = await client.execute("SELECT count(*) AS n FROM derived_fields");
  const rows = Number(counted.rows[0]?.n ?? 0);
  await client.execute("DROP TABLE derived_fields");
  return rows;
}

/**
 * 删除 `semantic_terms` 表（同义词表）。
 *
 * 为什么删：它表达的是「same thing, another name」，而这正是字段/表的 `aliases` 的职责。
 * 同一个概念却有两套存储、两套 UI、两条审核路径：
 *   - `semantic_terms`：独立的表 + 配置页的「同义词」卡片 + add_term/delete_term 接口
 *   - `objects.aliases` / `fields.aliases`：治理资产自身的属性，随资产一起维护
 * 结果是治理人员要在两处填同一件事，而检索侧还要维护两个来源。
 *
 * 迁移处理：表级同义词（`targetType = "table"`）先并入 `objects.aliases`；
 * 列/指标同义词由 `fields.aliases` 承载，无需搬（字段本来就允许填别名）。
 * 仅当目标表/字段**仍然存在**时才搬，指向已删数据源的脏记录直接丢弃。
 *
 * 幂等：表已不存在时返回 null。
 */
async function dropSemanticTermsTable(): Promise<{ dropped: boolean; moved: number; total: number }> {
  const exists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'semantic_terms'",
  );
  if (exists.rows.length === 0) return { dropped: false, moved: 0, total: 0 };

  const terms = await client.execute("SELECT term, target_type, target_ref, datasource_id FROM semantic_terms");
  let moved = 0;

  // ① 表级同义词 → objects.aliases
  for (const t of terms.rows) {
    if (String(t.target_type) !== "table") continue;
    const objId = String(t.target_ref);
    const term = String(t.term);
    const [o] = await client
      .execute({ sql: "SELECT aliases FROM objects WHERE id = ?", args: [objId] })
      .then((r) => r.rows as { aliases?: string }[]);
    if (!o) continue; // 目标表已不存在（指向已删数据源）→ 丢弃
    let cur: string[] = [];
    try {
      cur = JSON.parse(String(o.aliases ?? "[]")) as string[];
    } catch {
      cur = [];
    }
    if (cur.includes(term)) continue;
    await client.execute({
      sql: "UPDATE objects SET aliases = ? WHERE id = ?",
      args: [JSON.stringify([...cur, term]), objId],
    });
    moved++;
  }

  await client.execute("DROP INDEX IF EXISTS st_term_idx");
  await client.execute("DROP TABLE semantic_terms");
  return { dropped: true, moved, total: terms.rows.length };
}

/**
 * 关联关系的 `datasource_id` → 双端 `left_datasource_id` / `right_datasource_id`。
 *
 * 为什么改成对称双端：一条边天然有两个端点。只记「归属库」时，跨库关系会出现
 * 「挂在左库上、从右库看不见」的不对称，查询必须区分主端/从端。两端各记一个，
 * 查询条件统一为「任一端命中」，边本身也就对称了。
 *
 * 老数据全都是同库关系（此前 API 直接拒绝跨库），所以 right = left 是安全的。
 *
 * 幂等：`datasource_id` 不存在时返回 null。
 */
async function migrateRelationDatasourceIds(): Promise<number | null> {
  const info = await client.execute("PRAGMA table_info(semantic_relations)");
  const cols = new Set(info.rows.map((r) => String(r.name)));
  if (cols.size === 0) return null; // 表还不存在（全新库，由 DDL 直接建新结构）
  if (!cols.has("datasource_id")) return null; // 已经迁移过

  /** ① 若新列还不存在，先按旧名改名（SQLite 3.25+ 支持 RENAME COLUMN，且保留数据与索引） */
  if (!cols.has("left_datasource_id")) {
    await client.execute("ALTER TABLE semantic_relations RENAME COLUMN datasource_id TO left_datasource_id");
  } else {
    // 新列已存在（理论上不该出现）：把老列的值并过去，避免数据分居两列
    await client.execute(
      "UPDATE semantic_relations SET left_datasource_id = datasource_id WHERE left_datasource_id = ''",
    );
  }

  if (!cols.has("right_datasource_id")) {
    await client.execute(
      "ALTER TABLE semantic_relations ADD COLUMN right_datasource_id TEXT NOT NULL DEFAULT ''",
    );
  }
  /** ② 老数据一律同库：right = left */
  const filled = await client.execute(
    "UPDATE semantic_relations SET right_datasource_id = left_datasource_id WHERE right_datasource_id = ''",
  );
  const n = Number(filled.rowsAffected ?? 0);

  /** ③ 清掉旧列（新结构里没有它的位置；留着会与 left 形成两份真相） */
  if (cols.has("datasource_id")) {
    await client.execute("ALTER TABLE semantic_relations DROP COLUMN datasource_id");
  }
  return n;
}

/**
 * 把 `semantic_tables.enabled` 并入 `objects.enabled`，然后删除整张表。
 *
 * 为什么删（而不是留着当「表级召回配置」）：
 *   这张表原本是「语义模型成员表」——有记录才参与问数（fail-closed）。`e7bdae1`
 *   把召回改成页面开关后，「移出召回」的实现变成**删行**，于是它退化成
 *   「用行存在与否表达一个布尔值」。它的其余字段逐项搬走或从未落地：
 *   `timeDimension` / `defaultFilter` / `aliases` 都已在 `objects` 上，
 *   `config.defaultFilters` 与 `config.columnOverrides` 没有任何读取方
 *   （库里的 `config` 实际全是 `{}`）。
 *
 * 为什么保留语义是「有记录才召回」会更好（**但本迁移不这么做**）：
 *   那等于把 437 张从未被人工确认过的表默认放进召回。本次统一按产品决策走
 *   「默认召回、显式排除」（与 `fields.enabled` 对称），因此：
 *     - `semantic_tables` 里 `enabled = 0` 的表 → `objects.enabled = 0`（保留显式排除）
 *     - 没有记录的其余表 → `objects.enabled` 保持默认 1（纳入召回）
 *
 * 幂等：表不存在时返回 null（已迁移过）。
 */
async function mergeSemanticTablesIntoObjects(): Promise<{ total: number; excluded: number } | null> {
  const exists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'semantic_tables'",
  );
  if (exists.rows.length === 0) return null;

  const rows = await client.execute("SELECT object_id, enabled FROM semantic_tables");
  let excluded = 0;
  for (const r of rows.rows) {
    if (Number(r.enabled) === 1) continue;
    // 只有显式排除（enabled=0）才需要落库；enabled=1 与 objects 的默认值一致，无需写
    await client.execute({
      sql: "UPDATE objects SET enabled = 0 WHERE id = ?",
      args: [String(r.object_id)],
    });
    excluded++;
  }

  await client.execute("DROP TABLE semantic_tables");
  return { total: rows.rows.length, excluded };
}

/**
 * 删除质量规则相关的两张表（`quality_rules` / `quality_results`）。
 *
 * 移除理由（面向工具的设计原则）：**这块资产没有任何工具消费它**。
 * 规则能配、能跑、能看结果，但 `search_assets` / `browse_catalog` / `get_table_detail` /
 * `execute_sql` 都不读它——它既不参与召回，也不干预执行，只活在控制台的展示页里。
 * 换句话说：治理人员填了它，Agent 完全看不到；它没有改变任何一次问数的结果。
 *
 * 这与「保留但暂未接入」不同：
 *   - 真要接入（让模型知道「这张表有失败的质量规则」），前提是先有规则数据与稳定的执行链路；
 *   - 而它的关联方式是 `tableName` 字符串匹配（不是 `objectId`），表改名即静默失联，
 *     在这个基础上做接入只会把不可靠的数据喂给模型。
 * 因此先移除，等真有接入计划时再按 `objectId` 重新设计。
 *
 * 幂等：两张表都不存在时返回 null。
 */
async function dropQualityTables(): Promise<{ rules: number; results: number } | null> {
  const exists = async (name: string) => {
    const r = await client.execute({ sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", args: [name] });
    return r.rows.length > 0;
  };
  const hasRules = await exists("quality_rules");
  const hasResults = await exists("quality_results");
  if (!hasRules && !hasResults) return null;

  const count = async (name: string) => {
    if (!(await exists(name))) return 0;
    const r = await client.execute(`SELECT count(*) AS n FROM ${name}`);
    return Number(r.rows[0]?.n ?? 0);
  };
  const rules = await count("quality_rules");
  const results = await count("quality_results");

  await client.execute("DROP INDEX IF EXISTS qr_rule_idx");
  await client.execute("DROP TABLE IF EXISTS quality_results");
  await client.execute("DROP TABLE IF EXISTS quality_rules");
  return { rules, results };
}

/**
 * 清理「所属数据源已被删除」的孤儿数据。
 *
 * 成因：`/api/datasources` 的 DELETE 早期只删了 `datasources` 与 `datasource_grants`，
 * 没有级联 `objects`（数据库层也没有外键约束兜底），而删除确认框当时写的是
 * 「已扫描的表与授权会一并移除」——承诺与实现不一致。级联逻辑已补上，
 * 这里清理此前遗留的：孤儿表 → 孤儿字段 → 孤儿关联 / 语义表记录。
 *
 * 判定标准：`objects.datasource_id` 在 `datasources` 里找不到对应行。
 * 这些表此后任何工具都访问不到（连不上、不可检索），属于纯死数据。
 *
 * 幂等：没有孤儿时不做任何写入。
 */
async function purgeOrphanObjects(): Promise<{ tables: number; relations: number; semanticTables: number } | null> {
  const orphan = await client.execute(
    "SELECT id FROM objects WHERE datasource_id NOT IN (SELECT id FROM datasources)",
  );
  const tableIds = orphan.rows.map((r) => String(r.id));
  if (tableIds.length === 0) return null;

  const placeholders = tableIds.map(() => "?").join(",");

  // ① 关联关系：任一端指向孤儿表
  const relCount = await client.execute({
    sql: `SELECT count(*) AS n FROM semantic_relations
          WHERE left_table_id IN (${placeholders}) OR right_table_id IN (${placeholders})`,
    args: [...tableIds, ...tableIds],
  });
  await client.execute({
    sql: `DELETE FROM semantic_relations
          WHERE left_table_id IN (${placeholders}) OR right_table_id IN (${placeholders})`,
    args: [...tableIds, ...tableIds],
  });

  // ② 「纳入问数」记录（`semantic_tables` 已并入 objects.enabled，此处仅在老库上兜底）
  const semTableExists = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'semantic_tables'",
  );
  let semCount = 0;
  if (semTableExists.rows.length > 0) {
    const semRes = await client.execute({
      sql: `SELECT count(*) AS n FROM semantic_tables WHERE object_id IN (${placeholders})`,
      args: tableIds,
    });
    semCount = Number(semRes.rows[0]?.n ?? 0);
    await client.execute({
      sql: `DELETE FROM semantic_tables WHERE object_id IN (${placeholders})`,
      args: tableIds,
    });
  }

  // ③ 字段实体：被业务口径引用的保留并停用，其余删除
  const fieldRows = await client.execute({
    sql: `SELECT id FROM fields WHERE object_id IN (${placeholders})`,
    args: tableIds,
  });
  const fieldIds = fieldRows.rows.map((r) => String(r.id));
  if (fieldIds.length > 0) {
    /**
     * 只认**业务口径**的输入绑定。`derived_fields` 已在下线之列，
     * 它引用过谁的字段不再重要——引用方（派生指标）本身就要被迁移 / 删除。
     */
    const bdiExists = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'business_definition_inputs'",
    );
    const referenced = new Set<string>();
    if (bdiExists.rows.length > 0) {
      const dRows = await client.execute("SELECT field_id FROM business_definition_inputs");
      for (const d of dRows.rows) referenced.add(String(d.field_id));
    }
    const keep = fieldIds.filter((fid) => referenced.has(fid));
    const removable = fieldIds.filter((fid) => !referenced.has(fid));
    const ph = (n: number) => new Array(n).fill("?").join(",");
    if (keep.length) {
      await client.execute({ sql: `UPDATE fields SET enabled = 0 WHERE id IN (${ph(keep.length)})`, args: keep });
    }
    if (removable.length) {
      await client.execute({ sql: `DELETE FROM native_fields WHERE field_id IN (${ph(removable.length)})`, args: removable });
      await client.execute({ sql: `DELETE FROM fields WHERE id IN (${ph(removable.length)})`, args: removable });
    }
  }

  // ④ 孤儿表本身
  await client.execute({ sql: `DELETE FROM objects WHERE id IN (${placeholders})`, args: tableIds });

  return {
    tables: tableIds.length,
    relations: Number(relCount.rows[0]?.n ?? 0),
    semanticTables: semCount,
  };
}

/**
 * 删除 `objects.sensitivity`（表级敏感级别）。
 *
 * 移除理由（面向工具 + 概念不重复）：
 *   ① **没有任何工具读它**：`get_table_detail` / `search_assets` / `execute_sql` 都不返回它，
 *      真正的脱敏与权限判定只看列的 `fields.classification`。
 *   ② 它是**派生值**：`deriveTableSensitivity()` 把「表内列的 classification」压成 4 档，
 *      而该函数三个分支只可能产出 `internal` / `confidential`——`public` 与 `restricted`
 *      从未出现过（实测 574 张表：confidential 135 / internal 439）。
 *      留一个既不全、又没人读的派生字段，只会让人误以为表级敏感级是权威口径。
 *
 * 需要表级敏感信息时，从 `fields.classification` 实时推导即可（与业务域同一模式）。
 *
 * 幂等：列已不存在时返回 0。
 */
async function dropObjectsSensitivity(): Promise<number> {
  const info = await client.execute("PRAGMA table_info(objects)");
  if (!info.rows.some((r) => String(r.name) === "sensitivity")) return 0;

  const counted = await client.execute("SELECT count(*) AS n FROM objects WHERE sensitivity != 'internal'");
  const rows = Number(counted.rows[0]?.n ?? 0);

  const version = await client.execute("SELECT sqlite_version() AS v");
  const [major, minor] = String(version.rows[0]?.v ?? "0.0").split(".").map(Number);
  const supportsDrop = major > 3 || (major === 3 && minor >= 35);

  if (supportsDrop) {
    await client.execute("ALTER TABLE objects DROP COLUMN sensitivity");
  } else {
    // 老引擎兜底：重建表并拷贝其余列
    const keep = info.rows.map((r) => String(r.name)).filter((n) => n !== "sensitivity");
    const cols = keep.join(", ");
    await client.execute("ALTER TABLE objects RENAME TO objects_old");
    await client.execute(OBJECTS_DDL_WITHOUT_DOMAIN);
    await client.execute(`INSERT INTO objects (${cols}) SELECT ${cols} FROM objects_old`);
    await client.execute("DROP TABLE objects_old");
    await client.execute("CREATE UNIQUE INDEX IF NOT EXISTS objects_uq ON objects(datasource_id, schema_name, name)");
  }
  return rows;
}

/** 老引擎兜底用的 objects 建表语句（与 ddl.ts 保持一致，不含 domain） */
const OBJECTS_DDL_WITHOUT_DOMAIN = `CREATE TABLE objects (
  id TEXT PRIMARY KEY,
  datasource_id TEXT NOT NULL,
  schema_name TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'table',
  comment TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  row_count REAL,
  size_bytes REAL,
  owner TEXT NOT NULL DEFAULT '',
  certified INTEGER NOT NULL DEFAULT 0,
  popularity INTEGER NOT NULL DEFAULT 0,
  last_synced_at INTEGER NOT NULL DEFAULT (unixepoch()),
  synced_comment TEXT NOT NULL DEFAULT '',
  time_dimension TEXT NOT NULL DEFAULT '',
  default_filter TEXT NOT NULL DEFAULT '[]',
  grain TEXT NOT NULL DEFAULT '[]',
  grain_note TEXT NOT NULL DEFAULT '',
  missing INTEGER NOT NULL DEFAULT 0
)`;

/**
 * 删除 `field_tags.domain`：业务域不再寄生在字段标签上。
 *
 * 为什么删：8/9 的标签 domain 就等于自己的名字（`domain:trade` / 销售交易 / 销售交易），
 * 纯冗余；而且域需要承载描述、边界、核心实体这些对模型有价值的信息，
 * 标签上的一个字符串装不下。域现在是 `domains` 表 + `objects.domain_id`。
 *
 * 数据不迁移（产品决定从空开始）：旧的 domain 值只是基线词表的回响，不是真实治理结论。
 *
 * 幂等：列不存在时返回 false。
 */
async function dropFieldTagsDomain(): Promise<boolean> {
  const info = await client.execute("PRAGMA table_info(field_tags)");
  if (info.rows.length === 0) return false;
  if (!info.rows.some((r) => String(r.name) === "domain")) return false;
  // 索引先删：SQLite 的 DROP COLUMN 遇到被索引的列会拒绝
  await client.execute("DROP INDEX IF EXISTS field_tags_domain_idx");
  await client.execute("ALTER TABLE field_tags DROP COLUMN domain");
  return true;
}

/**
 * 清理遗留的 `domain:*` 标签。
 *
 * 那 8 条（domain:trade / domain:customer / …）是「域寄生在标签上」时代的残留：
 * 它们的 key 里写着 domain、name 就是域的名字。域独立成 `domains` 表之后，
 * 它们既不是域、也不描述任何字段的业务含义，留着只会让后来的人以为二者还有关系。
 *
 * 只删 key 以 `domain:` 开头的**且没有任何字段在用**的标签：
 * 万一有人真给字段挂过，宁可留着让人看见，也不要静默把字段的标签打掉。
 *
 * 幂等：没有可删的返回 0。从未强推基线词表——新库由使用者在「标签管理」里按需建。
 */
async function dropLegacyDomainTags(): Promise<number> {
  const info = await client.execute("PRAGMA table_info(field_tags)");
  if (info.rows.length === 0) return 0;

  const rows = await client.execute("SELECT key FROM field_tags WHERE key LIKE 'domain:%'");
  if (rows.rows.length === 0) return 0;

  /** 有字段在用就跳过：删标签等于把那些字段的业务标注抹掉 */
  const used = await client.execute("SELECT tags FROM fields WHERE tags != '[]'");
  const inUse = new Set<string>();
  for (const r of used.rows) {
    try {
      for (const k of JSON.parse(String(r.tags ?? "[]")) as string[]) inUse.add(k);
    } catch {
      // 坏数据忽略：不影响其余标签的清理
    }
  }

  let removed = 0;
  for (const r of rows.rows) {
    const key = String(r.key);
    if (inUse.has(key)) continue;
    await client.execute({ sql: "DELETE FROM field_tags WHERE key = ?", args: [key] });
    removed++;
  }
  return removed;
}

/**
 * 业务域基线：新建库时写入几个空的域，作为「域」概念的起点。
 *
 * `description` 是空的——需要治理人员按自己的业务补。空说明的域对模型价值很低
 * （它只看到一个名字），所以界面上应把「没写说明的域」标出来。
 *
 * 幂等：按 key 去重，已存在的跳过（绝不覆盖人工填写的说明与核心实体）。
 */
async function seedDomains(): Promise<number> {
  const info = await client.execute("PRAGMA table_info(domains)");
  if (info.rows.length === 0) return 0;
  let added = 0;
  for (let i = 0; i < DOMAIN_SEEDS.length; i++) {
    const d = DOMAIN_SEEDS[i];
    const exists = await client.execute({ sql: "SELECT id FROM domains WHERE key = ?", args: [d.key] });
    if (exists.rows.length > 0) continue;
    await client.execute({
      sql: "INSERT INTO domains (id, key, name, description, core_entities, enabled, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', 1, ?, unixepoch(), unixepoch())",
      args: [`dom_${d.key}`, d.key, d.name, d.description, i],
    });
    added++;
  }
  return added;
}

/**
 * 校验「库里的表结构」是否满足「代码的期望」。
 *
 * 为什么要做这件事：drizzle 的 `select()` 会列出 schema.ts 里声明的**全部**列，
 * 而 SQLite 的补列依赖 migrate.ts —— 只要迁移没跑（老库 / 热更新没重启 / 迁移静默失败），
 * 就会在**第一次打开相关页面**时抛 `no such column`，而不是在启动时。
 *
 * 返回缺失的 `表.列` 列表；空数组表示结构一致。
 */
export async function verifySchema(): Promise<string[]> {
  const missing: string[] = [];
  const byTable = new Map<string, string[]>();
  for (const c of COLUMNS) {
    byTable.set(c.table, [...(byTable.get(c.table) ?? []), c.column]);
  }
  for (const [table, wanted] of byTable) {
    // 已下线的表不该再被校验：它们的 COLUMNS 条目只为「老库升级」保留
    if (DROPPED_TABLES.has(table)) continue;
    const info = await client.execute(`PRAGMA table_info(${table})`);
    if (info.rows.length === 0) {
      missing.push(`${table}（整表缺失）`);
      continue;
    }
    const have = new Set(info.rows.map((r) => String(r.name)));
    for (const col of wanted) if (!have.has(col)) missing.push(`${table}.${col}`);
  }
  // 独立建表（不通过 COLUMNS 补列）的关键表
  for (const t of ["field_tags", "business_definitions", "business_definition_inputs", "governance_proposals"]) {
    const info = await client.execute(`PRAGMA table_info(${t})`);
    if (info.rows.length === 0) missing.push(`${t}（整表缺失）`);
  }
  return missing;
}

/**
 * 关联关系的关联列：从裸列名迁移成 JSON 数组。
 *
 * 旧格式：left_column = 'customer_id'
 * 新格式：left_column = '["customer_id"]'（复合键则是多元素）
 * 幂等：只处理不以 '[' 开头的值。
 */
async function migrateRelationColumnsToJson(): Promise<number> {
  let touched = 0;
  const info = await client.execute("PRAGMA table_info(semantic_relations)");
  if (info.rows.length === 0) return 0;

  // 旧的唯一索引按单列建，复合键改造后不再适用（且会让多列写入冲突），先删掉
  await client.execute("DROP INDEX IF EXISTS rel_edge_uq").catch(() => undefined);

  const rows = await client.execute("SELECT id, left_column, right_column FROM semantic_relations");
  for (const r of rows.rows) {
    const left = String(r.left_column ?? "");
    const right = String(r.right_column ?? "");
    if (left.startsWith("[") && right.startsWith("[")) continue;
    const wrap = (v: string) => JSON.stringify(v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
    await client.execute({
      sql: "UPDATE semantic_relations SET left_column = ?, right_column = ? WHERE id = ?",
      args: [wrap(left), wrap(right), String(r.id)],
    });
    touched++;
  }
  return touched;
}

/**
 * 业务粒度：从「自由文本」改造成「选列得到的粒度键」。
 *
 * 早期版本把 grain 存成一句话（如「一行 = 一个订单（order_id）」），现在改成 JSON string[]。
 * SQLite 不支持改列类型，所以这里做**列重建**；重建前的历史文本搬到 grain_note，
 * 粒度键留空由治理人员重新勾选——文本里写没写列名无法可靠判定，宁可不猜。
 *
 * 幂等：只有 grain 列仍是自由文本（默认值不是 '[]'）时才重建。
 * 注意：本函数在 COLUMNS 补列循环之后执行，此时 grain_note 一定已存在。
 */
async function migrateGrainToColumnKeys(): Promise<number> {
  const info = await client.execute("PRAGMA table_info(objects)");
  const grainCol = info.rows.find((r) => String(r.name) === "grain");
  if (!grainCol) return 0;
  if (String(grainCol.dflt_value ?? "") === "'[]'") return 0; // 已是粒度键格式

  const legacyRows = await client.execute("SELECT count(*) AS n FROM objects WHERE grain <> ''");
  const legacy = Number(legacyRows.rows[0]?.n ?? 0);

  // 历史文本原样作为补充说明（已是合法数组的当然是空值，不会命中）
  await client.execute(
    "UPDATE objects SET grain_note = trim(grain) WHERE grain <> '' AND trim(grain) <> '[]'",
  );
  await client.execute("ALTER TABLE objects DROP COLUMN grain");
  await client.execute("ALTER TABLE objects ADD COLUMN grain TEXT NOT NULL DEFAULT '[]'");
  return legacy;
}

/**
 * 清理早期版本用词典「机翻」写进 display_name 的名称。
 *
 * 判定方式：把「表名原始片段」与「词典中文」拼成词表，如果显示名能被完整切成这些片段
 * （且至少含一个中文），说明它是 humanize() 的产物 —— 人工填写的名字（如「订单事实表」）
 * 无法由表名片段组成，因此不会被误删。
 */
export async function cleanMachineTranslatedNames(dryRun = false): Promise<{ id: string; name: string; displayName: string }[]> {
  const rows = await client.execute("SELECT id, name, display_name FROM objects WHERE display_name <> ''");
  const cleaned: { id: string; name: string; displayName: string }[] = [];
  for (const r of rows.rows) {
    const tableName = String(r.name);
    const display = String(r.display_name);
    if (!/[\u4e00-\u9fa5]/.test(display)) continue;

    // 候选片段：表名拆词 + 词典中文 + 纯数字
    const words = tableName.toLowerCase().split(/[_.\-\s]+/).filter(Boolean);
    const tokens = new Set<string>([...words, ...Object.values(CN_WORDS), ...words.filter((w) => /^\d+$/.test(w))]);
    // 先按表名里的长词优先切分，避免短词误切
    // 先尝试独立单词组合，再尝试词典替换（表名单词 + 中文）两种可能
    const ordered = Array.from(tokens).sort((a, b) => b.length - a.length);
    const wordTokens = new Set([...words, ...Object.values(CN_WORDS)]);

    // a) 纯单词拼接（如 word1 + word2）
    const cutBy = (pool: string[]) => {
      let text = display.toLowerCase();
      let zh = false;
      while (text.length > 0) {
        const hit = pool.find((t) => text.startsWith(t));
        if (!hit) return false;
        if (/[\u4e00-\u9fa5]/.test(hit)) zh = true;
        text = text.slice(hit.length);
      }
      return zh;
    };
    const okWords = cutBy(Array.from(wordTokens).sort((a, b) => b.length - a.length));
    const okMixed = cutBy(ordered);
    if (okWords || okMixed) {
      cleaned.push({ id: String(r.id), name: tableName, displayName: display });
      if (!dryRun) await client.execute({ sql: "UPDATE objects SET display_name = '' WHERE id = ?", args: [String(r.id)] });
    }
  }
  return cleaned;
}

/**
 * 把 `fields.object_id` 从 NOT NULL 改为可空。
 *
 * 历史原因：指标曾是「派生字段」，由多个表的字段组合计算得出、**不归属任何单张表**，
 * 所以它的 object_id 为 null。指标现已迁出为独立的 `business_definitions`，
 * 新数据里不会再有空 object_id；但**已存在的旧行**仍有 null，
 * 而 NOT NULL 约束会让它们在下一次扫描 upsert 时炸掉。SQLite 不支持直接改列约束，
 * 只能重建表。
 * 该迁移幂等：已是可空时直接返回 false。
 */
async function makeFieldsObjectIdNullable(): Promise<boolean> {
  const info = await client.execute("PRAGMA table_info(fields)");
  const col = info.rows.find((r) => String(r.name) === "object_id");
  if (!col || Number(col.notnull) === 0) return false;

  await client.execute("ALTER TABLE fields RENAME TO fields_old");
  await client.execute(`CREATE TABLE fields (
    id TEXT PRIMARY KEY,
    object_id TEXT,
    key TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'native',
    display_name TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    data_type TEXT NOT NULL DEFAULT '',
    semantic_type TEXT NOT NULL DEFAULT 'unknown',
    role TEXT NOT NULL DEFAULT 'none',
    enabled INTEGER NOT NULL DEFAULT 1,
    classification TEXT NOT NULL DEFAULT 'none',
    aliases TEXT NOT NULL DEFAULT '[]',
    keywords TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
  await client.execute("INSERT INTO fields SELECT * FROM fields_old");
  await client.execute("DROP TABLE fields_old");
  // 原生字段在同表内 key 唯一（部分索引：object_id 为空的历史派生行不参与）
  await client.execute("CREATE UNIQUE INDEX IF NOT EXISTS fields_uq ON fields(object_id, key) WHERE object_id IS NOT NULL");
  await client.execute("CREATE INDEX IF NOT EXISTS fields_kind_idx ON fields(kind)");
  return true;
}

/**
 * 把已落库角色的权限清单对齐到当前代码。
 *
 * 为什么需要：`roles.permissions` 是**落库的 JSON 快照**，而权限清单在
 * `validation.ts` 里随功能演进。删功能时（如原 `glossary:*` 术语链路下线）旧键会留在库里；
 * 加功能时（如 `data:export` / `settings:write`）老库里的角色又拿不到新键。
 * 结果是「一个角色既有一半废键、又缺一半新能力」，而 `can()` 只做包含判断，不会报错，
 * 只表现为「某个按钮点了没反应 / 某个接口 403」，极难排查（管理员因为 `isAdmin` 短路看不出问题）。
 *
 * 处理方式：
 *   - **废弃键**（不在当前 `PERMISSIONS` 里）→ 直接删除，它们已不对应任何能力；
 *   - **新增键**（当前有、角色没有）→ 只补给「内置角色」（key 在 `BUILTIN_ROLES` 里），
 *     且按该角色的**功能定位**增量补，而不是统一全给（否则「只读访客」会突然能改治理资产）。
 *
 * 幂等：没有任何变化时返回 0，不写库。
 */
const BUILTIN_ROLE_UPGRADES: Record<string, string[]> = {
  // 内置角色 → 新增功能时默认应获得的权限
  admin: [],
  analyst: ["data:export"],
  biz_user: ["data:export"],
  viewer: [],
  demo_full_access: [],
};

async function reconcileRolePermissions(): Promise<number> {
  const { PERMISSIONS } = await import("../validation");
  const valid = new Set(Object.keys(PERMISSIONS));
  let changed = 0;

  const rows = await client.execute("SELECT id, key, permissions FROM roles");
  for (const row of rows.rows) {
    const key = String(row.key);
    const id = String(row.id);
    let current: string[];
    try {
      const parsed = JSON.parse(String(row.permissions ?? "[]"));
      if (!Array.isArray(parsed)) continue;
      current = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      continue;
    }

    const kept = current.filter((p) => valid.has(p));
    const additions = (BUILTIN_ROLE_UPGRADES[key] ?? []).filter((p) => !kept.includes(p));
    const next = [...kept, ...additions];

    // 顺序无关，按集合比较，避免每次都写库
    const same = next.length === current.length && next.every((p) => current.includes(p));
    if (same) continue;

    await client.execute({
      sql: "UPDATE roles SET permissions = ? WHERE id = ?",
      args: [JSON.stringify(next), id],
    });
    changed++;
  }
  return changed;
}
