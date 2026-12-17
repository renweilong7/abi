/**
 * 查询结果 → 沙箱文件
 *
 * 两种来源，共用同一份「权限已由既有链路处理过」的数据：
 *   - cache：读结果工作区里的 `run_cache`（execute_sql 落盘的前 ≤1000 行）
 *   - full ：复用导出编排，回到源库流式重跑 `query_runs.export_sql`（≤20 万行）
 *
 * 这条链路**不把数据库连接串/密码交给沙箱**：ABI 在服务端校验归属、套用行列权限后，
 * 只把 CSV 字节流送进沙箱。沙箱既连不到源库，也拿不到平台密钥。
 */
import { ToolError } from "@/server/tools/context";
import { resolveRunMeta } from "@/server/tools/result-runs";
import { readPage } from "@/server/workspace/store";
import type { ResultColumn } from "@/server/workspace/types";
import { beginExport } from "@/server/export/run-export";
import { sanitizeFilename } from "@/server/export/csv";
import { sandboxCsvChunk, sandboxCsvHeader } from "./csv";
import { runStream, type ExportTarget } from "@/server/export/session";
import { getSandboxConfig } from "./config";
import { requireSandboxSessionId, normalizeSandboxError, markSandboxSessionMissing } from "./session";
import { uploadSandboxFile, type UploadBody } from "./client";

export type SandboxDataSource = "cache" | "full";

export type LoadRunDataParams = {
  userId: string;
  conversationId?: string | null;
  turnId?: string | null;
  runId: string;
  mode: SandboxDataSource;
  /** 模型给的文件名（可选）；只允许文件名，不允许路径 */
  name?: string;
  signal?: AbortSignal;
};

export type LoadRunDataResult = {
  runId: string;
  mode: SandboxDataSource;
  /** 调用方（模型）后续在 Python 里用的工作区路径 */
  file: string;
  rows: number;
  columns: string[];
  label: string;
  /** 只包含缓存里前 N 行（源库还有更多） */
  partial: boolean;
  /** 撞到导出上限（20 万行），文件不完整 */
  truncated: boolean;
  warnings: string[];
};

function csvFileName(runId: string, label: string, name?: string): string {
  const provided = (name ?? "").trim();
  let base = provided ? sanitizeFilename(provided) : "";
  if (base.toLowerCase().endsWith(".csv")) base = base.slice(0, -4);
  base = sanitizeFilename(base || label || runId) || runId;
  // 带上 runId，减少同名覆盖（两个不同查询都叫「明细」时不会互相覆盖）
  const suffix = `-${runId}.csv`;
  const maxBase = Math.max(1, 160 - suffix.length);
  return `${base.slice(0, maxBase)}${suffix}`;
}

function cleanPath(name?: string): string | null {
  const raw = (name ?? "").trim();
  if (!raw) return null;
  if (/[\\/]/.test(raw) || raw === "." || raw === "..") return null;
  return raw;
}

/** 用 run_cache 里已落盘的行生成 CSV（不重跑源库） */
async function cacheCsv(userId: string, runId: string, columns: ResultColumn[], totalRows: number): Promise<{ bytes: Buffer; rows: number }> {
  const limit = Math.min(1000, Math.max(0, totalRows));
  const rows = limit > 0 ? await readPage(runId, columns, userId, 0, limit) : [];
  const cols = columns.length > 0 ? columns : [{ name: "result", dataType: "TEXT" }];
  const text = `${sandboxCsvHeader(cols)}${rows.length > 0 ? sandboxCsvChunk(cols, rows) : ""}`;
  return { bytes: Buffer.from(text, "utf8"), rows: rows.length };
}

/**
 * 全量导出 CSV 流（不复用 `ExportSession.stream` 的尾部标记）。
 *
 * 交付给用户的导出文件里，`__ABI_EXPORT_LIMIT_REACHED__` 是给人看的提示；
 * 但送进沙箱的是「数据文件」——pandas 会把它当成一行数据。所以这里直接复用
 * `runStream` 并只写表头 + 数据行，截断信息走工具返回值里的 warnings。
 */
export function fullCsvStream(
  target: ExportTarget,
  maxBytes: number,
  signal?: AbortSignal,
): {
  stream: ReadableStream<Uint8Array>;
  stats: { rows: number; truncated: boolean; failed: Error | null; bytes: number };
} {
  const stats = { rows: 0, truncated: false, failed: null as Error | null, bytes: 0 };
  const encoder = new TextEncoder();
  const abort = new AbortController();
  if (signal) {
    if (signal.aborted) abort.abort(signal.reason);
    else signal.addEventListener("abort", () => abort.abort(signal.reason), { once: true });
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const write = (text: string) => {
          const bytes = encoder.encode(text);
          stats.bytes += bytes.byteLength;
          if (stats.bytes > maxBytes) {
            const err = new Error(`送入沙箱的数据超过上限（${maxBytes} 字节）`);
            stats.failed = err;
            abort.abort(err);
            try {
              controller.error(err);
            } catch {
              /* 已关闭 */
            }
            return;
          }
          try {
            controller.enqueue(bytes);
          } catch {
            /* 接收端已取消 */
          }
        };
        try {
          write(sandboxCsvHeader(target.columns));
        } catch (e) {
          stats.failed = e as Error;
          try {
            controller.error(e);
          } catch {
            /* ignore */
          }
          return;
        }
        void runStream(
          target,
          async (rows) => {
            if (stats.failed) return;
            stats.rows += rows.length;
            write(sandboxCsvChunk(target.columns, rows));
          },
          abort.signal,
        )
          .then((result) => {
            stats.truncated = result.truncated;
            if (stats.failed) return;
            try {
              controller.close();
            } catch {
              /* 已关闭 */
            }
          })
          .catch((e: unknown) => {
            stats.failed = e as Error;
            try {
              controller.error(e);
            } catch {
              /* 已关闭 */
            }
          });
      },
      cancel() {
        abort.abort(new Error("上传已取消"));
      },
    },
    { highWaterMark: 4, size: () => 1 },
  );

  return { stream, stats };
}

/**
 * 把一条查询结果送进当前会话的沙箱。
 *
 * 调用方（工具层）已经检查了 `sandbox:use`；数据可见范围沿用 `resolveRunMeta`
 * 与既有 `ask:use` / 数据范围授权。
 */
export async function loadRunData(params: LoadRunDataParams): Promise<LoadRunDataResult> {
  const cfg = getSandboxConfig();
  if (!cfg) throw new ToolError("代码沙箱未配置", "forbidden");

  const rawId = params.runId.trim().replace(/^abi:\/\//i, "");
  if (!rawId) throw new ToolError("runId 不能为空", "invalid_input");

  const hit = await resolveRunMeta(rawId, params.userId);
  if (!hit.ok) {
    throw new ToolError(`找不到结果 ${rawId}（可能不存在、已过期或不属于当前用户）`, "not_found", [
      "runId 必须来自 execute_sql 的返回；用 list_query_runs 可以找回",
    ]);
  }
  const run = hit.run;
  if (hit.expired) {
    throw new ToolError(`结果 ${rawId} 已过期被清理，无法送入沙箱`, "not_found", [
      run.inputSql ? `先用同样的 SQL 重新执行一次再加载：${run.inputSql.slice(0, 300)}` : "先重新执行一次查询",
    ]);
  }

  const name = cleanPath(params.name);
  if (params.name && !name) throw new ToolError("name 只能是文件名，不能包含路径分隔符", "invalid_input");
  const filename = csvFileName(rawId, run.label ?? "", name ?? undefined);
  const file = `data/${filename}`;
  const columns = run.columns.map((c) => c.name);
  const warnings: string[] = [];
  if (run.maskedColumns.length > 0) warnings.push(`列 ${run.maskedColumns.join("、")} 已按数据范围脱敏，沙箱里也是 ******`);

  let sessionId: string;
  try {
    sessionId = await requireSandboxSessionId(
      { userId: params.userId, conversationId: params.conversationId, turnId: params.turnId },
      params.signal,
    );
  } catch (e) {
    const err = normalizeSandboxError(e);
    throw new ToolError(err.message, "execution_failed");
  }

  let rows = 0;
  let partial = false;
  let truncated = false;

  try {
    if (params.mode === "cache") {
      if (run.isComplete === false) {
        partial = true;
        warnings.push(
          `这条结果在缓存里只保留了前 ${run.totalRows} 行（原查询被 maxRows 截断）；要做完整分析请用 mode='full'。`,
        );
      }
      const csv = await cacheCsv(params.userId, rawId, run.columns, run.totalRows);
      if (csv.bytes.byteLength > cfg.maxInputBytes) {
        throw new ToolError(`缓存结果 ${csv.bytes.byteLength} 字节，超过沙箱上限 ${cfg.maxInputBytes}`, "invalid_input", [
          "改用 mode='full' 或在 SQL 里聚合后再加载",
        ]);
      }
      await uploadSandboxFile(cfg, sessionId, file, csv.bytes, {
        signal: params.signal,
        timeoutMs: 120_000,
      });
      rows = csv.rows;
    } else {
      const prepared = await beginExport(rawId, params.userId);
      if (!prepared.ok) {
        const reason = prepared.reason;
        if (reason === "not_found") {
          throw new ToolError(prepared.message, "not_found");
        }
        if (reason === "expired") {
          throw new ToolError(prepared.message, "not_found", [
            "先用同样的 SQL 重新执行一次，再用新的 runId 加载",
          ]);
        }
        if (reason === "not_exportable") {
          throw new ToolError(prepared.message, "invalid_input", [
            "这条结果来自对中间结果的二次计算（或缺少导出快照）；请回原物理数据源重新执行一次 execute_sql",
            "如果只需要缓存里的前 1000 行，可改用 mode='cache'",
          ]);
        }
        throw new ToolError(prepared.message, "execution_failed");
      }

      const target = prepared.session.target;
      if (target.aggregated) warnings.push("这条 SQL 是聚合口径；全量导出拿到的仍是汇总结论，不是逐行明细");
      const { stream, stats } = fullCsvStream(target, cfg.maxInputBytes, params.signal);
      try {
        await uploadSandboxFile(cfg, sessionId, file, stream as UploadBody, {
          signal: params.signal,
          timeoutMs: 300_000,
        });
      } catch (e) {
        if (stats.failed) throw stats.failed;
        throw e;
      }
      rows = stats.rows;
      truncated = stats.truncated;
      if (truncated) {
        warnings.push("达到单次导出上限 20 万行，沙箱里的 CSV 不完整；请缩小时间范围或先聚合再分析。");
      }
      if (stats.failed) throw stats.failed;
    }
  } catch (e) {
    if (e instanceof ToolError) throw e;
    const err = normalizeSandboxError(e);
    if (err.status === 404 || err.status === 410) {
      markSandboxSessionMissing({ userId: params.userId, conversationId: params.conversationId, turnId: params.turnId });
    }
    throw new ToolError(`把结果送入沙箱失败：${err.message}`, "execution_failed", [
      "确认沙箱服务可用（ABI_SANDBOX_URL / ABI_SANDBOX_TOKEN）后再试",
    ]);
  }

  return {
    runId: rawId,
    mode: params.mode,
    file,
    rows,
    columns,
    label: run.label || rawId,
    partial,
    truncated,
    warnings,
  };
}
