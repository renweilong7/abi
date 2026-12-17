/**
 * 建图模式的 Agent 工具。
 *
 * 只给内置 Agent 的 chart 模式注册，不进入 ALL_TOOLS（MCP 不暴露建图能力）。
 * 工具只做参数校验与错误翻译；真正的执行/校验/落库在 dashboard/service.ts。
 */
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@/server/db";
import { queryRuns, turns } from "@/server/db/schema";
import { ToolError } from "@/server/tools/context";
import type { ToolDef } from "@/server/tools/registry";
import { ChartError } from "@/server/dashboard/errors";
import { parseJson } from "@/lib/utils";
import {
  chartCreateToolInputSchema,
  chartUpdateToolInputSchema,
} from "@/server/dashboard/spec";
import {
  createChartForUser,
  getChartDetailForUser,
  listChartSummaries,
  updateChartForUser,
} from "@/server/dashboard/service";

function translateError(e: unknown): never {
  if (e instanceof ChartError) {
    const code =
      e.code === "not_found"
        ? "not_found"
        : e.code === "forbidden"
          ? "forbidden"
          : e.code === "execution_failed"
            ? "execution_failed"
            : "invalid_input";
    throw new ToolError(e.message, code, e.hints);
  }
  throw e;
}

function previewOf(result: Awaited<ReturnType<typeof createChartForUser>>["result"]) {
  return {
    rowCount: result.meta.rowCount,
    columns: result.columns,
    rows: result.rows.slice(0, 5),
    warnings: result.warnings.slice(0, 10),
  };
}

export const chartCreateInput = chartCreateToolInputSchema;
export const chartUpdateInput = chartUpdateToolInputSchema;

export const chartCreateTool: ToolDef<
  z.infer<typeof chartCreateToolInputSchema>,
  unknown
> = {
  name: "create_chart",
  description:
    "创建并保存一张个人看板图表。输入必须是完整的图表定义：带筛选占位 {{f:key}} 的 SQL 模板、filters、图表规格，以及实际依据的业务口径 id。工具会按默认筛选真实执行并校验，校验不通过不会保存。图表保存到「我的图表」，不会固定到总览（固定只能由用户手动操作）。",
  input: chartCreateToolInputSchema,
  mutates: true,
  handler: async (input, ctx) => {
    const { reason, ...definition } = input;
    try {
      const created = await createChartForUser({
        user: ctx.user,
        input: definition,
        actorType: "agent",
        source: "agent",
        prompt: ctx.question,
        conversationId: ctx.conversationId,
        reason,
      });
      return {
        ok: true,
        chartId: created.chartId,
        version: created.version,
        title: created.title,
        savedTo: "我的图表",
        pinned: false,
        preview: previewOf(created.result),
        hint: "已保存，但不会自动固定到总览；请让用户在界面上手动固定。",
      };
    } catch (e) {
      translateError(e);
    }
  },
};

export const chartUpdateTool: ToolDef<
  z.infer<typeof chartUpdateToolInputSchema>,
  unknown
> = {
  name: "update_chart",
  description:
    "整份替换一张已有图表的定义（SQL/筛选/图表/标题/口径引用）。必须先 get_chart 取得定义和当前版本，并带上 baseVersion；版本不一致会被拒绝，避免覆盖用户刚做的修改。校验与保存规则同 create_chart。",
  input: chartUpdateToolInputSchema,
  mutates: true,
  handler: async (input, ctx) => {
    const { reason, chartId, baseVersion, ...definition } = input;
    try {
      const updated = await updateChartForUser({
        user: ctx.user,
        chartId,
        baseVersion,
        input: definition,
        actorType: "agent",
        source: "agent",
        prompt: ctx.question,
        conversationId: ctx.conversationId,
        reason,
      });
      return {
        ok: true,
        chartId,
        version: updated.version,
        title: updated.title,
        savedTo: "我的图表",
        preview: previewOf(updated.result),
      };
    } catch (e) {
      translateError(e);
    }
  },
};

export const chartListTool: ToolDef<Record<string, never>, unknown> = {
  name: "list_charts",
  description: "列出当前用户的图表（id、标题、类型、版本、是否固定、更新时间）。修改已有图前先看这里。",
  input: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  handler: async (_input, ctx) => {
    const data = await listChartSummaries(ctx.user.id);
    return data.charts;
  },
};

export const chartGetTool: ToolDef<{ chartId: string }, unknown> = {
  name: "get_chart",
  description: "读取一张图表的完整定义与当前版本（修改前必须调用；update_chart 的 baseVersion 用它）。",
  input: z.object({ chartId: z.string().min(1).max(80) }).strict(),
  handler: async (input, ctx) => {
    try {
      return await getChartDetailForUser(ctx.user.id, input.chartId);
    } catch (e) {
      translateError(e);
    }
  },
};

/** 把一次问数结果作为上下文交给 chart 模式（只返回用户的原始 inputSql，不返回执行后 SQL） */
export const chartRunContextTool: ToolDef<{ runId: string }, unknown> = {
  name: "get_query_run",
  description:
    "读取一次问数执行的原始 inputSql、结果列、数据源与来源 runId（只限当前用户自己的成功执行）。" +
    "用于把问数结果重新提炼成图表定义：必须基于原始 inputSql，而不是执行后的 guardedSql；" +
    "若 sourceRunIds 非空或 datasourceId=workspace，说明原查询用了中间结果，需要改用物理表重新展开。",
  input: z.object({ runId: z.string().min(1).max(80).describe("问数结果 runId（会话资产面板里的 runId）") }).strict(),
  handler: async (input, ctx) => {
    const [row] = await db
      .select()
      .from(queryRuns)
      .where(and(eq(queryRuns.id, input.runId), eq(queryRuns.userId, ctx.user.id), eq(queryRuns.status, "success")))
      .limit(1);
    if (!row) throw new ToolError("查询结果不存在或不属于当前用户", "not_found");
    const [turn] = row.turnId
      ? await db.select({ question: turns.question }).from(turns).where(eq(turns.id, row.turnId)).limit(1)
      : [];
    return {
      runId: row.id,
      label: row.label,
      question: turn?.question ?? "",
      datasourceId: row.datasourceId ?? "",
      sourceRunIds: parseJson<string[]>(row.sourceRunIds, []),
      columns: parseJson<{ name: string; type: string }[]>(row.columnsJson, []),
      maskedColumns: parseJson<string[]>(row.maskedColumns, []),
      totalRows: row.rowCount,
      isComplete: row.isComplete === 1,
      inputSql: row.sqlText.slice(0, 8000),
      createdAt: new Date(row.createdAt * 1000).toISOString(),
    };
  },
};

export const CHART_TOOLS: ToolDef<any, any>[] = [
  chartListTool,
  chartGetTool,
  chartRunContextTool,
  chartCreateTool,
  chartUpdateTool,
];
