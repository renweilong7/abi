/**
 * 治理工具的动作定义：工具入参 → 提案原始操作（RawProposalOp）。
 *
 * 这一层只负责「模型怎么表达」与「最小权限 / 风险」；展开、审批、事务执行、回滚
 * 仍然由 `proposals.ts` 的提案引擎负责。
 *
 * 为什么不在这里直接写库：
 *   工具只暂存，`govern_submit` 生成 pending 提案，人工确认后才由 applyProposal 写。
 *   把「工具表面」和「写入管道」分开，才能既按功能拆工具，又保留审批与回滚。
 */
import { z } from "zod";
import type { Permission } from "@/server/validation";
import { MAX_BATCH_SIZE, conditionGroupSchema, definitionDraftSchema, type RawProposalOp } from "./proposal-types";
import { CONDITION_OPS } from "./relation-conditions";

/* ------------------------------------------------------------------ 表 / 字段补丁 */

/** 表级元信息（不含业务域 / 时间维度 / 召回开关，它们各有独立动作） */
const tableMetadataPatch = z
  .object({
    displayName: z.string().max(80).optional(),
    description: z.string().max(500).optional(),
    owner: z.string().max(64).optional(),
    certified: z.boolean().optional(),
    aliases: z.array(z.string().max(40)).max(5).optional(),
    keywords: z.array(z.string().max(40)).max(10).optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: "patch 不能为空" });

/** 字段的目录属性（别名 / 关键词 / 标签走独立动作） */
const columnCatalogPatch = z
  .object({
    enabled: z.boolean().optional(),
    displayName: z.string().max(80).optional(),
    comment: z.string().max(500).optional(),
    semanticType: z.enum(["measure", "dimension", "time", "id", "text", "boolean", "unknown"]).optional(),
    role: z.enum(["measure", "dimension", "none"]).optional(),
    classification: z.enum(["none", "pii", "sensitive", "financial"]).optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: "patch 不能为空" });

const columnAssetPatch = z
  .object({
    aliases: z.array(z.string().max(40)).max(5).optional(),
    keywords: z.array(z.string().max(40)).max(10).optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { message: "patch 不能为空" });

const objectIds = z.array(z.string().min(1)).min(1).max(MAX_BATCH_SIZE);
const columnIds = z.array(z.string().min(1)).min(1).max(MAX_BATCH_SIZE);

/* ------------------------------------------------------------------ 工具入参 */

export const domainToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    key: z.string().max(40).optional(),
    name: z.string().min(1).max(40),
    description: z.string().max(500).default(""),
    coreEntities: z.array(z.string().max(40)).max(12).default([]),
    enabled: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("update"),
    domainId: z.string().min(1),
    name: z.string().min(1).max(40).optional(),
    description: z.string().max(500).optional(),
    coreEntities: z.array(z.string().max(40)).max(12).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("assign_tables"),
    domainId: z.string(),
    objectIds,
  }),
  z.object({
    action: z.literal("set_datasource_default"),
    datasourceId: z.string().min(1),
    domainId: z.string(),
  }),
  z.object({
    action: z.literal("delete"),
    domainId: z.string().min(1),
    confirm: z.string().min(1).describe("确认串：必须与业务域名称完全一致"),
  }),
]);

export const tableToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update_metadata"),
    objectIds,
    patch: tableMetadataPatch,
  }),
  z.object({
    action: z.literal("set_domain"),
    objectIds,
    domainId: z.string(),
  }),
  z.object({
    action: z.literal("set_time_dimension"),
    objectIds,
    timeDimension: z.string().max(80),
  }),
  z.object({
    action: z.literal("set_recall"),
    objectIds,
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("set_default_filter"),
    objectId: z.string().min(1),
    filter: conditionGroupSchema.describe("条件树；空 items = 清除默认筛选"),
  }),
  z.object({
    action: z.literal("set_grain"),
    objectId: z.string().min(1),
    grain: z.array(z.string().min(1)).max(20).describe("粒度键；空数组 = 清除"),
    grainNote: z.string().max(200).default(""),
  }),
]);

export const columnToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update"),
    columnIds,
    patch: columnCatalogPatch,
  }),
  z.object({
    action: z.literal("update_assets"),
    columnIds,
    patch: columnAssetPatch,
  }),
  z.object({
    action: z.literal("set_tags"),
    columnIds,
    tags: z.array(z.string().min(1)).max(20),
    mode: z.enum(["append", "replace"]).default("append"),
  }),
]);

export const tagToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    key: z.string().max(60).optional(),
    name: z.string().min(1).max(40),
    description: z.string().max(500).default(""),
  }),
  z.object({
    action: z.literal("update"),
    tagId: z.string().min(1),
    name: z.string().min(1).max(40).optional(),
    description: z.string().max(500).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("delete"),
    tagId: z.string().min(1),
    confirm: z.string().min(1).describe("确认串：必须与标签名称完全一致"),
  }),
]);

export const definitionToolInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), ...definitionDraftSchema.shape }),
  z.object({ action: z.literal("update"), definitionId: z.string().min(1), ...definitionDraftSchema.shape }),
  z.object({
    action: z.literal("set_status"),
    definitionId: z.string().min(1),
    enabled: z.boolean().optional(),
    status: z.enum(["draft", "certified", "deprecated"]).optional(),
    reviewNeeded: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("delete"),
    definitionId: z.string().min(1),
    confirm: z.string().min(1).describe("确认串：必须与业务口径名称完全一致"),
  }),
]);

const relationConditionSchema = z.object({
  side: z.enum(["LEFT", "RIGHT"]).describe("LEFT = 多端（左表），RIGHT = 一端（右表）"),
  column: z.string().min(1).describe("该端的字段名"),
  op: z.enum(CONDITION_OPS),
  values: z.array(z.string()).max(50).default([]).describe("IS NULL / IS NOT NULL 为空；IN / NOT IN 多个；BETWEEN 不支持"),
});

export const relationToolInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    leftTableId: z.string().min(1).describe("多端表 objectId"),
    leftColumns: z.array(z.string().min(1)).min(1).max(10),
    rightTableId: z.string().min(1).describe("一端表 objectId"),
    rightColumns: z.array(z.string().min(1)).min(1).max(10),
    joinType: z.enum(["left", "inner"]).default("left"),
    cardinality: z.enum(["many_to_one", "one_to_one", "one_to_many", "many_to_many"]).optional(),
    conditions: z.array(relationConditionSchema).max(20).default([]),
    description: z.string().max(500).default(""),
  }),
  z.object({
    action: z.literal("update"),
    relationId: z.string().min(1),
    joinType: z.enum(["left", "inner"]).optional(),
    cardinality: z.enum(["many_to_one", "one_to_one", "one_to_many", "many_to_many"]).optional(),
    conditions: z.array(relationConditionSchema).max(20).optional(),
    description: z.string().max(500).optional(),
  }),
  z.object({
    action: z.literal("toggle"),
    relationId: z.string().min(1),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal("declare_lookup"),
    relationId: z.string().min(1),
    displayColumns: z.array(z.string().min(1)).min(1).max(20).describe("右表（一端）要自动带出的展示列"),
  }),
  z.object({
    action: z.literal("revoke_lookup"),
    relationId: z.string().min(1),
  }),
  z.object({
    action: z.literal("delete"),
    relationId: z.string().min(1),
    confirm: z.string().min(1).describe("确认串：必须与 govern_inspect 返回的 edge 完全一致"),
  }),
]);

export const submitToolInput = z.object({
  title: z.string().min(1).max(80),
  summary: z.string().min(1).max(500),
});

export type DomainToolInput = z.infer<typeof domainToolInput>;
export type TableToolInput = z.infer<typeof tableToolInput>;
export type ColumnToolInput = z.infer<typeof columnToolInput>;
export type TagToolInput = z.infer<typeof tagToolInput>;
export type DefinitionToolInput = z.infer<typeof definitionToolInput>;
export type RelationToolInput = z.infer<typeof relationToolInput>;

/* ------------------------------------------------------------------ 动作定义 */

export type ToolActionDef = {
  /** 与 `ProposalOp.actionId` / `RawProposalOp.op` 对齐，如 "domain.create" */
  id: string;
  permission: Permission;
  risk: "low" | "medium" | "high";
  /** 只有管理员可以暂存 / 审批（删除类） */
  adminOnly?: boolean;
  build(input: Record<string, unknown>): RawProposalOp;
};

function actionId(resource: string, input: Record<string, unknown>): string {
  return `${resource}.${String(input.action ?? "")}`;
}

export const TOOL_ACTIONS: Record<string, ToolActionDef> = {
  "domain.create": {
    id: "domain.create",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "domain.create",
      key: i.key as string | undefined,
      name: i.name as string,
      description: i.description as string,
      coreEntities: i.coreEntities as string[],
      enabled: i.enabled as boolean,
    }),
  },
  "domain.update": {
    id: "domain.update",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "domain.update",
      domainId: i.domainId as string,
      ...(i.name !== undefined ? { name: i.name as string } : {}),
      ...(i.description !== undefined ? { description: i.description as string } : {}),
      ...(i.coreEntities !== undefined ? { coreEntities: i.coreEntities as string[] } : {}),
      ...(i.enabled !== undefined ? { enabled: i.enabled as boolean } : {}),
    }),
  },
  "domain.assign_tables": {
    id: "domain.assign_tables",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({ op: "domain.assign_tables", domainId: i.domainId as string, objectIds: i.objectIds as string[] }),
  },
  "domain.set_datasource_default": {
    id: "domain.set_datasource_default",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "domain.set_datasource_default",
      datasourceId: i.datasourceId as string,
      domainId: i.domainId as string,
    }),
  },

  "domain.delete": {
    id: "domain.delete",
    permission: "catalog:write",
    risk: "high",
    adminOnly: true,
    build: (i) => ({ op: "domain.delete", domainId: i.domainId as string, confirm: i.confirm as string }),
  },

  "table.update_metadata": {
    id: "table.update_metadata",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "table.batch_patch",
      objectIds: i.objectIds as string[],
      patch: i.patch as Record<string, never>,
    }),
  },
  "table.set_domain": {
    id: "table.set_domain",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({ op: "table.set_domain", objectIds: i.objectIds as string[], domainId: i.domainId as string }),
  },
  "table.set_time_dimension": {
    id: "table.set_time_dimension",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "table.batch_patch",
      objectIds: i.objectIds as string[],
      patch: { timeDimension: i.timeDimension as string },
    }),
  },
  "table.set_recall": {
    id: "table.set_recall",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "table.batch_patch",
      objectIds: i.objectIds as string[],
      patch: { enabled: i.enabled as boolean },
    }),
  },

  "table.set_default_filter": {
    id: "table.set_default_filter",
    permission: "catalog:write",
    risk: "high",
    build: (i) => ({
      op: "table.set_default_filter",
      objectId: i.objectId as string,
      filter: i.filter as never,
    }),
  },
  "table.set_grain": {
    id: "table.set_grain",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "table.set_grain",
      objectId: i.objectId as string,
      grain: i.grain as string[],
      grainNote: (i.grainNote as string) ?? "",
    }),
  },

  "column.update": {
    id: "column.update",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "column.batch_patch",
      columnIds: i.columnIds as string[],
      patch: i.patch as Record<string, never>,
    }),
  },
  "column.update_assets": {
    id: "column.update_assets",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "column.batch_patch",
      columnIds: i.columnIds as string[],
      patch: i.patch as Record<string, never>,
    }),
  },
  "column.set_tags": {
    id: "column.set_tags",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "column.set_tags",
      columnIds: i.columnIds as string[],
      tags: i.tags as string[],
      mode: i.mode as "append" | "replace",
    }),
  },

  "tag.create": {
    id: "tag.create",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "tag.create",
      key: i.key as string | undefined,
      name: i.name as string,
      description: i.description as string,
    }),
  },
  "tag.update": {
    id: "tag.update",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({
      op: "tag.update",
      tagId: i.tagId as string,
      ...(i.name !== undefined ? { name: i.name as string } : {}),
      ...(i.description !== undefined ? { description: i.description as string } : {}),
      ...(i.enabled !== undefined ? { enabled: i.enabled as boolean } : {}),
    }),
  },

  "tag.delete": {
    id: "tag.delete",
    permission: "catalog:write",
    risk: "high",
    adminOnly: true,
    build: (i) => ({ op: "tag.delete", tagId: i.tagId as string, confirm: i.confirm as string }),
  },

  "relation.create": {
    id: "relation.create",
    permission: "catalog:write",
    risk: "high",
    build: (i) => ({
      op: "relation.create",
      leftTableId: i.leftTableId as string,
      leftColumns: i.leftColumns as string[],
      rightTableId: i.rightTableId as string,
      rightColumns: i.rightColumns as string[],
      joinType: (i.joinType as "left" | "inner") ?? "left",
      ...(i.cardinality ? { cardinality: i.cardinality as "many_to_one" | "one_to_one" | "one_to_many" | "many_to_many" } : {}),
      conditions: ((i.conditions as { side: "LEFT" | "RIGHT"; column: string; op: string; values: string[] }[] | undefined) ?? []).map((c) => ({
        side: c.side,
        column: c.column,
        op: c.op as never,
        values: c.values,
      })),
      description: (i.description as string) ?? "",
    }),
  },
  "relation.update": {
    id: "relation.update",
    permission: "catalog:write",
    risk: "high",
    build: (i) => ({
      op: "relation.update",
      relationId: i.relationId as string,
      ...(i.joinType !== undefined ? { joinType: i.joinType as "left" | "inner" } : {}),
      ...(i.cardinality !== undefined ? { cardinality: i.cardinality as "many_to_one" | "one_to_one" | "one_to_many" | "many_to_many" } : {}),
      ...(i.conditions !== undefined
        ? {
            conditions: ((i.conditions as { side: "LEFT" | "RIGHT"; column: string; op: string; values: string[] }[] | undefined) ?? []).map((c) => ({
              side: c.side,
              column: c.column,
              op: c.op as never,
              values: c.values,
            })),
          }
        : {}),
      ...(i.description !== undefined ? { description: i.description as string } : {}),
    }),
  },
  "relation.toggle": {
    id: "relation.toggle",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({ op: "relation.toggle", relationId: i.relationId as string, enabled: i.enabled as boolean }),
  },
  "relation.declare_lookup": {
    id: "relation.declare_lookup",
    permission: "catalog:write",
    risk: "high",
    build: (i) => ({
      op: "relation.declare_lookup",
      relationId: i.relationId as string,
      displayColumns: i.displayColumns as string[],
    }),
  },
  "relation.revoke_lookup": {
    id: "relation.revoke_lookup",
    permission: "catalog:write",
    risk: "medium",
    build: (i) => ({ op: "relation.revoke_lookup", relationId: i.relationId as string }),
  },
  "relation.delete": {
    id: "relation.delete",
    permission: "catalog:write",
    risk: "high",
    adminOnly: true,
    build: (i) => ({ op: "relation.delete", relationId: i.relationId as string, confirm: i.confirm as string }),
  },

  "definition.create": {
    id: "definition.create",
    permission: "metric:write",
    risk: "medium",
    build: (i) => {
      const { action: _action, ...draft } = i;
      return { op: "definition.create", ...(draft as Omit<RawProposalOp & { op: "definition.create" }, "op">) };
    },
  },
  "definition.update": {
    id: "definition.update",
    permission: "metric:write",
    risk: "medium",
    build: (i) => {
      const { action: _action, ...draft } = i;
      return { op: "definition.update", ...(draft as Omit<RawProposalOp & { op: "definition.update" }, "op">) };
    },
  },
  "definition.delete": {
    id: "definition.delete",
    permission: "metric:write",
    risk: "high",
    adminOnly: true,
    build: (i) => ({ op: "definition.delete", definitionId: i.definitionId as string, confirm: i.confirm as string }),
  },
  "definition.set_status": {
    id: "definition.set_status",
    permission: "metric:write",
    risk: "low",
    build: (i) => ({
      op: "definition.set_status",
      definitionId: i.definitionId as string,
      ...(i.enabled !== undefined ? { enabled: i.enabled as boolean } : {}),
      ...(i.status !== undefined ? { status: i.status as "draft" | "certified" | "deprecated" } : {}),
      ...(i.reviewNeeded !== undefined ? { reviewNeeded: i.reviewNeeded as boolean } : {}),
    }),
  },
};

export function requireToolAction(resource: string, input: Record<string, unknown>): ToolActionDef {
  const id = actionId(resource, input);
  const def = TOOL_ACTIONS[id];
  if (!def) throw new Error(`未知治理动作：${id}`);
  return def;
}
