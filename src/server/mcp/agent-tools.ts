/**
 * 内部 Agent MCP profile 的工具池
 *
 * 沙箱里的 Pi worker 通过 `/api/agent/mcp` 调用平台工具。它与公开 `/api/mcp`
 * 的差别：
 *   - 工具池随会话模式变化（ask = 问数工具；govern = 治理工具；chart = 建图工具）；
 *   - 额外带上只给内置侧的数据/产物桥（`sandbox_load_data` / `sandbox_publish_artifact`），
 *     但**不再暴露 `sandbox_run_python`**：Pi 自己就在沙箱里，可直接用 Python；
 *   - `ask_user` 由 Pi 扩展 UI 提供，不走 MCP；
 *   - 治理工具需要本轮 `ProposalSession`，由 runner 通过 RunningTurn 注入。
 */
import type { SessionUser } from "@/server/auth";
import { can } from "@/server/auth";
import { ALL_TOOLS, type ToolDef } from "@/server/tools/registry";
import { governInspectTool } from "@/server/tools/govern-inspect";
import { availableGovernTools, type GovernTool } from "@/server/agent/govern-tools";
import { sandboxLoadDataTool, sandboxPublishArtifactTool } from "@/server/agent/sandbox-tools";
import { isSandboxConfigured } from "@/server/sandbox/config";
import type { ProposalToolApi } from "@/server/govern/proposal-api";
import type { ToolContext } from "@/server/tools/context";
import type { ConversationMode } from "@/server/agent/turns";
import { CHART_TOOLS } from "@/server/agent/chart-tools";

export type AgentToolProfile = {
  tools: ToolDef<any, any>[];
};

function wrapGovernTool(def: GovernTool, getApi: () => ProposalToolApi | undefined): ToolDef<any, any> {
  // wrapper 在真正调用时才取本轮 proposal API；这样 tools/list 在 worker 空闲时
  // 也能给出稳定完整的工具列表，而实际执行仍由当前轮次决定有没有提案通道。
  return {
    name: def.name,
    description: def.description,
    input: def.input,
    handler: (input, toolCtx) => def.handler(input, toolCtx, getApi()),
  } as ToolDef<any, any>;
}

function sandboxDataTools(user: SessionUser): ToolDef<any, any>[] {
  if (!can(user, "sandbox:use") || !isSandboxConfigured()) return [];
  return [
    sandboxLoadDataTool as unknown as ToolDef<any, any>,
    sandboxPublishArtifactTool as unknown as ToolDef<any, any>,
  ];
}

export function buildAgentToolProfile(params: {
  user: SessionUser;
  mode: ConversationMode;
  /** 治理工具执行时按当前活跃轮次解析提案通道；tools/list 阶段不要求存在 */
  getProposalApi?: () => ProposalToolApi | undefined;
}): AgentToolProfile {
  if (params.mode === "ask") {
    return { tools: [...ALL_TOOLS, ...sandboxDataTools(params.user)] };
  }

  if (params.mode === "chart") {
    // 建图只给受治理只读工具 + 图表工具；不给 sandbox、导出或治理写工具。
    const chartReadTools = new Set([
      "list_datasources",
      "search_assets",
      "browse_catalog",
      "get_table_detail",
      "get_table_relations",
      "execute_sql",
    ]);
    return {
      tools: [
        ...ALL_TOOLS.filter((t) => chartReadTools.has(t.name)),
        ...(CHART_TOOLS as unknown as ToolDef<any, any>[]),
      ],
    };
  }

  const tools: ToolDef<any, any>[] = [governInspectTool as unknown as ToolDef<any, any>];
  const getApi = params.getProposalApi ?? (() => undefined);
  for (const def of availableGovernTools({ user: params.user })) {
    tools.push(wrapGovernTool(def, getApi));
  }
  return { tools };
}
