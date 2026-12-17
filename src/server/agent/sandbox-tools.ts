/**
 * 内置 Agent 的代码沙箱工具
 *
 * 两个平台工具只做「编排」：把已授权的查询结果送进沙箱、把工作区文件发布成平台产物。
 * 代码执行（Python / bash）已经由沙箱内 Pi worker 的本地工具完成，不再有平台侧的
 * `sandbox_run_python`。真正的隔离在独立 sandbox 服务里（见 sandbox/server.py）。
 *
 * 刻意**不放进 `ALL_TOOLS`**：只通过内部 Agent MCP profile 暴露给内置 worker。
 */
import { z } from "zod";
import { can } from "@/server/auth";
import { ToolError, type ToolContext } from "@/server/tools/context";
import { artifactUsageForTurn, publishArtifact } from "@/server/artifacts/store";
import { basenameOfPath, isHtmlMime, isPreviewableMime, mimeForFilename, sanitizeArtifactFilename } from "@/server/artifacts/mime";
import { getSandboxConfig } from "@/server/sandbox/config";
import { downloadSandboxFile } from "@/server/sandbox/client";
import { loadRunData } from "@/server/sandbox/data";
import {
  markSandboxSessionMissing,
  normalizeSandboxError,
  withSandboxSessionRecovery,
} from "@/server/sandbox/session";
import type { ToolExecutionOptions } from "@/server/tools/registry";

const MAX_ARTIFACTS_PER_TURN = 20;

function requireSandboxPermission(ctx: ToolContext): void {
  if (!can(ctx.user, "sandbox:use")) {
    throw new ToolError("没有代码沙箱权限（需要 sandbox:use）", "forbidden", [
      "请联系管理员为你的角色勾选「使用代码沙箱」权限",
    ]);
  }
  if (!getSandboxConfig()) {
    throw new ToolError("代码沙箱未配置（缺少 ABI_SANDBOX_URL / ABI_SANDBOX_TOKEN）", "forbidden");
  }
}

function normalizeWorkspacePath(raw: string): string {
  let p = (raw ?? "").trim();
  if (p.startsWith("/workspace/")) p = p.slice("/workspace/".length);
  if (p.startsWith("./")) p = p.slice(2);
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("\u0000")) {
    throw new ToolError("path 必须是沙箱工作区内的相对路径（例如 outputs/report.html）", "invalid_input");
  }
  const parts = p.split("/").filter((x) => x.length > 0);
  if (parts.some((x) => x === "." || x === "..")) {
    throw new ToolError("path 不能包含 . 或 ..", "invalid_input");
  }
  if (parts[0] === ".abi") throw new ToolError("不能发布内部路径 .abi", "invalid_input");
  return parts.join("/");
}

/* ------------------------------------------------------------------ sandbox_load_data */

export const sandboxLoadDataInput = z
  .object({
    runId: z
      .string()
      .min(1)
      .describe("要加载的结果 ID：来自 execute_sql 的返回（或 list_query_runs），不带 abi:// 前缀"),
    mode: z
      .enum(["cache", "full"])
      .default("cache")
      .describe(
        "cache = 读取结果工作区里已落盘的前 ≤1000 行（快）；" +
          "full = 回到源库按同一条已校验 SQL 全量重跑并流式写入沙箱（≤20 万行）。" +
          "查询结果 isComplete=false 或需要完整明细时用 full。",
      ),
    name: z
      .string()
      .max(120)
      .optional()
      .describe("可选：沙箱里的 CSV 文件名（只允许文件名，不允许路径；实际路径会带 data/ 前缀和 runId 后缀）"),
  })
  .strict();

export type SandboxLoadDataInput = z.infer<typeof sandboxLoadDataInput>;

export const sandboxLoadDataTool = {
  name: "sandbox_load_data",
  description:
    "把一条已经执行过的查询结果（runId）作为 CSV 放进当前会话的代码沙箱，供 pandas / Python 分析。" +
    "数据只包含当前用户有权看到、且已经套用行级过滤和列脱敏的结果，不需要也不要自己拼路径。" +
    "**优先用它而不是把数据贴进 Python 代码或上下文**。" +
    "mode='cache' 读取结果工作区的缓存（≤1000 行，快速）；mode='full' 会回到源库按原 SQL 全量重跑（≤20 万行）。" +
    "返回的 file 是 CSV 在沙箱工作区里的路径（例如 data/xxx.csv），后续在 Python 里用 pandas.read_csv(file) 读取。" +
    "如果结果 isComplete=false，cache 模式只有前 1000 行，完整分析请用 full。" +
    "不要用它绕过 SQL 闸门：Python 只能分析这里送进来的数据，沙箱没有数据库连接。",
  input: sandboxLoadDataInput,
  mutates: false,
  handler: async (input: SandboxLoadDataInput, ctx: ToolContext, opts?: ToolExecutionOptions) => {
    requireSandboxPermission(ctx);
    return loadRunData({
      userId: ctx.user.id,
      conversationId: ctx.conversationId ?? null,
      turnId: ctx.turnId ?? null,
      runId: input.runId,
      mode: input.mode,
      name: input.name,
      signal: opts?.signal,
    });
  },
};

/* ------------------------------------------------------------------ sandbox_publish_artifact */

export const sandboxPublishArtifactInput = z
  .object({
    path: z.string().min(1).describe("沙箱工作区里的相对路径，例如 outputs/chart.png 或 report.html"),
    title: z.string().max(200).optional().describe("可选：产物标题（对话卡片上展示）"),
    description: z.string().max(2000).optional().describe("可选：产物说明，告诉用户这张图/报表讲什么"),
  })
  .strict();

export type SandboxPublishArtifactInput = z.infer<typeof sandboxPublishArtifactInput>;

export const sandboxPublishArtifactTool = {
  name: "sandbox_publish_artifact",
  description:
    "把一个已经在沙箱工作区里生成好的文件（图表 / HTML 报表 / PDF / Excel / CSV 等）发布成平台产物，" +
    "让用户可以在对话里直接预览或下载。**生成文件后必须调用它**，否则用户看不到文件。" +
    "支持 png / jpg / svg / pdf / html / xlsx / csv / pptx 等格式；单文件默认上限 25MB。" +
    "产物会按当前轮次保存（同一路径重复发布会覆盖），重新打开会话历史也能下载。" +
    "发布后在最终回答里用一句话告诉用户文件已生成即可，**不要**把文件内容/整段 base64 贴进回答。" +
    "HTML 报表建议做成自包含（内联 CSS、图片用 data URI）；外部资源在预览时会被 CSP 屏蔽，但下载后可正常打开。",
  input: sandboxPublishArtifactInput,
  mutates: false,
  handler: async (input: SandboxPublishArtifactInput, ctx: ToolContext, opts?: ToolExecutionOptions) => {
    requireSandboxPermission(ctx);
    const cfg = getSandboxConfig()!;
    const scope = { userId: ctx.user.id, conversationId: ctx.conversationId ?? null, turnId: ctx.turnId ?? null };
    const path = normalizeWorkspacePath(input.path);

    const turnId = ctx.turnId || `adhoc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const usage = await artifactUsageForTurn(ctx.user.id, turnId).catch(() => ({ count: 0, totalBytes: 0 }));
    if (usage.count >= MAX_ARTIFACTS_PER_TURN) {
      throw new ToolError(`这一轮已经发布了 ${usage.count} 个产物，超过上限 ${MAX_ARTIFACTS_PER_TURN}`, "invalid_input", [
        "把多个文件合并成一个 zip/报表再发布",
      ]);
    }

    let content: Buffer;
    try {
      // 容器被回收但工作区还在：按同一 workspaceKey 重建后重试下载一次
      content = await withSandboxSessionRecovery(scope, (sessionId) =>
        downloadSandboxFile(cfg, sessionId, path, cfg.maxArtifactBytes, { signal: opts?.signal }),
      );
    } catch (e) {
      const err = normalizeSandboxError(e);
      if (err.status === 404 || err.status === 410) {
        markSandboxSessionMissing(scope);
        throw new ToolError("沙箱容器暂时不可用，请稍后重试；持久工作区里的文件会保留", "not_found");
      }
      if (err.status === 422) {
        throw new ToolError(`沙箱工作区里找不到文件 ${path}`, "not_found", [
          "确认 path 是 Pi 在 /workspace 里实际写出的文件（可以在 bash 里用 ls 查看）",
        ]);
      }
      if (err.status === 413) {
        throw new ToolError(err.message, "invalid_input", ["产物超过大小上限；请聚合/压缩，或改用 export_data 导出 CSV"]);
      }
      throw new ToolError(`读取沙箱文件失败：${err.message}`, "execution_failed", [
        "确认 path 是 Pi 在 /workspace 里实际写出的文件（可以在 bash 里用 ls 查看）",
      ]);
    }

    if (usage.totalBytes + content.byteLength > cfg.maxArtifactBytes * 4) {
      throw new ToolError("这一轮的产物总大小超过上限", "invalid_input", ["把数据合并/压缩后再发布，或减少大文件"]);
    }

    const filename = sanitizeArtifactFilename(basenameOfPath(path));
    const mime = mimeForFilename(filename);
    const warnings: string[] = [];
    if (isHtmlMime(mime) && /(?:src|href)\s*=\s*["']https?:\/\//i.test(content.toString("utf8", 0, 1_000_000))) {
      warnings.push("HTML 里引用了外部资源；预览时会按安全策略屏蔽，下载后在浏览器里可正常加载，建议内联为 data URI");
    }

    const artifact = await publishArtifact({
      userId: ctx.user.id,
      conversationId: ctx.conversationId ?? "",
      turnId,
      sourcePath: path,
      filename,
      mime,
      content,
      title: input.title,
      description: input.description,
    });
    const downloadUrl = `/api/artifacts/${encodeURIComponent(artifact.id)}`;
    const previewUrl = isPreviewableMime(mime) ? `${downloadUrl}?inline=1` : undefined;

    return {
      status: "success",
      artifactId: artifact.id,
      path,
      filename: artifact.filename,
      mime: artifact.mime,
      size: artifact.size,
      title: artifact.title,
      description: artifact.description,
      downloadUrl,
      previewUrl,
      previewable: Boolean(previewUrl),
      warnings,
      message: "产物已发布，用户可以在回答下方预览或下载；请在最终回答里简要说明文件内容。",
    };
  },
};
