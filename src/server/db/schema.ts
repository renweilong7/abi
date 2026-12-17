/**
 * ABI 平台元数据库（PostgreSQL）
 *
 * 系统自身的数据存放于此，业务数据仍保存在被纳管的各类数据源里。
 * 表结构即平台的核心领域模型：
 *   组织与权限  users / roles / user_roles / scopes / datasource_grants
 *   数据接入    datasources / scan_runs
 *   数据目录    objects（扫描而来）；字段实体统一在 fields / native_fields
 *   数据治理    （指标已统一为 fields 的派生字段；质量规则已移除，见 db/migrate.ts）
 *   语义层      semantic_relations（同义词已并入表/字段的别名；semantic_tables 已并入 objects.enabled）
 *   智能问数    model_configs / conversations / turns / query_runs
 */
import { pgTable, text, integer, doublePrecision, index, uniqueIndex, customType } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const now = sql`(floor(extract(epoch from now())))::integer`;
const id = () => text("id").primaryKey();

/** 二进制内容（产物文件）。Drizzle 没有内置 bytea，这里按 Buffer 映射。 */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/* ------------------------------------------------------------------ 组织与权限 */

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  status: text("status").notNull().default("active"), // active | disabled
  isAdmin: integer("is_admin").notNull().default(0),
  createdAt: integer("created_at").notNull().default(now),
});

export const roles = pgTable("roles", {
  id: id(),
  key: text("key").notNull().unique(), // system 角色保留 key
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  permissions: text("permissions").notNull().default("[]"), // JSON string[]
  isSystem: integer("is_system").notNull().default(0),
  createdAt: integer("created_at").notNull().default(now),
});

export const userRoles = pgTable(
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
export const scopes = pgTable("scopes", {
  id: id(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  rowRules: text("row_rules").notNull().default("[]"), // JSON RowRule[]
  columnRules: text("column_rules").notNull().default("[]"), // JSON ColumnRule[]
  createdAt: integer("created_at").notNull().default(now),
});

/** 数据集授权：用户/角色 能问哪些 datasource 的哪些 table（table 为 * 表示整库） */
export const datasourceGrants = pgTable(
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

export const datasources = pgTable("datasources", {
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
  /**
   * **默认业务域**：这个库里表的「库级默认归属」。
   *
   * 继承规则（动态，不是快照）：
   *   - 表的 `domainId` 为空 → 跟随本字段（库改了域，这些表自动跟着变）
   *   - 表的 `domainId` 非空 → 表自己的显式指定，覆盖库级默认（库改了也不动它）
   *
   * 为什么不把继承写死进表：给库设域后，该库**新扫描进来**的表也应自动归；
   * 写死只覆盖「设域那一刻已存在的表」，新表还得再设一遍。
   *
   * 空串 = 库没有默认域（库里没显式指定的表就是未归类）。
   */
  defaultDomainId: text("default_domain_id").notNull().default(""),
  createdBy: text("created_by"),
  createdAt: integer("created_at").notNull().default(now),
});

export const scanRuns = pgTable(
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

export const objects = pgTable(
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
    /**
     * 表别名：这张表的**其他叫法**（保义，与表名可互换），JSON string[]。
     *
     * 与 `fields.aliases` 同一个概念，只是作用在表上。
     * 之前「一张表有多个叫法」（订单表 / 订单主表）只能靠 `semantic_terms` 的
     * `targetType = "table"` 表达——那是独立一张表 + 独立 UI + 独立审核路径，
     * 与字段别名是完全相同的事却分两处存。统一到表的治理属性后，`semantic_terms` 才能整体下线。
     *
     * 搜到的权重介于「表名」与「注释」之间，见 search-assets.ts。
     */
    aliases: text("aliases").notNull().default("[]"),
    /** 表关键词：检索线索，**不保义**（与字段关键词同一定义），JSON string[] */
    keywords: text("keywords").notNull().default("[]"),
    rowCount: doublePrecision("row_count"),
    sizeBytes: doublePrecision("size_bytes"),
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
     * 所属**业务域**（`domains.id`）；空串 = 未归类。
     *
     * 一张表只属于一个域（表级直接指定）——这是刻意收窄的：
     * 曾经域由「字段标签的 domain 并集」推导，一张表可以同时落在多个域里，
     * 结果既无法回答「这个域有哪些表」，也让域地图里同一张表被数多次。
     *
     * 需要跨域的表怎么办：它应当被拆开，或者归到更上游的那个域；
     * 真要表达「同时属于」的关系，应该在检索层用关键词/别名解决，而不是让归属变成多值。
     */
    domainId: text("domain_id").notNull().default(""),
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
    /**
     * **是否参与问数召回**：默认 `1`（纳入），治理人员在元数据配置页显式取消勾选才置 `0`。
     *
     * 与 `fields.enabled` 是**完全对称**的一对开关：表和字段都遵循「默认召回、显式排除」。
     * 目的不是「审核后才能用」，而是过滤掉对业务问数没有意义的对象（例如 `create_time`
     * 这种列、或纯技术日志表），让进入模型上下文的资产都是有用的。
     *
     * 历史：这个职责原先由 `semantic_tables.enabled` 承担，且语义相反——
     * **有记录才算召回**（新扫描的表默认不参与），是 fail-closed。
     * 那张表本意是「语义模型成员表」，但它的 `name` / `config`
     * （timeDimension / defaultFilters / columnOverrides）逐项搬到了 `objects`
     * 或从未落地，最后只剩一个恒为 1 的 `enabled` 在起作用，且「移出召回」
     * 的实现是**删行**——用成员资格表达一个布尔值。现统一为 `objects.enabled`。
     *
     * 所有「能看哪些表」的判定都必须同时过权限与这个开关，见 `tools/access-scope.ts`。
     */
    enabled: integer("enabled").notNull().default(1),
  },
  (t) => [uniqueIndex("objects_uq").on(t.datasourceId, t.schemaName, t.name)],
);

/* ------------------------------------------------------------------ 统一字段实体 */

/**
 * 字段（Field）—— 数据库里真实存在的列。
 *
 * 历史：这里曾是「原生列 + 派生字段（指标）」的共同父实体，指标以
 * `fields.kind = "derived"` + `derived_fields.formula` 的形式寄生在字段上，
 * 并在执行期由 `expandDerivedFields()` 把 SQL 里的裸标识符替换成公式。
 * 该方向已被 docs/business-definitions-design.md 取代：
 *
 *   - 业务语义（含条件、阈值、多步骤规则）无法自然表示成一个公式字段；
 *   - 「按名称扫描并替换 SQL」分不清指标引用、物理列名与 SQL 别名；
 *   - 指标必须虚构一张归属表，跨库 / 跨表口径无处安放。
 *
 * 现在：字段只描述**物理列**，语义资产是独立的 `business_definitions`（见上）。
 * `kind` 列作为历史残留保留（恒为 `native`），读取侧一律按原生字段处理。
 */
export const fields = pgTable(
  "fields",
  {
    id: id(),
    /** 所属表（原生字段必有；列约束对 NULL 不生效，历史派生行可能为空） */
    objectId: text("object_id"),
    /** 表内的唯一标识 = 物理列名 */
    key: text("key").notNull(),
    /** 【历史列】恒为 native。派生字段已迁出为独立的 business_definitions */
    kind: text("kind").notNull().default("native"),
    displayName: text("display_name").notNull().default(""),
    comment: text("comment").notNull().default(""),
    /** 展示顺序（表内物理列序） */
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
export const nativeFields = pgTable(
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

/* ------------------------------------------------------------------ 业务口径 */

/**
 * 业务口径（Business Definition）—— 一类**独立的语义资产**，不是字段。
 *
 * 设计依据：docs/business-definitions-design.md。
 *
 * 它与表、字段共用治理与检索机制，但：
 *   - **不是**数据库里的表或列，也没有「归属表」——它的输入可以横跨多表 / 多库；
 *   - **不生成 SQL、不被执行**：平台不解析 definition，也不把口径名称替换进 SQL。
 *     模型读到定义与输入绑定后，自己判断是否适用、自己写查询。
 *
 * 因此它故意**不**挂在 `fields` 下（旧形态是 `fields.kind = "derived"` + 结构化公式树），
 * 那会把「算出来的列」和「业务语义」混成一个概念：公式树既不能表达带条件、阈值、
 * 多步骤的规则，又逼着每个口径虚构一张归属表。
 *
 * 第一版边界（§2.3）：
 *   - 输入绑定只允许**原生字段**（`native_fields`），不允许口径引用口径 —— 无递归、无循环检测；
 *   - 不保存公式 AST / 可执行 SQL / 输出格式 / 自动展开规则；
 *   - 不配置固定输出粒度，粒度由模型按问题与字段治理信息判断。
 */
export const businessDefinitions = pgTable(
  "business_definitions",
  {
    id: id(),
    /** 稳定标识（可读，用于运维与迁移幂等），与 name 解耦：改名不影响绑定 */
    key: text("key").notNull().unique(),
    /** 规范名称，如「竞价空间」 */
    name: text("name").notNull(),
    /**
     * 业务定义：自然语言或表达式文本，说明含义、计算步骤与必要条件。
     * 系统**不解析、不执行**它 —— 它只是给模型读的语义依据。
     */
    definition: text("definition").notNull().default(""),
    /** 别名：含义等价、可替代名称，参与召回 */
    aliases: text("aliases").notNull().default("[]"),
    /** 关键词：有助于找到它的词，**不声明语义等价**，只提召回 */
    keywords: text("keywords").notNull().default("[]"),
    /** 标签：field_tags 的 key 列表（与字段同一套标签体系） */
    tags: text("tags").notNull().default("[]"),
    /** 启用状态：停用则不参与召回 */
    enabled: integer("enabled").notNull().default(1),
    /** draft | certified | deprecated —— 与旧指标的认证语义保持一致 */
    status: text("status").notNull().default("draft"),
    /**
     * 规则版本：人工维护的文本（如 `2026-Q4`、`v3`）。
     * 第一版不做版本历史，只记录「这条定义说的是哪一版业务规则」。
     */
    version: text("version").notNull().default(""),
    /**
     * 生效时间（Unix 秒；0 = 未设置）。
     *
     * 只做**提示**：下发给模型供其判断定义是否适用于用户问的时间范围，
     * 平台不据此自动启用 / 停用口径，也不做时间区间传播。
     */
    effectiveFrom: integer("effective_from").notNull().default(0),
    /** 维护人：口径错了找谁 —— 定义里的阈值、规则版本需要有人负责 */
    owner: text("owner").notNull().default(""),
    /**
     * 迁移复核标记（§5.4）：从旧派生指标机械迁移过来、语义未经验证的口径置 1。
     * 置 1 的口径照常参与召回，但返回时会带上 reviewNeeded，提醒模型与治理人员这是待复核状态；
     * 人工确认后清 0 即视为已复核。**不编造映射**，无法确定的部分留在定义里写清楚。
     */
    reviewNeeded: integer("review_needed").notNull().default(0),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [index("business_definitions_enabled_idx").on(t.enabled)],
);

/**
 * 业务口径的输入绑定：定义里出现的变量 ↔ 来源原生字段。
 *
 * `alias` 是**定义文本里用的变量名**（如「竞价空间 = A + B」里的 `A`、`B`），
 * 它只在一条口径内部有意义；`fieldId` 是权威引用，指向 `fields` 中的**原生字段**
 * （`fields.kind = 'native'`，且必有 `object_id`）。
 *
 * 为什么以 fieldId 为权威（§2.2）：字段改名时绑定不能漂移。
 * 表名、字段名只是**展示用**的派生信息，永远通过 `fieldId → fields → objects → datasources`
 * 现算，不落库复制。
 *
 * 失效（§4）：字段被删除后，`field_id` 指向不存在的行 —— 这条绑定即为**悬空**。
 * 悬空绑定的口径不能作为可执行依据下发（见 search-assets.ts 的输入解析），
 * 并且**不要**尝试「按同名字段自动改绑」：那会把业务口径悄悄指向另一列。
 */
export const businessDefinitionInputs = pgTable(
  "business_definition_inputs",
  {
    id: text("id").primaryKey(),
    definitionId: text("definition_id").notNull(),
    /** 定义文本里的变量名（一条口径内唯一） */
    alias: text("alias").notNull(),
    /** 权威引用：原生字段 id */
    fieldId: text("field_id").notNull(),
    /** 展示顺序（等定义里出现顺序） */
    position: integer("position").notNull().default(0),
  },
  (t) => [
    index("bdi_definition_idx").on(t.definitionId),
    index("bdi_field_idx").on(t.fieldId),
  ],
);


/* ------------------------------------------------------------------ 数据治理 */

/* ------------------------------------------------------------------ 语义层 */

/**
 * （已删除）`semantic_tables`
 *
 * 它原本是「语义模型成员表」：只有被纳入语义模型的表才参与问数，`name` 存语义别名，
 * `config` 存 `{ timeDimension, defaultFilters[], columnOverrides{} }`。
 *
 * 后来 `e7bdae1` 移除了「先纳入语义模型」的前置条件，把召回改成页面上的一个开关：
 * **开 = 插一行、关 = 删一行**。从此它变成「用成员资格表达布尔值」的表，而其余职责
 * 逐项搬走或从未落地——`timeDimension` / `defaultFilter` / `aliases` 都已在 `objects` 上，
 * `defaultFilters` 与 `columnOverrides` 代码里没有任何读取方（本地 137 条 `config` 全是 `{}`）。
 *
 * 现由 `objects.enabled` 承担召回开关，与 `fields.enabled` 对称（默认召回、显式排除）。
 * 不要重新引入「语义层副本」：`objects` 才是这些属性的唯一权威源，两份必然漂移
 * （这正是 `objects.domain` 被删除的同类问题）。
 */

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
export const semanticRelations = pgTable(
  "semantic_relations",
  {
    id: id(),
    /**
     * **左端表所属的数据源**。
     *
     * 与 `rightDatasourceId` 一起构成这条边的两个端点。绝大多数关系两端同库
     * （`leftDatasourceId === rightDatasourceId`），此时它就是过去那个
     * 「这条边属于哪个库」的含义。
     *
     * 两端分开存（而不是「归属库 + 可选的另一端」）是为了让边**本身对称**：
     * 一个查询无论从哪一端进来，都能用同一个条件找到它，不必区分「主端/从端」。
     */
    leftDatasourceId: text("left_datasource_id").notNull(),
    leftTableId: text("left_table_id").notNull(),
    /** JSON string[]，与 rightColumn 按下标配对 */
    leftColumn: text("left_column").notNull(),
    /** **右端表所属的数据源**。跨库关系时与 `leftDatasourceId` 不同 */
    rightDatasourceId: text("right_datasource_id").notNull(),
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

/**
 * **业务域**：问数的检索导航单元。
 *
 * 定位（与 docs 里 T1 的域地图对应）：Agent 拿到「库里有哪些库」之后，下一步往往
 * 是「这些库里哪些跟我要问的业务有关」。≤30 个域时，把域的全景一次给模型，
 * 比让它用关键词去撞检索准得多——这是「先看地图再挑表」。
 *
 * `description` 里应当写清**边界**（「负责退款、退货申请；【不含】正向支付下单」），
 * 负向定义和正向定义一样重要：模型最容易犯的错是把相邻域的数据算进来。
 *
 * 与 `field_tags` 的分工：
 *   - `domains`    = 「这张表属于哪个业务领域」（表级，`objects.domainId` 指向这里）
 *   - `field_tags` = 「这个字段是什么业务含义」（字段级，如「边界信息」「精度信息」）
 * 两者正交。历史上「域」是藏在 `field_tags.domain` 里的——但那让域无法承载
 * 描述与边界，且 8/9 的标签 domain 就等于自己的名字，纯冗余。
 */
export const domains = pgTable("domains", {
  id: id(),
  /** 稳定标识：建好后不改，供 Agent 与 API 引用（如 aftersales） */
  key: text("key").notNull().unique(),
  /** 展示名，如「售后退货域」 */
  name: text("name").notNull(),
  /**
   * 域说明，**务必写清边界**：做什么、【不含】什么。
   * 这是域地图里对模型最有价值的一段文字，不是装饰。
   */
  description: text("description").notNull().default(""),
  /**
   * 核心业务实体（JSON string[]），如 ["退货单", "退款金额", "退货率"]。
   * 给模型一个「这个域在谈什么」的抓手，也是判断问题是否落在本域的直接依据。
   */
  coreEntities: text("core_entities").notNull().default("[]"),
  enabled: integer("enabled").notNull().default(1),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at").notNull().default(now),
  updatedAt: integer("updated_at").notNull().default(now),
});

/** 同义词：把业务叫法映射到 表/字段/指标/术语 */
/**
 * 字段标签词表（受控枚举）
 *
 * 标签描述的是**字段的业务含义**（「边界信息」「精度信息」这类），与「表属于哪个业务域」
 * 是两个正交概念。后者已独立成 `domains` 表 + `objects.domainId`。
 *
 * 历史：曾有 `domain` 列，让「业务域」寄生在标签上、再由字段标签反推表的域。
 * 但 8/9 的标签 domain 就等于自己的名字（`domain:trade` / 销售交易 / 销售交易），
 * 纯冗余；且域无法承载「描述 / 边界 / 核心实体」这些对模型最有价值的信息。
 *
 * 列标签只能人工维护：不从表级继承、不做回填、不自动生成。
 */
export const fieldTags = pgTable(
  "field_tags",
  {
    id: id(),
    /** 唯一标识，仅内部使用，如 domain:trade */
    key: text("key").notNull().unique(),
    /** 展示名，如「销售交易」 */
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    enabled: integer("enabled").notNull().default(1),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: integer("created_at").notNull().default(now),
  },
  // 曾经有 domain 列与其中的索引：那让「业务域」寄生在标签上，
  // 违反「一个概念一个家」。域已独立成 domains 表，表归属由 objects.domainId 表达。
);

/* ------------------------------------------------------------------ 智能问数 */

export const modelConfigs = pgTable("model_configs", {
  id: id(),
  name: text("name").notNull(),
  provider: text("provider").notNull().default("openai-compatible"),
  baseUrl: text("base_url").notNull().default("https://api.deepseek.com/v1"),
  model: text("model").notNull().default("deepseek-chat"),
  apiKey: text("api_key").notNull().default(""), // 加密存储
  temperature: doublePrecision("temperature").notNull().default(0),
  maxTokens: integer("max_tokens").notNull().default(2048),
  isDefault: integer("is_default").notNull().default(0),
  status: text("status").notNull().default("unknown"), // ok | error | unknown
  statusMessage: text("status_message").notNull().default(""),
  lastTestedAt: integer("last_tested_at"),
  createdAt: integer("created_at").notNull().default(now),
});

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    userId: text("user_id").notNull(),
    title: text("title").notNull().default("新的问数"),
    /**
     * **会话模式**：`ask`（智能问数）| `govern`（资产治理）。
     *
     * 模式隔离的是**提示词与工具集**，不是数据：治理模式下模型拿到的是
     * `govern_inspect` / `propose_governance`，拿不到 `execute_sql`；
     * 问数模式反过来。两者都注册 `ask_user`（澄清范围）。
     *
     * 为什么要按会话隔离而不是按消息：一次治理任务的上下文（看了哪些域、读了多少张表的
     * 结构、为什么这样定边界）对问数毫无用处却又占满上下文；反过来问数会话里的
     * 「上个季度退货率」也不该出现在治理提案的依据里。设计文档 §2 决策 1。
     *
     * 存量会话一律 `ask`（迁移补默认值）。同一会话不允许中途换模式：
     * `POST /api/conversations/turn` 会校验传入的 `mode` 与会话上的一致性。
     */
    mode: text("mode").notNull().default("ask"),
    /**
     * 会话级**可选范围**（JSON TaskScope："{}" = 全部可问范围）。
     *
     * 用户在第一条提问里显式收窄库或域时记在这里，追问沿用；
     * 它不是「这个库的会话」——实际用到哪些库见 `evidence.datasources`。
     */
    scope: text("scope").notNull().default("{}"),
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


/** 每一次问数的运行记录，用于审计、回放和“热门问题” */
export const queryRuns = pgTable(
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
    /**
     * 本次查询**实际读取的物理源表**，即这条结果的「血统」（JSON，见 `SourceTableRef`）。
     *
     * 与 `sourceRunIds` 的关系：后者记的是「算这个结果用了哪些中间结果」，
     * 前者记的是「这些中间结果最终来自哪些物理表」——一次 workspace 查询会把上游
     * 各 run 的 sourceTables **取并集传下去**（传递闭包），于是无论合并几层，
     * 都能追到最初的物理表。
     *
     * 为什么必须要它：`execute_sql('workspace', ...)` 里的 SQL 只出现 `run_cache.<runId>`，
     * 而 JOIN 治理校验（`govern/join-check.ts`）是按**物理表名**查关联图的。
     * 没有这层映射，工作区里的 JOIN 就是治理盲区——模型把 `order_no` 连到 `order_id`
     * 这种语义错误既不会被发现，也不会报警，只会得到一份「看起来合理」的错误答案。
     */
    sourceTables: text("source_tables").notNull().default("[]"),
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

export const auditLogs = pgTable(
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
export const personalTokens = pgTable(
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
 * 为什么是「一轮一行」的结构化记录、而不是纯文本消息流：
 *   - 这里要存**可回放的过程**（步骤、阶段、成果的结构化 JSON）；
 *   - 把过程塞进纯文本 payload 会让两种语义混在一张表里，查询与迁移都变复杂。
 *
 * 关系：`conversation_id` → conversations.id（同一用户的会话才能写入，由服务层校验）。
 */
export const turns = pgTable(
  "turns",
  {
    id: id(),
    conversationId: text("conversation_id").notNull(),
    userId: text("user_id").notNull(),
    /** 会话内序号（从 1 递增），用于稳定排序 */
    seq: integer("seq").notNull().default(0),
    question: text("question").notNull(),
    /** 用户显式收窄的范围（JSON TaskScope，空串 = 全部可问范围）；不是「执行落在哪个库」 */
    scope: text("scope").notNull().default(""),
    /**
     * 本轮**实际用到**的数据源。
     *
     * 提问前没有库可选，所以这条信息只能在跑完之后才有：由 `execute_sql` 的入参收口
     * （见 `TaskEvidence.datasources`），落库时顺带把主库写进 `datasource_id`，
     * 让「最近问数」「会话列表」这类只看一列的地方仍然有东西可显示。
     */
    datasourceIds: text("datasource_ids").notNull().default("[]"),
    /** 主数据源：`datasourceIds` 的第一个。只为兼容「一列显示一个库」的旧位置 */
    datasourceId: text("datasource_id").notNull().default(""),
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
    /**
     * JSON AgentMessage[]：本轮到目前为止的**模型对话原文**（含 ask_user 的问答）。
     *
     * 为什么单独存一份而不复用 trace/outcome：
     *   - trace 是给人看的轨迹（截断过的预览），恢复模型上下文要的是原始消息
     *   - `ask_user` 的答案是 toolResult 消息，只有它才能让模型知道「用户已经答过什么」
     * 用途：进程重启后这一轮还在等答案时，用这些消息重建 session（见 turn-session-store.ts）。
     * 每完成一次工具往返就刷新，所以最多丢掉最后一个未完成的工具调用。
     */
    agentMessages: text("agent_messages").notNull().default("[]"),
    error: text("error").notNull().default(""),
    durationMs: integer("duration_ms").notNull().default(0),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [index("turns_conv_idx").on(t.conversationId, t.seq), index("turns_user_idx").on(t.userId, t.createdAt)],
);

/* ------------------------------------------------------------------ Agent 产物 */

/**
 * Agent 产物（沙箱生成的图表 / 报表 / 数据文件）
 *
 * 为什么落平台库而不是留在沙箱容器：沙箱会话会按 TTL 回收，而用户需要能随时
 * 回放会话、重新下载上一轮生成的报表。内容放在 bytea 里（单文件大小由
 * ABI_ARTIFACT_MAX_BYTES 控制，默认 25MB），避免再引入对象存储；更大的数据文件
 * 应该走 export_data 的 CSV 导出，而不是塞进产物表。
 *
 * `turn_id + source_path` 唯一：同一轮里 Agent 重复发布同一个文件时覆盖旧内容，
 * 不会在对话里出现两张同名产物卡。
 */
export const agentArtifacts = pgTable(
  "agent_artifacts",
  {
    id: id(), // art_xxx
    userId: text("user_id").notNull(),
    conversationId: text("conversation_id").notNull().default(""),
    turnId: text("turn_id").notNull().default(""),
    /** 沙箱工作区里的相对路径（重复发布按它去重） */
    sourcePath: text("source_path").notNull().default(""),
    filename: text("filename").notNull(),
    mime: text("mime").notNull().default("application/octet-stream"),
    size: integer("size").notNull().default(0),
    title: text("title").notNull().default(""),
    description: text("description").notNull().default(""),
    content: bytea("content").notNull(),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [
    uniqueIndex("agent_artifacts_turn_path_uq").on(t.turnId, t.sourcePath),
    index("agent_artifacts_user_idx").on(t.userId, t.createdAt),
    index("agent_artifacts_conv_idx").on(t.conversationId, t.createdAt),
  ],
);

export type AgentArtifactRow = typeof agentArtifacts.$inferSelect;

/* ------------------------------------------------------------------ AI 辅助治理 */

/**
 * 治理提案（AI 生成、人工审批、服务端执行）
 *
 * 设计文档：docs/ai-governance-design.md §5.2
 *
 * **为什么落库而不是放内存**：`ask-user.ts` 的 `PendingAsk` 存在进程内存里
 * （10 分钟超时、重启即失效、只收一段文本）。治理提案不一样：用户往往需要去元数据页
 * 核对几分钟、或在卡片内改几个字再提交。所以提案必须先落库，SSE 还活着时直接唤醒本轮继续，
 * 超时 / 刷新 / 重启之后，历史对话里的提案卡依然能独立完成审批或撤销。
 *
 * 状态机（每个转换都用「条件 UPDATE」抢占，避免双击提交）：
 *
 *   pending ──apply──▶ applying ──成功──▶ applied ──revert──▶ reverted
 *      │                  └──失败──▶ pending（写 errorMessage，可重试）
 *      ├──reject──▶ rejected
 *      └──过期──▶ 不自动改状态：pending 卡片一直可点（`expired` 仅为未来预留）
 *
 * **提案 ≠ 执行**：模型只能写 `pending`，任何资产表在用户点「确认应用」前零改动。
 */
export const governanceProposals = pgTable(
  "governance_proposals",
  {
    id: id(), // prop_xxx
    conversationId: text("conversation_id").notNull(),
    turnId: text("turn_id").notNull(),
    /** 生成提案的用户：只有本人或管理员可以审批 / 撤销 */
    userId: text("user_id").notNull(),
    /** 如「完善公有数据业务域」 */
    title: text("title").notNull(),
    /** 变更理由与范围说明（模型写给审批人看的） */
    summary: text("summary").notNull().default(""),
    /** draft | pending | applying | applied | rejected | reverted */
    status: text("status").notNull().default("pending"),
    /**
     * 规范化操作列表（JSON `ProposalOp[]`）。
     *
     * 「规范化」是硬要求：`propose_governance` 收到的批量条件（objectIds / columnIds）
     * 在这一列里**全部展开成显式 id 与 before/after**。审批人看到的、执行时应用的、
     * 回滚时比对的，必须是同一份清单 —— 否则「预览的是 73 项，执行的是 74 项」这类
     * 漂移没人能发现。
     */
    operationsJson: text("operations_json").notNull(),
    /** 影响面摘要 + 逐项冲突告警（JSON `ProposalPreview`） */
    previewJson: text("preview_json").notNull(),
    /**
     * 执行前快照（JSON `ProposalSnapshot[]`），**仅在 apply 时**原子写入，供 revert 精确回滚。
     *
     * 不在生成提案时采集：那时到用户点确认之间可能过很久，期间别人改过的值
     * 会被回滚成「提案生成时的样子」—— 那不是撤销这次变更，是撤销别人的变更。
     */
    beforeSnapshotJson: text("before_snapshot_json").notNull().default("[]"),
    /** 用户在卡片上做的微调与剔除记录（JSON `ProposalUserEdits`），审计用 */
    userEditsJson: text("user_edits_json").notNull().default("{}"),
    /** apply 失败原因（失败后状态回退成 pending，卡片上可重试） */
    errorMessage: text("error_message").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
    resolvedAt: integer("resolved_at"),
    revertedAt: integer("reverted_at"),
  },
  (t) => [
    index("gov_prop_conv_idx").on(t.conversationId, t.createdAt),
    index("gov_prop_turn_idx").on(t.turnId),
    index("gov_prop_user_idx").on(t.userId, t.status),
  ],
);

export type GovernanceProposalRow = typeof governanceProposals.$inferSelect;

/* ------------------------------------------------------------------ 个人看板 */

/**
 * 图表定义（ChartDefinition）
 *
 * 保存的是**契约**，不是结果：SQL 模板 + 受控筛选 + 图表编码。
 * 每次看板加载都按查看者权限重新执行（docs/dashboard-design.md）。
 */
export const charts = pgTable(
  "charts",
  {
    id: id(),
    userId: text("user_id").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    datasourceId: text("datasource_id").notNull(),
    /** { sqlTemplate, filters[] } */
    queryJson: text("query_json").notNull(),
    /** ChartSpec */
    chartJson: text("chart_json").notNull(),
    /** 最近一次校验的 SQL 结果列（手动编辑图表编码时用来选择字段） */
    columnsJson: text("columns_json").notNull().default("[]"),
    /** 来源、prompt、口径引用、假设等 */
    metaJson: text("meta_json").notNull().default("{}"),
    /** 主动健康检查结果：{status:"ok"|"invalid", reason?, checkedAt?} */
    healthJson: text("health_json").notNull().default("{}"),
    currentVersion: integer("current_version").notNull().default(1),
    /** 软删除时间（0 = 未删除）。历史/版本/审计保留，但不再出现在看板与图表库。 */
    deletedAt: integer("deleted_at").notNull().default(0),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [index("charts_user_idx").on(t.userId, t.createdAt)],
);

/** 图表定义的历史版本：每次有语义的修改产生一条 */
export const chartVersions = pgTable(
  "chart_versions",
  {
    id: id(),
    chartId: text("chart_id").notNull(),
    version: integer("version").notNull(),
    specJson: text("spec_json").notNull(),
    actorId: text("actor_id").notNull(),
    /** agent | manual | repair | system */
    actorType: text("actor_type").notNull().default("agent"),
    reason: text("reason").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [
    uniqueIndex("chart_versions_uq").on(t.chartId, t.version),
    index("chart_versions_chart_idx").on(t.chartId, t.createdAt),
  ],
);

/**
 * 当前版本引用的业务口径快照。
 *
 * 口径变更检测用（§2.5）：加载时比较 semanticHash；不一致就把卡片标为 stale。
 * 历史版本的引用保存在 chart_versions.specJson 里。
 */
export const chartDefinitionRefs = pgTable(
  "chart_definition_refs",
  {
    id: id(),
    chartId: text("chart_id").notNull(),
    chartVersion: integer("chart_version").notNull(),
    definitionId: text("definition_id").notNull(),
    definitionKey: text("definition_key").notNull().default(""),
    definitionName: text("definition_name").notNull().default(""),
    definitionVersion: text("definition_version").notNull().default(""),
    semanticHash: text("semantic_hash").notNull(),
    snapshotJson: text("snapshot_json").notNull().default("{}"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [
    uniqueIndex("chart_def_refs_uq").on(t.chartId, t.definitionId),
    index("chart_def_refs_def_idx").on(t.definitionId),
  ],
);

/** 个人看板。MVP 每人一块（默认看板 id 由 userId 稳定派生，写入幂等） */
export const dashboards = pgTable(
  "dashboards",
  {
    id: id(),
    userId: text("user_id").notNull(),
    name: text("name").notNull().default("我的看板"),
    isDefault: integer("is_default").notNull().default(1),
    /** 整份布局的乐观锁 */
    layoutRev: integer("layout_rev").notNull().default(1),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [index("dashboards_user_idx").on(t.userId)],
);

/** 图表在某个看板上的摆放（固定关系 + 24 列网格布局） */
export const dashboardItems = pgTable(
  "dashboard_items",
  {
    id: id(),
    dashboardId: text("dashboard_id").notNull(),
    chartId: text("chart_id").notNull(),
    x: integer("x").notNull().default(0),
    y: integer("y").notNull().default(0),
    w: integer("w").notNull().default(12),
    h: integer("h").notNull().default(8),
    visible: integer("visible").notNull().default(1),
    pinnedAt: integer("pinned_at").notNull().default(now),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [
    uniqueIndex("dashboard_items_uq").on(t.dashboardId, t.chartId),
    index("dashboard_items_dashboard_idx").on(t.dashboardId),
  ],
);

/** 看板取数轨迹（不进入 query_runs / 结果工作区） */
export const chartRuns = pgTable(
  "chart_runs",
  {
    id: id(),
    chartId: text("chart_id").notNull(),
    userId: text("user_id").notNull(),
    filtersJson: text("filters_json").notNull().default("{}"),
    status: text("status").notNull().default("success"), // success | error
    durationMs: integer("duration_ms").notNull().default(0),
    rowCount: integer("row_count").notNull().default(0),
    errorCode: text("error_code").notNull().default(""),
    errorMessage: text("error_message").notNull().default(""),
    executedSql: text("executed_sql").notNull().default(""),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [
    index("chart_runs_chart_idx").on(t.chartId, t.createdAt),
    index("chart_runs_user_idx").on(t.userId, t.createdAt),
  ],
);

export type ChartRow = typeof charts.$inferSelect;
export type ChartVersionRow = typeof chartVersions.$inferSelect;
export type ChartDefinitionRefRow = typeof chartDefinitionRefs.$inferSelect;
export type DashboardRow = typeof dashboards.$inferSelect;
export type DashboardItemRow = typeof dashboardItems.$inferSelect;
export type ChartRunRow = typeof chartRuns.$inferSelect;

/* ------------------------------------------------------------------ 系统配置 */

/**
 * 平台级键值配置（结构化 JSON 值）。
 *
 * 用于「运行期可调、无需改代码」的开关与阈值，例如检索 TopN。
 * 读路径带进程内缓存，写路径负责失效。
 */
export const appSettings = pgTable("app_settings", {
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
export type ModelConfig = typeof modelConfigs.$inferSelect;
export type TurnRow = typeof turns.$inferSelect;
export type PersonalTokenRow = typeof personalTokens.$inferSelect;
