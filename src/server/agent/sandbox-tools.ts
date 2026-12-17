/**
 * 内置 Agent 的代码沙箱工具
 *
 * 三个工具只做「编排」：把已授权的查询结果送进沙箱、执行 Python、把工作区文件
 * 发布成平台产物。真正的隔离在独立 sandbox 服务里（见 sandbox/server.py）。
 *
 * 刻意**不放进 `ALL_TOOLS`**：代码执行是内置 Agent 增强能力，MCP 外部 Agent
 * 是否需要由后续单独设计；先不扩大 MCP 的暴露面。
 */
import { z } from "zod";
import { can } from "@/server/auth";
import { ToolError, type ToolContext } from "@/server/tools/context";
import { artifactUsageForTurn, publishArtifact } from "@/server/artifacts/store";
import { basenameOfPath, isHtmlMime, isPreviewableMime, mimeForFilename, sanitizeArtifactFilename } from "@/server/artifacts/mime";
import { getSandboxConfig } from "@/server/sandbox/config";
import { downloadSandboxFile, runSandboxPython, type SandboxExecResult } from "@/server/sandbox/client";
import { loadRunData } from "@/server/sandbox/data";
import {
  destroySandboxContainer,
  markSandboxSessionMissing,
  normalizeSandboxError,
  withSandboxSessionRecovery,
} from "@/server/sandbox/session";
import type { ToolExecutionOptions } from "@/server/tools/registry";

/** 一次工具返回给模型的输出上限：防止 print(df) 把上下文撑爆 */
const MAX_TOOL_STDOUT_CHARS = 20_000;
const MAX_TOOL_STDERR_CHARS = 12_000;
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

function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n…（已截断，原长 ${text.length} 字符）`, truncated: true };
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

/* ------------------------------------------------------------------ sandbox_run_python */

export const sandboxRunPythonInput = z
  .object({
    code: z
      .string()
      .min(1)
      .describe(
        "要执行的 Python 3 代码（在 /workspace 下以非 root 用户运行）。" +
          "用 pandas / numpy / matplotlib / openpyxl / python-pptx / reportlab 等已预装库；" +
          "需要图表时保存到文件（例如 outputs/chart.png），不要把图片二进制打印出来。",
      ),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(120_000)
      .optional()
      .describe("可选：执行超时（毫秒），默认 30000，最大 120000"),
  })
  .strict();

export type SandboxRunPythonInput = z.infer<typeof sandboxRunPythonInput>;

export const sandboxRunPythonTool = {
  name: "sandbox_run_python",
  description:
    "在当前会话的隔离沙箱里执行一段 Python 3 代码，用于数据分析、计算和生成图表/报表文件。" +
    "工作目录是 /workspace；同一会话的多次调用共享文件（上一轮保存的脚本/图表/CSV 下一轮还在），容器被回收/服务重启后也会挂回同一持久卷，可反复迭代。" +
    "首先用 sandbox_load_data 把查询结果加载成 CSV，再用 pandas 读取；不要自己构造数据或假设沙箱能访问数据库。" +
    "沙箱没有外网、没有平台密钥，不能 pip install；可用的库包括 pandas / numpy / matplotlib / seaborn / scipy / scikit-learn / openpyxl / xlsxwriter / python-pptx / reportlab / jinja2 / pyarrow。" +
    "生成文件后用 sandbox_publish_artifact 发布给用户下载；图表文件建议放 outputs/ 目录。" +
    "中文图表请设置：plt.rcParams['font.sans-serif'] = ['Noto Sans CJK SC', 'DejaVu Sans']; plt.rcParams['axes.unicode_minus'] = False；" +
    "生成中文 PDF 可用 reportlab 的 UnicodeCIDFont('STSong-Light')，HTML 报表请内联 CSS/图片（data URI）。" +
    "stdout/stderr 只用于给模型看的摘要，**不要 print 整张表或整份数据**（终端输出上限 256KB，超出会截断）；需要保存结果请写文件。" +
    "返回非 0 退出码时看 stderr 修正后重试；超时会终止进程。",
  input: sandboxRunPythonInput,
  mutates: false,
  handler: async (input: SandboxRunPythonInput, ctx: ToolContext, opts?: ToolExecutionOptions) => {
    requireSandboxPermission(ctx);
    const cfg = getSandboxConfig()!;
    const scope = { userId: ctx.user.id, conversationId: ctx.conversationId ?? null, turnId: ctx.turnId ?? null };
    const timeoutMs = Math.min(cfg.maxExecTimeoutMs, Math.max(1000, input.timeoutMs ?? cfg.execTimeoutMs));
    let result: SandboxExecResult;
    try {
      // 容器被回收/服务重启时，自动按同一工作区重建容器并重试一次；文件不会丢
      result = await withSandboxSessionRecovery(scope, (sessionId) =>
        runSandboxPython(cfg, sessionId, input.code, timeoutMs, { signal: opts?.signal }),
      );
    } catch (e) {
      if (opts?.signal?.aborted) {
        // 用户点了停止：请求已经取消，但沙箱里的进程可能还在跑；销毁会话让容器立即退出
        await destroySandboxContainer(scope).catch(() => undefined);
        throw new ToolError("已停止执行，沙箱容器已销毁；下一次调用会挂回同一持久工作区", "execution_failed");
      }
      const err = normalizeSandboxError(e);
      // 404/410 = 会话没了；504 = 服务端硬超时后主动销毁了容器
      if (err.status === 404 || err.status === 410 || err.status === 504) markSandboxSessionMissing(scope);
      throw new ToolError(err.message, "execution_failed", [
        "容器已回收时系统会自动重试并挂回同一工作区；若仍失败，请检查沙箱服务是否可用",
      ]);
    }

    const stdout = clip(result.stdout, MAX_TOOL_STDOUT_CHARS);
    const stderr = clip(result.stderr, MAX_TOOL_STDERR_CHARS);
    const notes: string[] = [];
    if (stdout.truncated) notes.push(`stdout 超过 ${MAX_TOOL_STDOUT_CHARS} 字符，已截断；完整内容请让代码写入文件后发布`);
    if (stderr.truncated) notes.push(`stderr 超过 ${MAX_TOOL_STDERR_CHARS} 字符，已截断`);
    if (result.outputTruncated) notes.push("沙箱服务的终端输出超过保留上限，部分输出已丢弃");
    if (result.timedOut) notes.push("执行超时，进程已被终止；请缩小数据量或拆分步骤");

    return {
      status: result.exitCode === 0 ? "success" : "error",
      exitCode: result.exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      files: result.files.slice(0, 100),
      fileCount: result.files.length,
      notes,
      message:
        result.exitCode === 0
          ? "Python 执行完成。需要交付给用户下载的文件，请调用 sandbox_publish_artifact。"
          : "Python 执行失败，请根据 stderr 修改脚本后重试。",
    };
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
          "确认 path 是 sandbox_run_python 实际写出的文件（可以用 Python os.listdir 查看）",
        ]);
      }
      if (err.status === 413) {
        throw new ToolError(err.message, "invalid_input", ["产物超过大小上限；请聚合/压缩，或改用 export_data 导出 CSV"]);
      }
      throw new ToolError(`读取沙箱文件失败：${err.message}`, "execution_failed", [
        "确认 path 是 sandbox_run_python 实际写出的文件（可以用 Python os.listdir 查看）",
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
