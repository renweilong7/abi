/**
 * Pi worker 的系统提示词。
 *
 * 复用 ABI 原来的 ask / govern / chart 提示词，但做两处适配：
 *   1. 平台工具在 Pi 里以 MCP 名 `mcp__abi__<tool>` 出现；提示词里的裸工具名统一加前缀，
 *      避免模型按原名称调用而找不到工具。
 *   2. 只有 ask 模式 + 有 sandbox:use 权限时，才告诉模型可以使用沙箱里的本地代码工具。
 *      治理模式和没有权限的用户不开放本地 bash/read/write/edit。
 */
import { can, type SessionUser } from "@/server/auth";
import { ALL_TOOLS } from "@/server/tools/registry";
import { governInspectTool } from "@/server/tools/govern-inspect";
import { availableGovernTools } from "./govern-tools";
import { sandboxLoadDataTool, sandboxPublishArtifactTool } from "./sandbox-tools";
import { isSandboxConfigured } from "@/server/sandbox/config";
import type { TaskScope } from "./run-stream";
import type { ConversationMode } from "./turns";
import { buildAgentSystemPrompt } from "./system-prompt";
import { CHART_TOOLS } from "./chart-tools";
import type { DatePreset } from "@/types/dashboard";

const MCP_PREFIX = "mcp__abi__";

function todayString(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function platformToolNames(user: SessionUser): string[] {
  const names = new Set<string>();
  for (const t of ALL_TOOLS) names.add(t.name);
  for (const t of CHART_TOOLS) names.add(t.name);
  names.add(sandboxLoadDataTool.name);
  names.add(sandboxPublishArtifactTool.name);
  names.add(governInspectTool.name);
  for (const t of availableGovernTools({ user })) names.add(t.name);
  return [...names].sort((a, b) => b.length - a.length);
}

function prefixToolNames(prompt: string, names: string[]): string {
  let out = prompt;
  for (const name of names) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, "g"), `${MCP_PREFIX}${name}`);
  }
  return out;
}

export function localCodeEnabledFor(user: SessionUser, mode: ConversationMode): boolean {
  return mode === "ask" && can(user, "sandbox:use") && isSandboxConfigured();
}

const LOCAL_CODE_SECTION = [
  "## 本地代码与产物",
  "",
  "- 你在隔离沙箱的 `/workspace` 中，可直接使用 `bash`、`read`、`write`、`edit` 和预装 Python（pandas / numpy / matplotlib / seaborn / scipy / scikit-learn / openpyxl / python-pptx / reportlab / jinja2 等）。",
  "- 平台数据先用 `mcp__abi__execute_sql` 获取；需要进一步分析时，调用 `mcp__abi__sandbox_load_data(runId, mode)` 把结果加载成 CSV，再用本地 Python 读取文件。返回的 `file` 就是沙箱里的路径。",
  "- 同一会话共享 `/workspace`（持久卷）；容器回收后文件仍在。不要假设跨会话保留。",
  "- 生成的图表 / 报表必须调用 `mcp__abi__sandbox_publish_artifact(path)` 发布，否则用户看不到文件。",
  "- 只能通过平台 MCP 工具访问平台能力；不要尝试连接数据库、访问外网或读取平台密钥。",
  "- 中文图表请设置 `plt.rcParams['font.sans-serif'] = ['Noto Sans CJK SC', 'DejaVu Sans']` 与 `plt.rcParams['axes.unicode_minus'] = False`。",
  "- 不要 print 整张表或整份数据；stdout/stderr 只输出摘要与校验，明细写文件。",
  "",
].join("\n");

export function buildPiSystemPrompt(params: {
  user: SessionUser;
  mode: ConversationMode;
  scope?: TaskScope | null;
  hasHistory?: boolean;
  queryMaxRows?: number;
  dashboardDefaultDatePreset?: DatePreset;
  dashboardMaxDateSpanDays?: number;
}): string {
  const base = buildAgentSystemPrompt({
    user: params.user,
    mode: params.mode,
    scope: params.scope ?? null,
    today: todayString(),
    hasHistory: params.hasHistory ?? false,
    queryMaxRows: params.queryMaxRows,
    dashboardDefaultDatePreset: params.dashboardDefaultDatePreset,
    dashboardMaxDateSpanDays: params.dashboardMaxDateSpanDays,
  });

  let prompt = prefixToolNames(base, platformToolNames(params.user));
  if (localCodeEnabledFor(params.user, params.mode)) {
    const marker = "## SQL 编写纪律";
    prompt = prompt.includes(marker)
      ? prompt.replace(marker, `${LOCAL_CODE_SECTION}\n${marker}`)
      : `${prompt}\n\n${LOCAL_CODE_SECTION}`;
  }
  return prompt;
}

export { MCP_PREFIX };
