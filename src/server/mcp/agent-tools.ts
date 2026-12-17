/**
 * 内部 Agent MCP profile 的工具池
 *
 * 沙箱里的 Pi worker 通过 `/api/agent/mcp` 调用平台工具。它与公开 `/api/mcp`
 * 的差别：
 *   - 工具池随会话模式变化（ask = 问数工具；govern = 治理工具）；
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
import type { ProposalToolApi } from "@/server/agent/propose-governance";
import type { ProposalSession } from "@/server/govern/proposal-broker";
import type { ToolContext } from "@/server/tools/context";

export type AgentToolProfile = {
  tools: ToolDef<any, any>[];
};

function wrapGovernTool(def: GovernTool, ctx: Pick<ToolContext, "user">, api: ProposalToolApi): ToolDef<any, any> {
  // wrapper 的 ctx 参数在真正调用时才拿到（内含数据库/权限上下文）
  return {
    name: def.name,
    description: def.description,
    input: def.input,
    handler: (input, toolCtx) => def.handler(input, toolCtx, api),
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
  mode: "ask" | "govern";
  proposalSession?: ProposalSession | null;
  emitProposal?: (proposalId: string) => void;
}): AgentToolProfile {
  if (params.mode === "ask") {
    return { tools: [...ALL_TOOLS, ...sandboxDataTools(params.user)] };
  }

  const tools: ToolDef<any, any>[] = [governInspectTool as unknown as ToolDef<any, any>];
  // 只有当前轮次确实有提案会话时才暴露写工具；否则模型看到一个永远不可用的工具
  if (params.proposalSession && params.emitProposal) {
    const api: ProposalToolApi = {
      session: params.proposalSession,
      emitProposal: params.emitProposal,
    };
    for (const def of availableGovernTools({ user: params.user })) {
      tools.push(wrapGovernTool(def, { user: params.user }, api));
    }
  }
  return { tools };
}
