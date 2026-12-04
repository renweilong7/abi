/**
 * 导出预览（前端在下载**之前**展示提示用）
 *
 *   GET /api/query-runs/<runId>/export/preview
 *
 * 为什么需要它：浏览器下载无法在 JS 里等完成 —— 点「导出」后用户直接拿到文件，
 * 前端没有机会在文件里加提示。所以把「这条结果是不是聚合口径、是不是只存了前 1000 行、
 * 哪些列被脱敏」在**下载前**展示出来，用户点确认再下载。
 *
 * 不执行任何查询（只读台账 + 判 SQL 形态），所以可以频繁调用。
 */
import { NextRequest } from "next/server";
import { can, requirePermission } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { describeExport } from "@/server/export/run-export";
import { EXPORT_MAX_ROWS } from "@/server/export/sql";
import type { SessionUser } from "@/server/auth";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ runId: string }> }) {
  return handle(async () => {
    let user: SessionUser;
    try {
      user = await requirePermission("ask:use");
    } catch {
      user = await requirePermission("data:export");
    }
    if (!can(user, "ask:use") && !can(user, "data:export")) return fail(403, "没有导出权限");

    const { runId } = await ctx.params;
    const info = await describeExport(runId, user.id);
    if (!info.ok) {
      if (info.reason === "not_found") return fail(404, info.message);
      if (info.reason === "expired") return fail(410, info.message);
      return fail(422, info.message);
    }

    return Response.json({
      status: "ok",
      runId,
      label: info.run.label,
      columns: info.run.columns,
      /** 台账里的行数（被探针截断时是下限，真实行数只会在文件里写出） */
      knownRows: info.estimatedRows,
      /** 是否被 execute_sql 的探针截断过（true = 导出的行会比台账里多） */
      truncatedByProbe: !info.run.isComplete,
      /** 聚合口径：导出的是汇总而非逐行明细 */
      aggregated: info.aggregated,
      maskedColumns: info.run.maskedColumns,
      /** 单次导出上限；超过就在文件末尾写 __ABI_EXPORT_LIMIT_REACHED__ */
      maxRows: EXPORT_MAX_ROWS,
      warnings: info.warnings,
      downloadUrl: `/api/query-runs/${encodeURIComponent(runId)}/export`,
    });
  });
}
