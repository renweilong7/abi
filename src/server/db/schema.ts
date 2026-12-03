/**
 * ABI 平台元数据库（SQLite / libSQL）
 *
 * 系统自身的数据存放于此，业务数据仍保存在被纳管的各类数据源里。
 * 表结构即平台的核心领域模型：
 *   组织与权限  users / roles / user_roles / scopes / datasource_grants
 *   数据接入    datasources / scan_runs
 *   数据目录    objects / columns（扫描而来）
 *   数据治理    glossary / metrics / metric_fields / quality_rules / quality_results
 *   语义层      semantic_tables / semantic_relations / semantic_terms
 *   智能问数    model_configs / conversations / messages / query_runs
 */
import { sqliteTable, text, integer, real, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

const now = sql`(unixepoch())`;
const id = () => text("id").primaryKey();

/* ------------------------------------------------------------------ 组织与权限 */

export const users = sqliteTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  status: text("status").notNull().default("active"), // active | disabled
  isAdmin: integer("is_admin").notNull().default(0),
  createdAt: integer("created_at").notNull().default(now),
});

export const roles = sqliteTable("roles", {
  id: id(),
  key: text("key").notNull().unique(), // system 角色保留 key
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  permissions: text("permissions").notNull().default("[]"), // JSON string[]
  isSystem: integer("is_system").notNull().default(0),
  createdAt: integer("created_at").notNull().default(now),
});

export const userRoles = sqliteTable(
  "user_roles",
  {
    userId: text("user_id").notNull(),
    roleId: text("role_id").notNull(),
  },
  (t) => [uniqueIndex("user_roles_uq").on(t.userId, t.roleId)],
);

/**
 * 数据范围（Data Scope）：控制“看得见哪些行 / 哪些列”。
 * 行级：按 datasource 上的字段注入 WHERE（例如 org = '华东'）
 * 列级：对敏感类字段做遮蔽（mask）或直接禁止（deny）
 */
export const scopes = sqliteTable("scopes", {
  id: id(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  rowRules: text("row_rules").notNull().default("[]"), // JSON RowRule[]
  columnRules: text("column_rules").notNull().default("[]"), // JSON ColumnRule[]
  createdAt: integer("created_at").notNull().default(now),
});

/** 数据集授权：用户/角色 能问哪些 datasource 的哪些 table（table 为 * 表示整库） */
export const datasourceGrants = sqliteTable(
  "datasource_grants",
  {
    id: id(),
    subjectType: text("subject_type").notNull(), // user | role
    subjectId: text("subject_id").notNull(),
    datasourceId: text("datasource_id").notNull(),
    tablePattern: text("table_pattern").notNull().default("*"), // 表名或 schema.table 或 *
    effect: text("effect").notNull().default("allow"), // allow | deny
    scopeId: text("scope_id"),
  },
  (t) => [index("grant_subject_idx").on(t.subjectType, t.subjectId)],
);

/* ------------------------------------------------------------------ 数据接入 */

export const datasources = sqliteTable("datasources", {
  id: id(),
  name: text("name").notNull(),
  type: text("type").notNull(), // clickhouse | mysql | postgresql | sqlite
  description: text("description").notNull().default(""),
  /** JSON 连接配置，密码字段加密后写入 */
  config: text("config").notNull().default("{}"),
  status: text("status").notNull().default("unknown"), // ok | error | unknown
  statusMessage: text("status_message").notNull().default(""),
  lastTestedAt: integer("last_tested_at"),
  lastScanAt: integer("last_scan_at"),
  defaultScopeId: text("default_scope_id"),
  createdBy: text("created_by"),
  createdAt: integer("created_at").notNull().default(now),
});

export const scanRuns = sqliteTable(
  "scan_runs",
  {
    id: id(),
    datasourceId: text("datasource_id").notNull(),
    status: text("status").notNull().default("running"), // running | success | failed
    mode: text("mode").notNull().default("metadata"), // metadata | profile
    tablesFound: integer("tables_found").notNull().default(0),
    tablesAdded: integer("tables_added").notNull().default(0),
    tablesRemoved: integer("tables_removed").notNull().default(0),
    columnsFound: integer("columns_found").notNull().default(0),
    profiledTables: integer("profiled_tables").notNull().default(0),
    message: text("message").notNull().default(""),
    log: text("log").notNull().default("[]"),
    startedAt: integer("started_at").notNull().default(now),
    finishedAt: integer("finished_at"),
  },
  (t) => [index("scan_ds_idx").on(t.datasourceId)],
);

/* ------------------------------------------------------------------ 数据目录 */

export const objects = sqliteTable(
  "objects",
  {
    id: id(),
    datasourceId: text("datasource_id").notNull(),
    schemaName: text("schema_name").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull().default("table"), // table | view | materialized_view
    comment: text("comment").notNull().default(""),
    displayName: text("display_name").notNull().default(""),
    description: text("description").notNull().default(""),
    rowCount: real("row_count"),
    sizeBytes: real("size_bytes"),
    sensitivity: text("sensitivity").notNull().default("internal"), // public | internal | confidential | restricted
    /**
     * 业务域**不在这里**（历史上有过 objects.domain，已删除）。
     *
     * 表级业务域只有一个来源：该表**启用列**的 `field_tags` 标签 domain 并集，
     * 由 `govern/field-assets.ts` 的 `tableDomains()` 运行时推导（列 → 表，单向）。
     * 任何读取「这张表属于哪个业务域」的地方都必须走这个推导，不要另找一个字段存一份。
     *
     * 删掉的原因：它曾是扫描期自动归类写的值（`guessDomain`），写入入口关闭后只剩残留，
     * 而 search_assets / get_table_detail 仍在直读它，于是同一个问题下
     * 召回工具输出「能源能耗」、浏览工具输出「公有数据」，模型收到自相矛盾的业务域。
     */
    owner: text("owner").notNull().default(""),
    certified: integer("certified").notNull().default(0),
    popularity: integer("popularity").notNull().default(0),
    lastSyncedAt: integer("last_synced_at").notNull().default(now),
    /** 上一次从引擎同步到的注释，用来区分「引擎更新」与「人工修改」 */
    syncedComment: text("synced_comment").notNull().default(""),
    /** 时间维度字段：问数时用于「本月/近7天」等时间问题的默认截断字段 */
    timeDimension: text("time_dimension").notNull().default(""),
    /**
     * 业务粒度键：JSON string[]，**用哪几列的组合作唯一定位一行**，例如
     *   ["order_id"]              一行 = 一个订单
     *   ["order_no", "sku_id"]    一行 = 一个订单里的一个商品
     *
     * 和主键（is_pk）/ 关联关系的区别：
     *   - 主键与关联关系描述的是**技术结构**（能不能连、怎么连）；
     *   - 粒度描述的是**业务含义**（这一行到底算一条什么），物理主键不一定等于业务粒度
     *     （流水表主键是自增 id，业务粒度却是「客户 + 天」），视图可能根本没有主键。
     *
     * 用途：随 get_table_detail 下发给模型，避免两类典型错误——
     *   ① 把「一行」当成人/订单去 count，得到翻倍的数；
     *   ② 选错 base 表或 join 方向，把明细乘了维度造成重复求和。
     * 它**不参与 SQL 改写**：不像 default_filter 那样强制注入，只是一条供模型判断的口径声明。
     * 读写统一走 govern/grain.ts，不要直接 JSON.parse。
     */
    grain: text("grain").notNull().default("[]"),
    /** 粒度补充说明（自然语言，如「每天只保留首条」）；不参与 SQL，只给模型解释用 */
    grainNote: text("grain_note").notNull().default(""),
    /**
     * 表级默认筛选：JSON Predicate[]（见 govern/predicate.ts），例如
     *   [{"column":"status","op":"=","values":["paid"]},{"column":"deleted","op":"=","values":["0"]}]
     *
     * 语义是「这张表被下游使用时**必须**带上的行列范围」，而不是一句提示：
     *   - 问数：单阶段写进 prompt 作为硬约束；宽表链路把宽表 w 下推成
     *     `(SELECT * FROM t WHERE …) t`，模型在阶段 B 根本看不到未过滤的行
     *   - 预览：样例数据同样先过默认筛选
     *   - 最终执行前：以 SQL 改写兜底，未带上该条件的表引用会被补进最内层查询
     *
     * 与数据范围（scopes）的分工：数据范围是「某个账号能看哪些行」，本字段是
     * 「这张表在业务上默认代表哪些行」，对所有访问者一致生效。
     */
    defaultFilter: text("default_filter").notNull().default("[]"),
    missing: integer("missing").notNull().default(0), // 源端已删除
  },
  (t) => [uniqueIndex("objects_uq").on(t.datasourceId, t.schemaName, t.name)],
);

/* ------------------------------------------------------------------ 统一字段实体 */

/**
 * 字段（Field）—— 原生列与指标的**共同父实体**。
 *
 * 设计动机（docs/field-entity-design.md）：
 *   智能问数的检索召回完全建立在「列」上。指标若是一个独立对象，就必须另起一套召回、
 *   另一套别名/标签/权限，且它的命中不会让所属表排到前面。
 *   把指标定义为**字段的子类（派生字段）**，两者同构：
 *
 *     字段
 *     ├── 原生字段 native  = 数据库里真实存在的列
 *     └── 派生字段 derived = 指标，由字段计算得出
 *
 *   两者都有：别名 / 关键词 / 标签 / 确定性类型 / 语义角色 / 敏感级 / 启用开关，
 *   差别只有一处——原生字段是**存的**，派生字段是**算的**。
 *
 * 子类型特有属性分别存在 native_fields / derived_fields，这里的表只放共有属性。
 */
export const fields = sqliteTable(
  "fields",
  {
    id: id(),
    /**
     * 所属表。
     *   - 原生字段：必填，就是它所在的表
     *   - 派生字段（指标）：**可空**。指标是两个（或多个）表字段的组合，
     *     不归属任何单张表，表之间是平等关系，没有"主表"概念
     */
    objectId: text("object_id"),
    /** 表内的唯一标识：原生字段 = 物理列名；派生字段 = 用户指定的 key */
    key: text("key").notNull(),
    /** native | derived */
    kind: text("kind").notNull().default("native"),
    displayName: text("display_name").notNull().default(""),
    comment: text("comment").notNull().default(""),
    /** 展示顺序（派生字段排在原生字段之后，用大偏移） */
    position: integer("position").notNull().default(0),
    /** 确定性类型：string | integer | decimal | timestamp | boolean | percentage */
    dataType: text("data_type").notNull().default(""),
    /** measure | dimension | time | id | text | boolean | unknown */
    semanticType: text("semantic_type").notNull().default("unknown"),
    /**
     * 业务角色：measure（可被聚合的度量）| dimension（可作分组依据）| none
     *
     * 注意：**不再有 metric 这个取值**。旧 columns.role 的 "metric" 表示
     * 「这一列可作为度量被聚合」，与「指标（派生字段）」是两回事，已统一改名为 measure。
     */
    role: text("role").notNull().default("none"),
    enabled: integer("enabled").notNull().default(1),
    classification: text("classification").notNull().default("none"), // none | pii | sensitive | financial
    /** 别名（保义，与字段名可互换） */
    aliases: text("aliases").notNull().default("[]"),
    /** 关键词（不保义，只提召回） */
    keywords: text("keywords").notNull().default("[]"),
    /** 标签：field_tags 的 key 列表 */
    tags: text("tags").notNull().default("[]"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [uniqueIndex("fields_uq").on(t.objectId, t.key), index("fields_kind_idx").on(t.kind)],
);

/** 原生字段：数据库里真实存在的列 */
export const nativeFields = sqliteTable(
  "native_fields",
  {
    fieldId: text("field_id").primaryKey(),
    /** 物理列名（与 fields.key 一致，这里冗余一份便于 SQL 直查） */
    name: text("name").notNull(),
    isPk: integer("is_pk").notNull().default(0),
    isNullable: integer("is_nullable").notNull().default(1),
    /** 采样统计：{ nullRatio, distinct, min, max, samples[] } */
    stats: text("stats").notNull().default("{}"),
    /** 源库同步来的注释（与人工维护的 comment 分开，避免互相覆盖） */
    syncedComment: text("synced_comment").notNull().default(""),
  },
  (t) => [index("native_fields_name_idx").on(t.name)],
);

/**
 * 派生字段（指标）—— 三项配置：
 *   ① inputs   输入：引用哪些字段（必须存在于 fields 中，带别名供公式使用）
 *   ② formula  计算逻辑：结构化可解析的表达式树（聚合写在公式里）
 *   ③ 输出格式 由公式与输入类型**推导**，用户可覆盖
 *
 * 公式里只允许：输入别名 / 字段引用 / 四则运算 / 聚合函数 / 括号。
 * **不允许**自由 SQL 片段、子查询、JOIN——否则依赖图与类型推导都无从建立。
 */
export const derivedFields = sqliteTable("derived_fields", {
  fieldId: text("field_id").primaryKey(),
  /** ① 输入：[{ alias, fieldId }]，fieldId 可指向原生字段，也可指向另一个派生字段（父子指标） */
  inputs: text("inputs").notNull().default("[]"),
  /** ② 计算逻辑：结构化表达式树（JSON），见 lib 里的 FormulaNode 类型 */
  formula: text("formula").notNull().default("{}"),
  /** 自然语言描述：给人看/给模型解释用，**不参与执行** */
  description: text("description").notNull().default(""),
  /** 用户覆盖的输出格式；为空表示由类型推导 */
  formatOverride: text("format_override").notNull().default(""),
  unit: text("unit").notNull().default(""),
  code: text("code").notNull().default(""),
  folder: text("folder").notNull().default(""),
  owner: text("owner").notNull().default(""),
  status: text("status").notNull().default("draft"), // draft | certified | deprecated
});

export const columns = sqliteTable(
  "columns",
  {
    id: id(),
    objectId: text("object_id").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    dataType: text("data_type").notNull().default(""),
    semanticType: text("semantic_type").notNull().default("unknown"), // measure | time | id | text | boolean | unknown
    /** 业务角色：metric（指标）| dimension（维度）| none —— 与 semanticType 相互独立 */
    role: text("role").notNull().default("none"),
    /** 是否参与后续流程：0 时该列不进入问数、预览、指标、质量、授权等任何下游 */
    enabled: integer("enabled").notNull().default(1),
    comment: text("comment").notNull().default(""),
    displayName: text("display_name").notNull().default(""),
    classification: text("classification").notNull().default("none"), // none | pii | sensitive | financial
    isPk: integer("is_pk").notNull().default(0),
    isNullable: integer("is_nullable").notNull().default(1),
    stats: text("stats").notNull().default("{}"), // JSON：null_ratio, distinct, min, max, samples[]
    /**
     * 别名：字段的另一个名字，**保义**（与字段名可互换）。
     * 用途是提准——用户用它来称呼同一个字段。同表内唯一，避免歧义退化成关键词。
     */
    aliases: text("aliases").notNull().default("[]"), // JSON string[]
    /**
     * 关键词：字段的检索线索，**不保义**（"金额"未必是"单价"）。
     * 用途是提召回；只参与打分，绝不进 prompt（否则会污染指标口径）。
     */
    keywords: text("keywords").notNull().default("[]"), // JSON string[]
    /**
     * 标签：字段的业务域归属，存 field_tags 的 key。
     * 只允许受控词表内的 key；表级业务域由本列**单向推导**（列 → 表），不可反向写入。
     */
    tags: text("tags").notNull().default("[]"), // JSON string[]
  },
  (t) => [uniqueIndex("columns_uq").on(t.objectId, t.name)],
);

/* ------------------------------------------------------------------ 数据治理 */

export const glossary = sqliteTable("glossary", {
  id: id(),
  term: text("term").notNull().unique(),
  synonyms: text("synonyms").notNull().default("[]"), // JSON string[]
  definition: text("definition").notNull().default(""),
  domain: text("domain").notNull().default(""),
  owner: text("owner").notNull().default(""),
  status: text("status").notNull().default("draft"), // draft | approved | deprecated
  /**
   * **预留（知识层落地后启用）**：术语映射到的实际字段
   * JSON [{datasourceId, object, column}]
   *
   * 当前不参与召回、不参与 SQL 生成。术语的职责已收窄为「不可执行的解释」，
   * 计算口径归指标、字段取值限定归元数据层。见 docs/semantic-assets-concept.md。
   */
  bindings: text("bindings").notNull().default("[]"),
  createdAt: integer("created_at").notNull().default(now),
});

export const metrics = sqliteTable("metrics", {
  id: id(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  synonyms: text("synonyms").notNull().default("[]"),
  description: text("description").notNull().default(""),
  folder: text("folder").notNull().default(""),
  /** 聚合口径：sum | count | count_distinct | avg | max | min | ratio | raw */
  agg: text("agg").notNull().default("sum"),
  /** 比例指标的表达式，例如 sum(amount)/count(distinct user_id) */
  expression: text("expression").notNull().default(""),
  format: text("format").notNull().default("number"), // number | currency | percent | integer
  unit: text("unit").notNull().default(""),
  /** 绑定到的语义表（datasource_id 由此确定） */
  semanticTableId: text("semantic_table_id"),
  metricColumn: text("metric_column").notNull().default(""),
  extraFilter: text("extra_filter").notNull().default(""),
  owner: text("owner").notNull().default(""),
  status: text("status").notNull().default("draft"), // draft | certified | deprecated
  createdAt: integer("created_at").notNull().default(now),
});

export const qualityRules = sqliteTable("quality_rules", {
  id: id(),
  name: text("name").notNull(),
  datasourceId: text("datasource_id").notNull(),
  schemaName: text("schema_name").notNull().default(""),
  tableName: text("table_name").notNull().default(""),
  columnName: text("column_name").notNull().default(""),
  dimension: text("dimension").notNull().default("completeness"), // completeness | uniqueness | validity | timeliness | accuracy
  type: text("type").notNull(), // not_null | unique | range | enum | regex | freshness | custom
  /** 阈值：null_ratio / count / percent 等，由 type 决定含义 */
  threshold: real("threshold").notNull().default(0),
  expression: text("expression").notNull().default(""), // custom / regex 规则
  severity: text("severity").notNull().default("medium"),
  enabled: integer("enabled").notNull().default(1),
  schedule: text("schedule").notNull().default("daily"),
  owner: text("owner").notNull().default(""),
  createdAt: integer("created_at").notNull().default(now),
});

export const qualityResults = sqliteTable(
  "quality_results",
  {
    id: id(),
    ruleId: text("rule_id").notNull(),
    status: text("status").notNull(), // pass | fail | error
    metricValue: real("metric_value"),
    message: text("message").notNull().default(""),
    sqlText: text("sql_text").notNull().default(""),
    durationMs: integer("duration_ms").notNull().default(0),
    runAt: integer("run_at").notNull().default(now),
  },
  (t) => [index("qr_rule_idx").on(t.ruleId, t.runAt)],
);

/* ------------------------------------------------------------------ 语义层 */

export const semanticTables = sqliteTable("semantic_tables", {
  id: id(),
  datasourceId: text("datasource_id").notNull(),
  objectId: text("object_id").notNull(),
  name: text("name").notNull(), // 语义模型里的表别名
  /** JSON：{ timeDimension, defaultFilters[], columnOverrides{} } */
  config: text("config").notNull().default("{}"),
  enabled: integer("enabled").notNull().default(1),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at").notNull().default(now),
});

/**
 * 表间关联关系（JOIN 路径）
 *
 * 约定：左表是「多」端、右表是「一」端，即 fact_orders.customer_id → dim_customer.id。
 * 一条关系在两端的表详情里都会出现，但只有左表（多端）负责维护，避免反向再配一条。
 *
 * leftColumn / rightColumn 存 **JSON 字符串数组**，按下标一一配对（支持复合键）：
 *   ["order_id","tenant_id"] ↔ ["order_id","tenant_id"]
 * 读写请统一走 server/govern/relation-cols.ts，不要直接 JSON.parse。
 *
 * source = foreign_key 时表示由扫描从源库物理外键同步而来，人工可以禁用；
 * source = manual 时由人工在表详情里创建。
 */
export const semanticRelations = sqliteTable(
  "semantic_relations",
  {
    id: id(),
    datasourceId: text("datasource_id").notNull(),
    leftTableId: text("left_table_id").notNull(),
    /** JSON string[]，与 rightColumn 按下标配对 */
    leftColumn: text("left_column").notNull(),
    rightTableId: text("right_table_id").notNull(),
    /** JSON string[] */
    rightColumn: text("right_column").notNull(),
    joinType: text("join_type").notNull().default("left"), // left | inner
    cardinality: text("cardinality").notNull().default("many_to_one"), // many_to_one | one_to_one | one_to_many | many_to_many
    enabled: integer("enabled").notNull().default(1),
    /** manual | foreign_key */
    source: text("source").notNull().default("manual"),
    /** 物理外键同步来的关系记下约束名，便于扫描时幂等更新 */
    constraintName: text("constraint_name").notNull().default(""),
    /**
     * 关联附加条件（JSON RelationCondition[]），写进 JOIN 的 ON，例如：
     *   ON o.customer_id = c.id AND c.status = 1
     * 只允许「列 op 字面量」的结构化条件，不接受自由 SQL，见 govern/relation-conditions.ts
     */
    conditions: text("conditions").notNull().default("[]"),
    /**
     * 关系用途：
     *   - join   ：纯连接。只有 IR 显式声明了两端表时才会被用来 JOIN
     *   - lookup ：**维度退化**。IR 用到「多端」的那个连接列时，引擎**自动**把一端表
     *              接进来，并带出 displayColumns 里的列（如 order.user_id → user.user_name）
     *
     * lookup 强制 many_to_one（配置阶段校验）：否则会放大行数、影响聚合结果。
     * 退化只展开 1 层，不递归。
     */
    role: text("role").notNull().default("join"), // join | lookup
    /**
     * lookup 时可自动带出的展示列（JSON string[]），必须是 rightColumn 所在表上的列，
     * 且真实存在、已启用。展开后的列名统一为「表名_列名」，避免多张 lookup 表同名冲突。
     */
    displayColumns: text("display_columns").notNull().default("[]"),
    description: text("description").notNull().default(""),
    createdBy: text("created_by").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [
    index("rel_left_idx").on(t.leftTableId),
    index("rel_right_idx").on(t.rightTableId),
  ],
);

/** 同义词：把业务叫法映射到 表/字段/指标/术语 */
export const semanticTerms = sqliteTable(
  "semantic_terms",
  {
    id: id(),
    datasourceId: text("datasource_id"),
    term: text("term").notNull(),
    targetType: text("target_type").notNull(), // table | column | metric
    targetRef: text("target_ref").notNull(), // objectId | objectId.column | metricId
    weight: real("weight").notNull().default(1),
  },
  (t) => [index("st_term_idx").on(t.term)],
);

/**
 * 字段标签词表（受控枚举）
 *
 * 设计要点：**标签是载体，"业务域"是标签上的一个属性**——而不是把业务域编码进 key。
 * 这样同一业务域下可以有多个细分标签，且后续新增标签属性（数据分类、来源系统）
 * 不需要改动 key 规则，`columns.tags` 永远是 string[]。
 *
 * 列标签只能人工维护：不从表级继承、不做回填、不自动生成。
 * 表级业务域 = 其启用列标签的 domain 并集，运行时推导、只读。
 */
export const fieldTags = sqliteTable(
  "field_tags",
  {
    id: id(),
    /** 唯一标识，仅内部使用，如 domain:trade */
    key: text("key").notNull().unique(),
    /** 展示名，如「销售交易」 */
    name: text("name").notNull(),
    /** 业务域：标签的属性（不是 key 的一部分） */
    domain: text("domain").notNull().default(""),
    description: text("description").notNull().default(""),
    enabled: integer("enabled").notNull().default(1),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [index("field_tags_domain_idx").on(t.domain)],
);

/** 标签基线：初始词表从 objects.domain 的既有取值收敛而来（仅词表本身，不回填到列） */
export const FIELD_TAG_SEEDS: { key: string; name: string; domain: string; description: string }[] = [
  { key: "domain:trade", name: "销售交易", domain: "销售交易", description: "订单、成交、售后等交易类字段" },
  { key: "domain:customer", name: "客户主数据", domain: "客户主数据", description: "客户、会员、用户身份类字段" },
  { key: "domain:product", name: "商品主数据", domain: "商品主数据", description: "商品、SKU、类目类字段" },
  { key: "domain:finance", name: "财务结算", domain: "财务结算", description: "支付、发票、结算类字段" },
  { key: "domain:supply", name: "供应链", domain: "供应链", description: "库存、仓储、物流类字段" },
  { key: "domain:hr", name: "人力资源", domain: "人力资源", description: "员工、组织、人事类字段" },
  { key: "domain:behavior", name: "行为分析", domain: "行为分析", description: "访问、埋点、事件类字段" },
  { key: "domain:marketing", name: "营销运营", domain: "营销运营", description: "活动、优惠券、投放类字段" },
];

/* ------------------------------------------------------------------ 智能问数 */

export const modelConfigs = sqliteTable("model_configs", {
  id: id(),
  name: text("name").notNull(),
  provider: text("provider").notNull().default("openai-compatible"),
  baseUrl: text("base_url").notNull().default("https://api.deepseek.com/v1"),
  model: text("model").notNull().default("deepseek-chat"),
  apiKey: text("api_key").notNull().default(""), // 加密存储
  temperature: real("temperature").notNull().default(0),
  maxTokens: integer("max_tokens").notNull().default(2048),
  isDefault: integer("is_default").notNull().default(0),
  status: text("status").notNull().default("unknown"), // ok | error | unknown
  statusMessage: text("status_message").notNull().default(""),
  lastTestedAt: integer("last_tested_at"),
  createdAt: integer("created_at").notNull().default(now),
});

export const conversations = sqliteTable(
  "conversations",
  {
    id: id(),
    userId: text("user_id").notNull(),
    title: text("title").notNull().default("新的问数"),
    datasourceId: text("datasource_id"),
    /** 会话内已命中的上下文（表/指标），用于多轮追问 */
    context: text("context").notNull().default("{}"),
    /**
     * 澄清 checkpoint（JSON：ClarifyCheckpoint）。
     *
     * 独立于 `context` 存储：`context` 会在每次成功轮被整体覆盖成 `{tableIds}`，
     * 若把恢复点也放进去，澄清后先问别的问题再回来作答就会丢失。
     */
    clarifyCheckpoint: text("clarify_checkpoint").notNull().default(""),
    pinned: integer("pinned").notNull().default(0),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [index("conv_user_idx").on(t.userId, t.updatedAt)],
);

export const messages = sqliteTable(
  "messages",
  {
    id: id(),
    conversationId: text("conversation_id").notNull(),
    role: text("role").notNull(), // user | assistant
    content: text("content").notNull(),
    /** assistant 消息附带的问数结果（JSON AskResult） */
    payload: text("payload").notNull().default("{}"),
    /**
     * 展示用的秒级时间戳。
     * 注意：一次问数里 user / assistant 可能在同一秒写入，
     * 所以**排序必须再带 seq**，不能只按 createdAt。
     */
    createdAt: integer("created_at").notNull().default(now),
    /**
     * 会话内的写入序号（单调递增）。
     * 用于同一秒内多条消息的稳定排序 —— 老数据为 0，排序时回落 createdAt + 插入顺序。
     */
    seq: integer("seq").notNull().default(0),
  },
  (t) => [index("msg_conv_idx").on(t.conversationId, t.seq, t.createdAt)],
);

/** 每一次问数的运行记录，用于审计、回放和“热门问题” */
export const queryRuns = sqliteTable(
  "query_runs",
  {
    id: id(),
    conversationId: text("conversation_id"),
    /**
     * 产出这条结果的**轮次**（`turns.id`，与 `runTask({ taskId })` 是同一个值）。
     *
     * 和 conversationId 是两个不同的归属：一次追问会执行很多次查询（探查、明细、核对），
     * 只有轮次能把它们聚成「用户在问这一句时，Agent 到底跑过哪些结果」。
     * 历史数据没有这一列（空串），前端只能退化到按时间归属。
     */
    turnId: text("turn_id").notNull().default(""),
    userId: text("user_id").notNull(),
    datasourceId: text("datasource_id"),
    question: text("question").notNull(),
    status: text("status").notNull().default("success"), // success | blocked | error
    sqlText: text("sql_text").notNull().default(""),
    guardedSql: text("guarded_sql").notNull().default(""),
    rowCount: integer("row_count").notNull().default(0),
    durationMs: integer("duration_ms").notNull().default(0),
    tokens: integer("tokens").notNull().default(0),
    contextUsed: text("context_used").notNull().default("{}"), // JSON
    errorMessage: text("error_message").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
    /* ---- 多步分析：结果表台账（docs/multi-step-analysis-landing.md §2.1） ---- */
    /** workspace 查询时记录上游 runId 列表（JSON string[]） */
    sourceRunIds: text("source_run_ids").notNull().default("[]"),
    /** 查询意图备注，纯展示 */
    label: text("label").notNull().default(""),
    /** [{ name, dataType, role? }]：与 run_cache 表里的列名 100% 一致 */
    columnsJson: text("columns_json").notNull().default("[]"),
    /** 被替换成 '******' 的列名（JSON string[]） */
    maskedColumns: text("masked_columns").notNull().default("[]"),
    /** 未被 maxRows 截断（1）／原库还有更多数据没取（0） */
    isComplete: integer("is_complete").notNull().default(1),
    /** 失败分类码（SYNTAX_ERROR / CACHE_EXPIRED / TIMEOUT …） */
    errorCode: text("error_code").notNull().default(""),
    /** 结果表是否仍在 PG 里（降级 / 失败 / 过期 GC 后为 0） */
    cacheActive: integer("cache_active").notNull().default(0),
    /** 秒级时间戳；非缓存行一律 0 */
    expiresAt: integer("expires_at").notNull().default(0),
    /** 调用凭证（pat:<last4> / conv:<id>），仅观测用 */
    scopeKey: text("scope_key").notNull().default(""),
    /**
     * 导出用的 SQL：④⑤⑥（行级过滤 / 列级脱敏 / 表级默认筛选）之后、
     * **补探针 LIMIT 之前**的那一版（见 tools/execute-sql.ts）。
     *
     * 它已经含全部安全决策，导出时只需把 LIMIT 换成导出上限即可流式重放，
     * 不必（也不该）再跑一遍改写链路 —— 否则就是第二条权限链。
     * 空串表示不可导出（老数据 / 写库失败 / 结果来自中间结果的二次计算）。
     */
    exportSql: text("export_sql").notNull().default(""),
    /**
     * 这条结果是否可以作为**明细**导出（0/1）。
     *
     * 只有 `execute_sql(purpose="export")` 且 SQL 不含 GROUP BY 时才置 1。
     * 聚合结果照样允许导出（用户可能就是要汇总），但这个标记让工具与前台
     * 能明确告诉用户「这是汇总结论，不是逐行明细」。
     */
    exportReady: integer("export_ready").notNull().default(0),
  },
  (t) => [index("run_user_idx").on(t.userId, t.createdAt)],
);

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: id(),
    userId: text("user_id"),
    actorName: text("actor_name").notNull().default(""),
    action: text("action").notNull(),
    targetType: text("target_type").notNull().default(""),
    targetId: text("target_id").notNull().default(""),
    detail: text("detail").notNull().default(""),
    ip: text("ip").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [index("audit_time_idx").on(t.createdAt)],
);

export type RowRule = {
  /** 只支持在指定 datasource 的某表/某列上生效 */
  datasourceId: string;
  table: string; // table 或 * （* 表示该库所有含该列的表）
  column: string;
  operator: "in" | "not_in" | "eq" | "like";
  values: string[];
};

export type ColumnRule = {
  datasourceId: string;
  table: string;
  column: string;
  action: "mask" | "deny";
};

/* ------------------------------------------------------------------ 个人访问令牌 */

/**
 * 个人访问令牌（PAT）
 *
 * 让外部 Agent 用 `Authorization: Bearer abi_pat_xxx` 调 MCP，而不必抄会话 Cookie。
 *
 * 关键点：
 *   - **只存 sha256 哈希**（`token_hash`），明文只在生成时返回一次
 *   - 权限严格继承用户（`user_id`），不额外授权 —— 不存在「token 权限 > 用户权限」
 *   - 可吊销（保留记录供审计）、可设有效期
 */
export const personalTokens = sqliteTable(
  "personal_tokens",
  {
    id: id(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    /** sha256(明文)；明文永不落库 */
    tokenHash: text("token_hash").notNull().unique(),
    /** 末 4 位：审计与列表展示用，不足以还原令牌 */
    last4: text("last4").notNull().default(""),
    note: text("note").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
    lastUsedAt: integer("last_used_at"),
    /** null = 永久有效 */
    expiresAt: integer("expires_at"),
    /** null = 未吊销 */
    revokedAt: integer("revoked_at"),
  },
  (t) => [index("pat_user_idx").on(t.userId, t.createdAt)],
);

/* ------------------------------------------------------------------ Agent 轮次 */

/**
 * Agent 轮次（会话内的一问一答）
 *
 * 数据模型：**会话（conversations）是最外层**，一个会话里可以有任意多轮；
 * 每一轮记下问题、执行步骤快照、结构化成果与终态。
 *
 * 为什么不用 `messages`：
 *   - `messages` 是给「多轮上下文」用的纯文本记录，一次问数一行；
 *   - 这里要存**可回放的过程**（步骤、阶段、成果的结构化 JSON），
 *     塞进 message.payload 会让两种语义混在一张表里，查询与迁移都变复杂。
 *
 * 关系：`conversation_id` → conversations.id（同一用户的会话才能写入，由服务层校验）。
 */
export const turns = sqliteTable(
  "turns",
  {
    id: id(),
    conversationId: text("conversation_id").notNull(),
    userId: text("user_id").notNull(),
    /** 会话内序号（从 1 递增），用于稳定排序 */
    seq: integer("seq").notNull().default(0),
    question: text("question").notNull(),
    datasourceId: text("datasource_id").notNull(),
    datasourceName: text("datasource_name").notNull().default(""),
    /** running | success | error | aborted */
    status: text("status").notNull().default("running"),
    /** 一句话结论（会话列表里展示） */
    summary: text("summary").notNull().default(""),
    explanation: text("explanation").notNull().default(""),
    /** JSON TaskStep[]：执行步骤快照（含折叠的辅助调用计数） */
    steps: text("steps").notNull().default("[]"),
    /** JSON TaskPhase[]：阶段小标题（确认环境 / 定位资产 …） */
    phases: text("phases").notNull().default("[]"),
    /** JSON TaskOutcome：成果（表格 / 图表 / SQL / 依据 / 提醒） */
    outcome: text("outcome").notNull().default(""),
    /** JSON TraceItem[]：模型与工具调用的完整记录（轨迹面板回放用） */
    trace: text("trace").notNull().default("[]"),
    error: text("error").notNull().default(""),
    durationMs: integer("duration_ms").notNull().default(0),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [index("turns_conv_idx").on(t.conversationId, t.seq), index("turns_user_idx").on(t.userId, t.createdAt)],
);

/* ------------------------------------------------------------------ 系统配置 */

/**
 * 平台级键值配置（结构化 JSON 值）。
 *
 * 用于「运行期可调、无需改代码」的开关与阈值，例如检索 TopN。
 * 读路径带进程内缓存，写路径负责失效。
 */
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  /** JSON 值 */
  value: text("value").notNull(),
  updatedBy: text("updated_by").notNull().default(""),
  updatedAt: integer("updated_at").notNull().default(now),
});

export type AppSetting = typeof appSettings.$inferSelect;

export type User = typeof users.$inferSelect;
export type Datasource = typeof datasources.$inferSelect;
export type DbObject = typeof objects.$inferSelect;
export type DbColumn = typeof columns.$inferSelect;
export type Metric = typeof metrics.$inferSelect;
export type GlossaryTerm = typeof glossary.$inferSelect;
export type SemanticTable = typeof semanticTables.$inferSelect;
export type ModelConfig = typeof modelConfigs.$inferSelect;
export type TurnRow = typeof turns.$inferSelect;
export type PersonalTokenRow = typeof personalTokens.$inferSelect;
