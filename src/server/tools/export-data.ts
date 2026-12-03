/**
 * `export_data` · 把一条已执行的结果导出成文件
 *
 * ## 为什么是独立工具，而不是 execute_sql 的一个参数
 *
 * 导出**不取数**：它不返回任何行，只把「之前那条查询」登记成一个可下载的文件。
 * 把文件塞进工具返回值只会让模型上下文被几十万行撑爆 —— 所以工具只返回**引用**：
 *
 *   { downloadUrl, knownRows, aggregated, warnings }
 *
 * 模型拿到的是一句话能说清的东西（「导出文件已就绪，{} 行」），
 * 真正的数据在浏览器下载里。这与 agent 平台的通用形态一致：工具交付资源，不交付内容。
 *
 * ## 它解决的是哪个问题
 *
 * 第 3 轮那个会话里，模型看到 execute_sql 的 1000 行上限，主动把「全区间明细」拆成
 * 「单日 96 行 + 96 时点汇总」—— 因为它没有「导出」这个念头。
 * `export_data` 的存在本身就在提示词与工具列表里告诉模型：**全量数据有地方去**。
 *
 * ## 不做什么
 *
 * - **不支持传 SQL**：能导出的只有 `execute_sql` 已经校验并记录过的那一版（`export_sql`）。
 *   允许传 SQL 等于开第二条执行链，权限 / 脱敏 / 默认筛选全部要重写一遍。
 * - **不返回数据**：只返回下载地址与元信息。
 * - 用户要的是某个**没查过**的条件时，正确做法是让模型先执行一次
 *   `execute_sql(purpose="export")`，再调本工具。
 */
import { z } from "zod";
import { can } from "@/server/auth";
import { describeExport } from "@/server/export/run-export";
import { EXPORT_MAX_ROWS } from "@/server/export/sql";
import { ToolError, type ToolContext } from "./context";

export const exportDataInput = z
  .object({
    runId: z
      .string()
      .min(1)
      .describe(
        "要导出的 runId：来自 execute_sql 的返回（或 list_query_runs）。" +
          "导出的是**那一次查询**的全量，不受 execute_sql 的 1000 行限制。",
      ),
    label: z.string().max(128).optional().describe("可选：给这次导出起个名字（会写进审计），不影响内容"),
  })
  .strict();

export type ExportDataInput = z.infer<typeof exportDataInput>;

export type ExportDataOutput = {
  status: "success";
  runId: string;
  /**
   * 下载地址（相对路径，前端据此生成 <a download>）。
   * 需要登录会话的，外部 MCP 客户端拿不到浏览器 Cookie 时，应引导用户到平台页面下载。
   */
  downloadUrl: string;
  format: "csv";
  filename: string;
  /**
   * 已知行数。**是下限**：execute_sql 只存了前 1000 行，源库更多的部分只有导出时才读出来。
   * 所以不要在回答里把 knownRows 说成"共 N 行"——除非 truncatedByProbe=false。
   */
  knownRows: number;
  /** true = 台账里只有探针那 1000 行，真实行数更多（导出后会全量） */
  truncatedByProbe: boolean;
  /** true = 这条 SQL 是聚合口径，导出的是汇总结论而不是逐行明细 */
  aggregated: boolean;
  /** 单次导出上限（超过时文件末尾带 __ABI_EXPORT_LIMIT_REACHED__） */
  maxRows: number;
  maskedColumns: string[];
  /** 必须转述给用户的注意事项 */
  warnings: string[];
  /** 一句话引导（模型可直接用） */
  message: string;
};

export async function exportData(input: ExportDataInput, ctx: ToolContext): Promise<ExportDataOutput> {
  /**
   * 权限：导出是「数据离开平台」的动作，与看数（ask:use）分开。
   * 老账号没有 data:export 权限时不能无故被挡，所以两个权限任一即可 ——
   * 但**管理员之外的用户**如果没有 ask:use，连这条 runId 都不该有，前面的归属校验会兜住。
   */
  if (!can(ctx.user, "ask:use") && !can(ctx.user, "data:export")) {
    throw new ToolError("没有导出权限（需要「导出数据」或「使用智能问数」权限）", "forbidden", [
      "请联系管理员为你的角色勾选「导出数据」权限",
    ]);
  }

  const runId = input.runId.trim();

  /**
   * 先区分「不存在」与「格式不对」：`abi://run_x` 这种写法很常见，
   * 直接报「找不到」会让模型去 list_query_runs 白找一轮。
   */
  if (/^abi:\/\//i.test(runId)) {
    throw new ToolError(`runId 不要带 abi:// 前缀：直接传 ${runId.replace(/^abi:\/\//i, "")}`, "invalid_input", [
      "abi:// 只用于 SQL 里引用中间结果；导出工具要的是裸 runId",
    ]);
  }

  const info = await describeExport(runId, ctx.user.id);
  if (!info.ok) {
    if (info.reason === "not_found") {
      throw new ToolError(`找不到结果 ${runId}（可能已过期或不属于当前用户）`, "not_found", [
        "runId 必须来自 execute_sql 的返回；用 list_query_runs 可以找回",
      ]);
    }
    if (info.reason === "expired") {
      const expired = info.run;
      throw new ToolError(`结果 ${runId} 已过期被清理，无法导出`, "not_found", [
        expired?.inputSql
          ? `先用同样的 SQL 重新执行一次（purpose="export"），再用新的 runId 导出：${expired.inputSql.slice(0, 500)}`
          : "先重新执行一次同样的查询（purpose=\"export\"），再用新的 runId 导出",
      ]);
    }
    throw new ToolError(info.message, "invalid_input", [
      "这条结果来自对中间结果的二次计算，或缺少导出快照",
      "回原物理数据源用一条 SQL 查一次（purpose=\"export\")，再对新的 runId 导出",
    ]);
  }

  const run = info.run;
  const warnings = [...info.warnings];
  if (!run.exportReady && !info.aggregated) {
    // 明细但当初没标 purpose=export：多半是模型在「探查」时顺手起的查询，导出仍然可以，只是提醒一句
    warnings.push("这条结果当初不是按导出目的执行的（purpose=preview）；如果你改了过滤条件，导出的是当前这条 SQL 的结果");
  }
  if (info.aggregated) {
    warnings.push("如果用户要的是逐行明细：去掉 GROUP BY 后用 purpose=\"export\" 重跑一次，再导出新的 runId");
  }
  warnings.push(
    `单次导出上限 ${EXPORT_MAX_ROWS.toLocaleString("zh-CN")} 行；超过时文件末尾会有一行 ${"__ABI_EXPORT_LIMIT_REACHED__"}，需要缩小时间范围或分批导出`,
  );

  const message = info.aggregated
    ? `导出文件已就绪（CSV，当前是聚合/汇总口径）。用户要逐行明细的话，告诉我时间范围和字段，我用明细口径重新查一次再导出。`
    : `导出文件已就绪（CSV）。台账里已知 ${run.totalRows} 行${run.isComplete ? "" : "（源库还有更多，导出会取全量）"}，下载地址见 downloadUrl。`;

  return {
    status: "success",
    runId: run.runId,
    downloadUrl: `/api/query-runs/${encodeURIComponent(run.runId)}/export`,
    format: "csv",
    filename: `${run.label || run.runId}.csv`,
    knownRows: run.totalRows,
    truncatedByProbe: !run.isComplete,
    aggregated: info.aggregated,
    maxRows: EXPORT_MAX_ROWS,
    maskedColumns: run.maskedColumns,
    warnings,
    message,
  };
}

export const exportDataTool = {
  name: "export_data",
  description:
    "把**已经执行过的一条结果**导出成 CSV 文件交给用户（不受 execute_sql 的 1000 行限制，全量流式写出）。" +
    "本工具不返回数据，只返回 downloadUrl / 已知行数 / 注意事项，数据在浏览器下载里，不占上下文。" +
    "使用时机：用户说「导出 / 下载 / 要全部明细 / 完整数据 / 导成 Excel」时。" +
    "**不要自己分批拉取、不要把结果缩成单日或抽样示例** —— 那正是本工具要取代的做法。" +
    "前置：要导出的那条 SQL 必须先用 execute_sql 执行过（推荐 purpose='export' 且不要 GROUP BY，" +
    "时间范围按用户说的写全）。已经执行过就直接调本工具，不必重跑。\n" +
    "已知行数 knownRows 是**下限**：execute_sql 只存了前 1000 行，真实行数导出时才读出来，" +
    "回答用户时不要把它说成「共 N 行」。aggregated=true 表示这条结果是汇总结论而非逐行明细，必须向用户说明。",
  input: exportDataInput,
  mutates: false,
  handler: exportData,
};
