/**
 * 结果集导出（浏览器用）
 *
 *   GET /api/query-runs/<runId>/export
 *
 * 与翻页接口 `/api/query-runs/<runId>` 是**同一份归属校验**（`resolveRunMeta`），
 * 区别只在数据来源：
 *   - 翻页读 `run_cache`（前 1000 行，已在 PG 里）
 *   - 导出**回到源库流式重跑** `query_runs.export_sql`（全量，见 server/export/）
 *
 * ## 状态码约定
 *
 * | 情况 | 状态码 | 为什么 |
 * | --- | --- | --- |
 * | 不是你的 / 不存在 | 404 | 防枚举：两种情况不能有差别 |
 * | 已过期 | 410 | 与翻页一致，前端能引导「重跑恢复」 |
 * | 不可导出（缺快照 / 二次计算结果） | 422 | 有这条记录、但不是内容错误；前端显示原因 |
 * | 源库连不上 | 502 | 与其它接口的翻译一致 |
 * | 达到导出上限 | **200** | 文件里带 `__ABI_EXPORT_LIMIT_REACHED__` 标记；不给 413，用户拿 19 万行比拿错误有用 |
 *
 * ## 响应头
 *
 * - `X-Abi-Export-*`：行数（读到才知道，所以只有完成时才带）、是否达到上限、是否聚合口径、是否脱敏
 * - 这些头**不是给模型看的**，是给前端做「下载完成后提示」用的（下载无法在 JS 里等完成，
 *   所以前端先拿 `/api/query-runs/<runId>/export/preview` 的信息，再触发下载）。
 */
import { NextRequest } from "next/server";
import { requireUser, can, HttpError } from "@/server/auth";
import { fail } from "@/server/http";
import { logAudit } from "@/server/audit";
import { beginExport } from "@/server/export/run-export";

export const dynamic = "force-dynamic";
/** 导出可能跑几分钟：不能用默认的 15s 限制（Node.js runtime 下该值无效，这里写明意图） */
export const maxDuration = 600;

export async function GET(req: NextRequest, ctx: { params: Promise<{ runId: string }> }) {
  let user;
  try {
    user = await requireUser();
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.message);
    throw e;
  }
  if (!can(user, "ask:use") && !can(user, "data:export")) {
    return fail(403, "没有导出权限（需要「导出数据」或「使用智能问数」权限）");
  }

  const { runId } = await ctx.params;
  /**
   * 客户端断开 → 传进流式读取（源库连接池只有 4 条，挂着的查询会让别人连不上）。
   * Next 的 request.signal 在浏览器取消 fetch / 关闭下载时触发。
   */
  const prepared = await beginExport(runId, user.id).catch((e: Error) => {
    console.error("[export] 准备失败", runId, e.message);
    return null;
  });
  if (!prepared) return fail(500, "导出准备失败，请稍后重试");

  if (!prepared.ok) {
    if (prepared.reason === "not_found") return fail(404, prepared.message);
    if (prepared.reason === "expired") {
      return Response.json(
        {
          status: "expired",
          runId,
          datasourceId: prepared.run?.datasourceId ?? "",
          inputSql: prepared.run?.inputSql ?? "",
          message: prepared.message,
        },
        { status: 410 },
      );
    }
    if (prepared.reason === "not_exportable") return fail(422, prepared.message);
    return fail(400, prepared.message);
  }

  const { session } = prepared;
  const t = session.target;

  // 审计：导出是「数据离开平台」的动作，必须留痕（与翻页有本质区别）
  void logAudit({
    userId: user.id,
    actorName: user.name,
    action: "data_export",
    targetType: "query_run",
    targetId: runId,
    detail: JSON.stringify({
      datasourceId: t.datasourceId,
      filename: t.filename,
      aggregated: t.aggregated,
      isComplete: t.isComplete,
      maskedColumns: t.maskedColumns,
    }),
  }).catch(() => {});

  /**
   * 响应体 = 会话产出的那一段流（内部顺序：BOM + 表头 → 逐批数据 → 尾部标记）。
   *
   * 失败时不改状态码（响应头已经发出去了），文件里写 `# __ABI_EXPORT_INCOMPLETE__`；
   * 撞导出上限时写 `__ABI_EXPORT_LIMIT_REACHED__`。前台据这两个标记提示用户。
   */
  const body = session.stream(req.signal);

  const asciiName = t.filename.replace(/[^\x20-\x7e]/g, "_");
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(t.filename)}`,
      // 禁止中间层缓存 / 压缩（CSV 会炸到几百 MB，代理压缩是纯浪费 CPU）
      "Cache-Control": "no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
      "X-Abi-Export-Run": t.runId,
      "X-Abi-Export-Aggregated": t.aggregated ? "1" : "0",
      "X-Abi-Export-Complete": t.isComplete ? "1" : "0",
      "X-Abi-Export-Masked": t.maskedColumns.length > 0 ? "1" : "0",
    },
  });
}
