import { z } from "zod";

export const PERMISSIONS = {
  "catalog:read": "查看数据目录",
  "catalog:write": "维护表/字段业务信息",
  "source:read": "查看数据源",
  "source:write": "新增 / 修改数据源",
  "scan:run": "触发元数据扫描与探查",
  "glossary:read": "查看业务术语",
  "glossary:write": "维护业务术语",
  "metric:read": "查看指标",
  "metric:write": "维护指标口径",
  "quality:read": "查看质量规则与结果",
  "quality:write": "维护质量规则并执行",
  "ask:use": "使用智能问数",
  "user:read": "查看用户与角色",
  "user:write": "维护用户、角色、授权与数据范围",
  "model:write": "维护大模型配置",
  "settings:write": "维护系统设置（检索 TopN 等）",
  "audit:read": "查看审计日志与问数记录",
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

/* ------------------------------------------------------------------ 数据源 */

export const DATASOURCE_TYPES = ["clickhouse", "mysql", "postgresql", "sqlite"] as const;
export type DatasourceType = (typeof DATASOURCE_TYPES)[number];

export const DATASOURCE_META: Record<DatasourceType, { label: string; defaultPort: number; scheme: string; note: string }> = {
  clickhouse: {
    label: "ClickHouse",
    defaultPort: 8123,
    scheme: "http",
    note: "填写 HTTP 端口（默认 8123），平台通过 HTTP 接口执行只读查询",
  },
  mysql: {
    label: "MySQL / MariaDB",
    defaultPort: 3306,
    scheme: "mysql",
    note: "账号需要目标库的 SELECT 权限；扫描读取 information_schema",
  },
  postgresql: {
    label: "PostgreSQL / Greenplum",
    defaultPort: 5432,
    scheme: "postgres",
    note: "账号需要 SELECT 权限；查询使用只读事务执行",
  },
  sqlite: {
    label: "SQLite",
    defaultPort: 0,
    scheme: "file",
    note: "填写数据库文件路径，适合本地演示与单机业务库",
  },
};

export const datasourceInput = z.object({
  name: z.string().min(1, "请填写名称"),
  type: z.enum(DATASOURCE_TYPES),
  description: z.string().default(""),
  host: z.string().default(""),
  port: z.coerce.number().int().min(0).max(65535).default(0),
  database: z.string().default(""),
  username: z.string().default(""),
  password: z.string().default(""),
  ssl: z.coerce.boolean().default(false),
  defaultSchema: z.string().default(""),
  defaultScopeId: z.string().nullable().default(null),
});
export type DatasourceInput = z.infer<typeof datasourceInput>;

/* ------------------------------------------------------------------ 数据范围 */

export const rowRuleSchema = z.object({
  datasourceId: z.string(),
  table: z.string().default("*"),
  column: z.string().min(1, "请填写字段名"),
  operator: z.enum(["in", "not_in", "eq", "like"]).default("in"),
  values: z.array(z.string()).default([]),
});

export const columnRuleSchema = z.object({
  datasourceId: z.string(),
  table: z.string().default("*"),
  column: z.string().min(1, "请填写字段名"),
  action: z.enum(["mask", "deny"]).default("mask"),
});

export const scopeInput = z.object({
  name: z.string().min(1, "请填写名称"),
  description: z.string().default(""),
  rowRules: z.array(rowRuleSchema).default([]),
  columnRules: z.array(columnRuleSchema).default([]),
});

/* ------------------------------------------------------------------ 治理 */

export const glossaryInput = z.object({
  term: z.string().min(1, "请填写术语"),
  synonyms: z.array(z.string()).default([]),
  definition: z.string().default(""),
  domain: z.string().default(""),
  owner: z.string().default(""),
  status: z.enum(["draft", "approved", "deprecated"]).default("draft"),
  bindings: z.array(z.object({ datasourceId: z.string(), object: z.string(), column: z.string().default("") })).default([]),
});

export const metricInput = z.object({
  code: z.string().min(1, "请填写指标编码"),
  name: z.string().min(1, "请填写指标名称"),
  synonyms: z.array(z.string()).default([]),
  description: z.string().default(""),
  folder: z.string().default(""),
  agg: z.enum(["sum", "count", "count_distinct", "avg", "max", "min", "ratio", "raw"]).default("sum"),
  expression: z.string().default(""),
  format: z.enum(["number", "currency", "percent", "integer"]).default("number"),
  unit: z.string().default(""),
  semanticTableId: z.string().nullable().default(null),
  metricColumn: z.string().default(""),
  extraFilter: z.string().default(""),
  owner: z.string().default(""),
  status: z.enum(["draft", "certified", "deprecated"]).default("draft"),
});

export const qualityRuleInput = z.object({
  name: z.string().min(1, "请填写规则名称"),
  datasourceId: z.string().min(1),
  schemaName: z.string().default(""),
  tableName: z.string().min(1, "请填写表名"),
  columnName: z.string().default(""),
  dimension: z.enum(["completeness", "uniqueness", "validity", "timeliness", "accuracy"]).default("completeness"),
  type: z.enum(["not_null", "unique", "range", "enum", "regex", "freshness", "custom", "row_count"]),
  threshold: z.coerce.number().default(0),
  expression: z.string().default(""),
  severity: z.enum(["low", "medium", "high"]).default("medium"),
  enabled: z.coerce.boolean().default(true),
  schedule: z.enum(["hourly", "daily", "weekly", "manual"]).default("daily"),
  owner: z.string().default(""),
});

export const modelInput = z.object({
  name: z.string().min(1, "请填写名称"),
  baseUrl: z.string().min(1, "请填写 Base URL"),
  model: z.string().min(1, "请填写模型名称"),
  apiKey: z.string().default(""),
  temperature: z.coerce.number().min(0).max(2).default(0),
  /**
   * 输出 token 上限。0 = 不限制（不发送 max_tokens，交给服务端默认值）。
   * 默认 0：推理型模型在小上限下常在推理阶段耗尽预算，返回空正文。
   */
  maxTokens: z.coerce.number().int().min(0).max(32000).default(0),
  isDefault: z.coerce.boolean().default(false),
});

/* ------------------------------------------------------------------ 用户 */

export const userInput = z.object({
  email: z.string().email("邮箱格式不正确"),
  name: z.string().min(1, "请填写姓名"),
  password: z.string().min(6, "密码至少 6 位").optional(),
  status: z.enum(["active", "disabled"]).default("active"),
  isAdmin: z.coerce.boolean().default(false),
  roleIds: z.array(z.string()).default([]),
});

export const roleInput = z.object({
  key: z.string().min(1, "请填写标识"),
  name: z.string().min(1, "请填写名称"),
  description: z.string().default(""),
  permissions: z.array(z.string()).default([]),
});

/* ------------------------------------------------------------------ 问数 */

export const askInput = z.object({
  question: z.string().min(1, "请输入问题").max(2000),
  conversationId: z.string().nullable().default(null),
  datasourceId: z.string().nullable().default(null),
  /** HITL：用户在澄清卡片上的作答 */
  clarifyAnswer: z
    .object({
      selected: z.array(z.string()).optional(),
      text: z.string().max(1000).optional(),
    })
    .nullable()
    .default(null),
});

/** 系统设置：目前只有检索参数 */
export const settingsInput = z.object({
  recall: z
    .object({
      maxTables: z.number().int().min(1).max(20).optional(),
    })
    .optional(),
});

export type ScopeInput = z.infer<typeof scopeInput>;
export type GlossaryInput = z.infer<typeof glossaryInput>;
export type MetricInput = z.infer<typeof metricInput>;
export type QualityRuleInput = z.infer<typeof qualityRuleInput>;
export type ModelInput = z.infer<typeof modelInput>;
export type UserInput = z.infer<typeof userInput>;
export type RoleInput = z.infer<typeof roleInput>;
