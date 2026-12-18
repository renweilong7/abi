/**
 * DDL —— 由 schema.ts 手工映射，保持与 drizzle schema 一一对应。
 * 使用 IF NOT EXISTS，可重复执行；启动钩子与初始化脚本用它初始化空库。
 *
 * 平台库已切到 PostgreSQL；时间戳仍是 INTEGER 秒（与 schema.ts 的 integer 列一一对应），
 * 默认值用 `FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER` 而不是 SQLite 的 unixepoch()。
 */
export const DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE TABLE IF NOT EXISTS roles (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    permissions TEXT NOT NULL DEFAULT '[]',
    is_system INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE TABLE IF NOT EXISTS user_roles (
    user_id TEXT NOT NULL,
    role_id TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS user_roles_uq ON user_roles(user_id, role_id)`,
  `CREATE TABLE IF NOT EXISTS scopes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    row_rules TEXT NOT NULL DEFAULT '[]',
    column_rules TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE TABLE IF NOT EXISTS datasource_grants (
    id TEXT PRIMARY KEY,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    datasource_id TEXT NOT NULL,
    table_pattern TEXT NOT NULL DEFAULT '*',
    effect TEXT NOT NULL DEFAULT 'allow',
    scope_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS grant_subject_idx ON datasource_grants(subject_type, subject_id)`,
  `CREATE TABLE IF NOT EXISTS datasources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    config TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'unknown',
    status_message TEXT NOT NULL DEFAULT '',
    last_tested_at INTEGER,
    last_scan_at INTEGER,
    default_scope_id TEXT,
    default_domain_id TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE TABLE IF NOT EXISTS scan_runs (
    id TEXT PRIMARY KEY,
    datasource_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    mode TEXT NOT NULL DEFAULT 'metadata',
    tables_found INTEGER NOT NULL DEFAULT 0,
    tables_added INTEGER NOT NULL DEFAULT 0,
    tables_removed INTEGER NOT NULL DEFAULT 0,
    columns_found INTEGER NOT NULL DEFAULT 0,
    profiled_tables INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    log TEXT NOT NULL DEFAULT '[]',
    started_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    finished_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS scan_ds_idx ON scan_runs(datasource_id)`,
  `CREATE TABLE IF NOT EXISTS objects (
    id TEXT PRIMARY KEY,
    datasource_id TEXT NOT NULL,
    schema_name TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'table',
    comment TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    aliases TEXT NOT NULL DEFAULT '[]',
    keywords TEXT NOT NULL DEFAULT '[]',
    row_count DOUBLE PRECISION,
    size_bytes DOUBLE PRECISION,
    owner TEXT NOT NULL DEFAULT '',
    certified INTEGER NOT NULL DEFAULT 0,
    popularity INTEGER NOT NULL DEFAULT 0,
    last_synced_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    synced_comment TEXT NOT NULL DEFAULT '',
    time_dimension TEXT NOT NULL DEFAULT '',
    default_filter TEXT NOT NULL DEFAULT '[]',
    grain TEXT NOT NULL DEFAULT '[]',
    grain_note TEXT NOT NULL DEFAULT '',
    missing INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    domain_id TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS objects_uq ON objects(datasource_id, schema_name, name)`,

  /* ---- 统一字段实体（见 docs/field-entity-design.md）—— 原生列与指标的共同父实体 ---- */
  `CREATE TABLE IF NOT EXISTS fields (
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
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  // 原生字段在同表内 key 唯一；派生字段不归属表，不参与该约束
  `CREATE UNIQUE INDEX IF NOT EXISTS fields_uq ON fields(object_id, key) WHERE object_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS fields_kind_idx ON fields(kind)`,
  `CREATE TABLE IF NOT EXISTS native_fields (
    field_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_pk INTEGER NOT NULL DEFAULT 0,
    is_nullable INTEGER NOT NULL DEFAULT 1,
    stats TEXT NOT NULL DEFAULT '{}',
    synced_comment TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS native_fields_name_idx ON native_fields(name)`,
  /**
   * 业务口径（docs/business-definitions-design.md §4）
   *
   * 与 `derived_fields`（已删除）的根本区别：这里**没有公式、没有归属表**。
   * 定义是一段给人 / 给模型读的文本，输入绑定只是「定义里的变量 → 原生字段」的映射。
   */
  `CREATE TABLE IF NOT EXISTS business_definitions (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    definition TEXT NOT NULL DEFAULT '',
    aliases TEXT NOT NULL DEFAULT '[]',
    keywords TEXT NOT NULL DEFAULT '[]',
    tags TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'draft',
    version TEXT NOT NULL DEFAULT '',
    effective_from INTEGER NOT NULL DEFAULT 0,
    owner TEXT NOT NULL DEFAULT '',
    review_needed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS business_definitions_enabled_idx ON business_definitions(enabled)`,
  `CREATE TABLE IF NOT EXISTS business_definition_inputs (
    id TEXT PRIMARY KEY,
    definition_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    field_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS bdi_definition_idx ON business_definition_inputs(definition_id)`,
  `CREATE INDEX IF NOT EXISTS bdi_field_idx ON business_definition_inputs(field_id)`,
  `CREATE TABLE IF NOT EXISTS semantic_relations (
    id TEXT PRIMARY KEY,
    left_datasource_id TEXT NOT NULL,
    left_table_id TEXT NOT NULL,
    left_column TEXT NOT NULL DEFAULT '[]',
    right_datasource_id TEXT NOT NULL,
    right_table_id TEXT NOT NULL,
    right_column TEXT NOT NULL DEFAULT '[]',
    join_type TEXT NOT NULL DEFAULT 'left',
    cardinality TEXT NOT NULL DEFAULT 'many_to_one',
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'manual',
    constraint_name TEXT NOT NULL DEFAULT '',
    conditions TEXT NOT NULL DEFAULT '[]',
    role TEXT NOT NULL DEFAULT 'join',
    display_columns TEXT NOT NULL DEFAULT '[]',
    description TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS rel_left_idx ON semantic_relations(left_table_id)`,
  `CREATE INDEX IF NOT EXISTS rel_right_idx ON semantic_relations(right_table_id)`,
  /**
   * 业务域：表级归属的唯一来源（`objects.domain_id` 指向这里）。
   * description 要写清边界（「做什么 / 【不含】什么」），那是模型判断是否落在本域的主要依据。
   */
  `CREATE TABLE IF NOT EXISTS domains (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    core_entities TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE TABLE IF NOT EXISTS field_tags (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE TABLE IF NOT EXISTS model_configs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'openai-compatible',
    base_url TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '',
    temperature DOUBLE PRECISION NOT NULL DEFAULT 0,
    max_tokens INTEGER NOT NULL DEFAULT 2048,
    is_default INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unknown',
    status_message TEXT NOT NULL DEFAULT '',
    last_tested_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '新的问数',
    -- 会话模式：ask（智能问数）| govern（资产治理）| chart（AI 建图）。老库由 migrate.ts 补列
    mode TEXT NOT NULL DEFAULT 'ask',
    scope TEXT NOT NULL DEFAULT '{}',
    context TEXT NOT NULL DEFAULT '{}',
    clarify_checkpoint TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS conv_user_idx ON conversations(user_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS query_runs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    user_id TEXT NOT NULL,
    datasource_id TEXT,
    question TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'success',
    sql_text TEXT NOT NULL DEFAULT '',
    guarded_sql TEXT NOT NULL DEFAULT '',
    row_count INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    tokens INTEGER NOT NULL DEFAULT 0,
    context_used TEXT NOT NULL DEFAULT '{}',
    error_message TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    -- 多步分析：结果表台账（见 docs/multi-step-analysis-landing.md §2.1）
    source_run_ids TEXT NOT NULL DEFAULT '[]',
    source_tables TEXT NOT NULL DEFAULT '[]',
    label TEXT NOT NULL DEFAULT '',
    columns_json TEXT NOT NULL DEFAULT '[]',
    masked_columns TEXT NOT NULL DEFAULT '[]',
    is_complete INTEGER NOT NULL DEFAULT 1,
    error_code TEXT NOT NULL DEFAULT '',
    cache_active INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL DEFAULT 0,
    scope_key TEXT NOT NULL DEFAULT '',
    -- 产出这条结果的轮次 / 导出 SQL 与可导出标记
    turn_id TEXT NOT NULL DEFAULT '',
    export_sql TEXT NOT NULL DEFAULT '',
    export_ready INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS run_user_idx ON query_runs(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS run_user_list_idx ON query_runs(user_id, datasource_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS run_gc_idx ON query_runs(expires_at) WHERE cache_active = 1`,
  // 资产面板按轮次取「这一句提问跑过哪些查询」
  `CREATE INDEX IF NOT EXISTS run_turn_idx ON query_runs(turn_id) WHERE turn_id != ''`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    actor_name TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    target_type TEXT NOT NULL DEFAULT '',
    target_id TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS audit_time_idx ON audit_logs(created_at)`,
  `CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    question TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT '',
    datasource_ids TEXT NOT NULL DEFAULT '[]',
    datasource_id TEXT NOT NULL DEFAULT '',
    datasource_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'running',
    summary TEXT NOT NULL DEFAULT '',
    explanation TEXT NOT NULL DEFAULT '',
    steps TEXT NOT NULL DEFAULT '[]',
    phases TEXT NOT NULL DEFAULT '[]',
    outcome TEXT NOT NULL DEFAULT '',
    trace TEXT NOT NULL DEFAULT '[]',
    agent_messages TEXT NOT NULL DEFAULT '[]',
    error TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS turns_conv_idx ON turns(conversation_id, seq)`,
  `CREATE INDEX IF NOT EXISTS turns_user_idx ON turns(user_id, created_at)`,
  /* AI 辅助治理：提案持久化（docs/ai-governance-design.md §5.2）。
     `conversations.mode` 不走这里——它是老表补列，见 migrate.ts 的 COLUMNS。 */
  `CREATE TABLE IF NOT EXISTS governance_proposals (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    operations_json TEXT NOT NULL,
    preview_json TEXT NOT NULL,
    before_snapshot_json TEXT NOT NULL DEFAULT '[]',
    user_edits_json TEXT NOT NULL DEFAULT '{}',
    error_message TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    resolved_at INTEGER,
    reverted_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS gov_prop_conv_idx ON governance_proposals(conversation_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS gov_prop_turn_idx ON governance_proposals(turn_id)`,
  `CREATE INDEX IF NOT EXISTS gov_prop_user_idx ON governance_proposals(user_id, status)`,
  `CREATE TABLE IF NOT EXISTS personal_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    last4 TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    last_used_at INTEGER,
    expires_at INTEGER,
    revoked_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS pat_user_idx ON personal_tokens(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS agent_artifacts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL DEFAULT '',
    turn_id TEXT NOT NULL DEFAULT '',
    source_path TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    content BYTEA NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS agent_artifacts_turn_path_uq ON agent_artifacts(turn_id, source_path)`,
  `CREATE INDEX IF NOT EXISTS agent_artifacts_user_idx ON agent_artifacts(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS agent_artifacts_conv_idx ON agent_artifacts(conversation_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '{}',
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,

  /* ---- 个人看板 ---- */
  `CREATE TABLE IF NOT EXISTS charts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    datasource_id TEXT NOT NULL,
    query_json TEXT NOT NULL,
    chart_json TEXT NOT NULL,
    columns_json TEXT NOT NULL DEFAULT '[]',
    meta_json TEXT NOT NULL DEFAULT '{}',
    health_json TEXT NOT NULL DEFAULT '{}',
    current_version INTEGER NOT NULL DEFAULT 1,
    deleted_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS charts_user_idx ON charts(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS charts_user_deleted_idx ON charts(user_id, deleted_at, created_at)`,
  `ALTER TABLE charts ADD COLUMN IF NOT EXISTS columns_json TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE charts ADD COLUMN IF NOT EXISTS health_json TEXT NOT NULL DEFAULT '{}'`,
  `ALTER TABLE charts ADD COLUMN IF NOT EXISTS deleted_at INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS chart_versions (
    id TEXT PRIMARY KEY,
    chart_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    spec_json TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_type TEXT NOT NULL DEFAULT 'agent',
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chart_versions_uq ON chart_versions(chart_id, version)`,
  `CREATE INDEX IF NOT EXISTS chart_versions_chart_idx ON chart_versions(chart_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS chart_definition_refs (
    id TEXT PRIMARY KEY,
    chart_id TEXT NOT NULL,
    chart_version INTEGER NOT NULL,
    definition_id TEXT NOT NULL,
    definition_key TEXT NOT NULL DEFAULT '',
    definition_name TEXT NOT NULL DEFAULT '',
    definition_version TEXT NOT NULL DEFAULT '',
    semantic_hash TEXT NOT NULL,
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chart_def_refs_uq ON chart_definition_refs(chart_id, definition_id)`,
  `CREATE INDEX IF NOT EXISTS chart_def_refs_def_idx ON chart_definition_refs(definition_id)`,
  `CREATE TABLE IF NOT EXISTS dashboards (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '我的看板',
    is_default INTEGER NOT NULL DEFAULT 1,
    layout_rev INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS dashboards_user_idx ON dashboards(user_id)`,
  `CREATE TABLE IF NOT EXISTS dashboard_items (
    id TEXT PRIMARY KEY,
    dashboard_id TEXT NOT NULL,
    chart_id TEXT NOT NULL,
    x INTEGER NOT NULL DEFAULT 0,
    y INTEGER NOT NULL DEFAULT 0,
    w INTEGER NOT NULL DEFAULT 12,
    h INTEGER NOT NULL DEFAULT 8,
    visible INTEGER NOT NULL DEFAULT 1,
    pinned_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS dashboard_items_uq ON dashboard_items(dashboard_id, chart_id)`,
  `CREATE INDEX IF NOT EXISTS dashboard_items_dashboard_idx ON dashboard_items(dashboard_id)`,
  `CREATE TABLE IF NOT EXISTS chart_runs (
    id TEXT PRIMARY KEY,
    chart_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    filters_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'success',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    row_count INTEGER NOT NULL DEFAULT 0,
    error_code TEXT NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    executed_sql TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
  )`,
  `CREATE INDEX IF NOT EXISTS chart_runs_chart_idx ON chart_runs(chart_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS chart_runs_user_idx ON chart_runs(user_id, created_at)`,
];

export async function ensureSchema(run: (sql: string) => Promise<unknown>) {
  for (const stmt of DDL) await run(stmt);
}
