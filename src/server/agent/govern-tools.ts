/**
 * 治理模式的资源族工具（P0）：只暂存，不直接写库。
 *
 * 工具名与功能清单对齐（domain / table / column / tag / definition），
 * 但底层仍然是同一份提案：`govern_*` 暂存 → `govern_submit` 冻结 → 人工审批 →
 * `applyProposal` 一个事务应用。
 *
 * 这个文件只依赖工具层与提案服务，不依赖具体 Agent 运行时；Pi worker 通过内部 MCP 调用。
 */
import type { z } from "zod";
import type { ToolContext } from "@/server/tools/context";
import { ToolError } from "@/server/tools/context";
import { can } from "@/server/auth";
import {
  countSubmittedProposalsOfTurn,
  getDraftRowOfTurn,
  getProposalView,
  stageDraftOp,
  submitDraft,
} from "@/server/govern/proposals";
import {
  proposalOutcomeMessage,
  waitForProposal,
  type ProposalOutcome,
} from "@/server/govern/proposal-broker";
import { MAX_PROPOSALS_PER_RUN, type ProposalToolApi } from "@/server/govern/proposal-api";
import {
  columnToolInput,
  definitionToolInput,
  domainToolInput,
  relationToolInput,
  requireToolAction,
  submitToolInput,
  tableToolInput,
  tagToolInput,
  type ColumnToolInput,
  type DefinitionToolInput,
  type DomainToolInput,
  type RelationToolInput,
  type TableToolInput,
  type TagToolInput,
} from "@/server/govern/tool-actions";
import type { ProposalPreview } from "@/server/govern/proposal-types";

export type GovernTool = {
  name: string;
  description: string;
  input: z.ZodType<unknown>;
  handler: (input: unknown, ctx: ToolContext, api: ProposalToolApi | undefined) => Promise<unknown>;
};

/** 把服务层的校验错误转成模型能自我修正的 invalid_input */
function asToolError(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  const issues = (e as { issues?: string[] }).issues;
  const message = (e as Error)?.message ?? "治理操作失败";
  return new ToolError(issues?.length ? `${message}：${issues.join("；")}` : message, "invalid_input");
}

type StagedToolResult = {
  status: "staged";
  draftId: string;
  appended: boolean;
  preview: ProposalPreview;
  message: string;
};

type NoopToolResult = {
  status: "noop";
  preview: ProposalPreview;
  message: string;
};

async function stage(
  resource: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
  api: ProposalToolApi | undefined,
): Promise<StagedToolResult | NoopToolResult> {
  const def = requireToolAction(resource, input);
  if (!can(ctx.user, def.permission)) {
    throw new ToolError(`没有权限（需要 ${def.permission}）`, "forbidden");
  }
  if (def.adminOnly && !ctx.user.isAdmin) {
    throw new ToolError("删除类治理变更只能由管理员发起", "forbidden");
  }
  if (!api) throw new ToolError("提案通道不可用：当前不在治理会话中", "internal");
  if (!ctx.conversationId || !ctx.turnId) {
    throw new ToolError("暂存变更需要会话与轮次信息，当前上下文缺失", "internal");
  }

  const op = def.build(input);
  let r;
  try {
    r = await stageDraftOp({
      conversationId: ctx.conversationId,
      turnId: ctx.turnId,
      user: ctx.user,
      op,
    });
  } catch (e) {
    throw asToolError(e);
  }
  if (r.status === "noop") {
    return {
      status: "noop",
      preview: r.preview,
      message: `${r.message}。没有写入任何资产，也没有生成新的变更项。`,
    };
  }

  api.emitProposal(r.draftId);
  return {
    status: "staged",
    draftId: r.draftId,
    appended: r.appended,
    preview: r.preview,
    message:
      `已暂存 ${def.id}，**尚未生效**。` +
      "继续暂存其他变更，最后必须调用 govern_submit 生成提案；" +
      "只有拿到 status=\"applied\" 才能说已修改。",
  };
}

/* ------------------------------------------------------------------ 各资源工具 */

async function domainHandler(input: DomainToolInput, ctx: ToolContext, api?: ProposalToolApi) {
  return stage("domain", input as unknown as Record<string, unknown>, ctx, api);
}

async function tableHandler(input: TableToolInput, ctx: ToolContext, api?: ProposalToolApi) {
  return stage("table", input as unknown as Record<string, unknown>, ctx, api);
}

async function columnHandler(input: ColumnToolInput, ctx: ToolContext, api?: ProposalToolApi) {
  return stage("column", input as unknown as Record<string, unknown>, ctx, api);
}

async function tagHandler(input: TagToolInput, ctx: ToolContext, api?: ProposalToolApi) {
  return stage("tag", input as unknown as Record<string, unknown>, ctx, api);
}

async function definitionHandler(input: DefinitionToolInput, ctx: ToolContext, api?: ProposalToolApi) {
  return stage("definition", input as unknown as Record<string, unknown>, ctx, api);
}

async function relationHandler(input: RelationToolInput, ctx: ToolContext, api?: ProposalToolApi) {
  return stage("relation", input as unknown as Record<string, unknown>, ctx, api);
}

type SubmitResult =
  | { status: "noop"; message: string; skippedAlreadyMatchedCount: number }
  | { status: "applied"; proposalId: string; appliedCount: number; skippedCount: number; revertable: boolean; message: string }
  | { status: "rejected"; proposalId: string; message: string }
  | { status: "pending_offline"; proposalId: string; pendingCount: number; message: string };

async function submitHandler(
  input: { title: string; summary: string },
  ctx: ToolContext,
  api?: ProposalToolApi,
): Promise<SubmitResult> {
  if (!api) throw new ToolError("提案通道不可用：当前不在治理会话中", "internal");
  if (!ctx.conversationId || !ctx.turnId) {
    throw new ToolError("提交提案需要会话与轮次信息，当前上下文缺失", "internal");
  }
  const session = api.session;
  /** 额度按轮算：查这一轮已提交的提案数（草稿不计；数据库是真相） */
  const submitted = await countSubmittedProposalsOfTurn(ctx.conversationId, ctx.turnId);
  if (submitted >= MAX_PROPOSALS_PER_RUN) {
    throw new ToolError(
      `本轮已经提交过 ${MAX_PROPOSALS_PER_RUN} 份提案，不能再提交了。请用一句话总结已经提交的内容，让用户在对话记录里审批。`,
      "invalid_input",
    );
  }

  const draft = await getDraftRowOfTurn(ctx.conversationId, ctx.turnId, ctx.user.id);
  if (!draft) {
    throw new ToolError("当前轮次还没有暂存任何变更。先用 govern_domain / govern_table / govern_column 等工具暂存，再提交。", "invalid_input");
  }

  let result;
  try {
    result = await submitDraft(draft.id, ctx.user, {
      title: input.title.trim(),
      summary: input.summary.trim(),
    });
  } catch (e) {
    throw asToolError(e);
  }
  if ("empty" in result) {
    return {
      status: "noop",
      skippedAlreadyMatchedCount: result.preview.skippedAlreadyMatchedCount,
      message: "无需修改：所有目标已经是目标状态，没有生成提案卡。请直接告诉用户「已经是这个状态，不需要改动」。",
    };
  }

  api.emitProposal(draft.id);

  const outcome = await waitForProposal(session, draft.id, {});
  const view = await getProposalView(draft.id, ctx.user);
  return toSubmitResult(draft.id, result.expanded.preview, outcome, view?.status ?? "pending");
}

function toSubmitResult(
  proposalId: string,
  preview: ProposalPreview,
  outcome: ProposalOutcome,
  status: string,
): SubmitResult {
  if (outcome.status === "applied") {
    return {
      status: "applied",
      proposalId,
      appliedCount: outcome.appliedCount,
      skippedCount: preview.conflictCount + preview.skippedAlreadyMatchedCount,
      revertable: true,
      message: proposalOutcomeMessage(outcome),
    };
  }
  if (outcome.status === "rejected") {
    return { status: "rejected", proposalId, message: proposalOutcomeMessage(outcome) };
  }
  return {
    status: "pending_offline",
    proposalId,
    pendingCount: 0,
    message: `${proposalOutcomeMessage(outcome)}当前状态：${status === "pending" ? "待确认" : status}。`,
  };
}

/* ------------------------------------------------------------------ 工具定义 */

const stagedNote =
  "**只暂存，不写库、不生效**。所有变更必须在最后调用 govern_submit 生成提案，交人审批。";

export const governDomainTool: GovernTool = {
  name: "govern_domain",
  description:
    `暂存业务域变更：create / update / assign_tables / set_datasource_default / delete。${stagedNote} ` +
    "delete 仅管理员可用，confirm 必须与域名完全一致；不要批量删除。 " +
    "改域说明前先 govern_inspect view=\"domains\" 拿 domainId / datasourceId / objectId；" +
    "域说明必须写清「做什么」与「【不含】什么」。",
  input: domainToolInput,
  handler: domainHandler as GovernTool["handler"],
};

export const governTableTool: GovernTool = {
  name: "govern_table",
  description:
    `暂存表级配置：update_metadata（中文名/描述/负责人/认证/别名/关键词）、set_domain、set_time_dimension、set_recall、set_default_filter、set_grain。${stagedNote} ` +
    "objectIds 必须是 govern_inspect 返回的真实 id；停用召回前先看表的引用情况。",
  input: tableToolInput,
  handler: tableHandler as GovernTool["handler"],
};

export const governColumnTool: GovernTool = {
  name: "govern_column",
  description:
    `暂存字段配置：update（启用/中文名/注释/语义/角色/敏感级）、update_assets（别名/关键词）、set_tags（追加或替换标签）。${stagedNote} ` +
    "columnIds 用 govern_inspect 的 columnId；停用字段前先看 usedBy。",
  input: columnToolInput,
  handler: columnHandler as GovernTool["handler"],
};

export const governTagTool: GovernTool = {
  name: "govern_tag",
  description:
    `暂存标签词表变更：create / update / delete。${stagedNote} ` +
    "标签是字段的业务含义标签，不是业务域；delete 仅管理员可用，confirm 必须与标签名完全一致；" +
    "单次删除影响超过 200 个字段时会拒绝，请到标签页人工处理。",
  input: tagToolInput,
  handler: tagHandler as GovernTool["handler"],
};

export const governDefinitionTool: GovernTool = {
  name: "govern_definition",
  description:
    `暂存业务口径变更：create / update / set_status / delete。${stagedNote} ` +
    "delete 仅管理员可用，confirm 必须与口径名完全一致。 " +
    "口径是「业务定义文本 + 输入绑定」，平台不解析、不执行；" +
    "inputs 必须用 govern_inspect 的 fieldId（不是 columnId），不许编造字段；" +
    "update 是整份替换（定义 + 绑定一起传）。",
  input: definitionToolInput,
  handler: definitionHandler as GovernTool["handler"],
};

export const governRelationTool: GovernTool = {
  name: "govern_relation",
  description:
    `暂存关联关系变更：create / update / toggle / declare_lookup / revoke_lookup / delete。${stagedNote} ` +
    "create 的 leftTableId/rightTableId 与列名必须来自 govern_inspect；多端在左、一端在右；" +
    "跨库关联必须显式给 cardinality；declare_lookup 只允许 many_to_one / one_to_one；" +
    "delete 仅管理员可用，confirm 必须与 inspect 返回的 edge 完全一致。",
  input: relationToolInput,
  handler: relationHandler as GovernTool["handler"],
};

export const governSubmitTool: GovernTool = {
  name: "govern_submit",
  description:
    "把本轮暂存的治理变更合并成一份提案，交人审批。**这是唯一让变更进入审批的入口**：" +
    "不调用它，暂存的操作不会生效。调用后本轮会暂停等用户点「确认应用 / 取消」；" +
    "只有拿到 status=\"applied\" 才能对用户说已修改。",
  input: submitToolInput,
  handler: submitHandler as unknown as GovernTool["handler"],
};

/** 按当前用户权限可用的治理写工具（govern_inspect / ask_user 另行注册） */
export function availableGovernTools(ctx: Pick<ToolContext, "user">): GovernTool[] {
  const out: GovernTool[] = [];
  if (can(ctx.user, "catalog:write")) {
    out.push(governDomainTool, governTableTool, governColumnTool, governTagTool, governRelationTool);
  }
  if (can(ctx.user, "metric:write")) out.push(governDefinitionTool);
  if (out.length > 0) out.push(governSubmitTool);
  return out;
}
