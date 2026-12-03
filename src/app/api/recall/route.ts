import { NextRequest } from "next/server";
import { requireUser, can } from "@/server/auth";
import { handle, ok, fail } from "@/server/http";
import { buildToolContext } from "@/server/tools/context-builder";
import { getToolDef, runTool } from "@/server/tools/registry";
import { splitQuestion, significantTokens } from "@/server/search/lexicon";

/**
 * 检索召回调试：**直接调用 search_assets 工具本体**
 *
 * 为什么不是「用同一套词表再实现一遍」：
 *   调试页的全部价值在于「看到的就是问数时真实发生的事」。
 *   `search_assets` 除词表匹配外还有表级聚合（只取 Top-4 字段）、样例值加分、
 *   标签封顶、业务域加分、认证表加分、指标（派生字段）召回 —— 任何一项自己重写，
 *   排序就会和真实问数不一致，调试结论也就不可信。
 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");

    const sp = new URL(req.url).searchParams;
    const query = (sp.get("q") ?? "").trim();
    const datasourceId = sp.get("datasourceId") ?? undefined;
    if (!query) return fail(400, "缺少查询词 q");

    const def = getToolDef("search_assets");
    if (!def) return fail(500, "search_assets 未注册");

    const ctx = await buildToolContext(user, { origin: "agent", enableAudit: false });
    const started = Date.now();
    const { result, durationMs } = await runTool(
      def,
      {
        query,
        ...(datasourceId ? { datasourceId } : {}),
        // search_assets 的 topK 上限是 50；调试时取满，并在响应里如实告知是否可能被截断
        topK: 50,
      },
      ctx,
    );

    if (!result.ok) {
      return fail(400, `${result.error.code}：${result.error.message}`);
    }

    const data = result.data as Record<string, unknown>;
    const tables = (data.tables as unknown[] | undefined) ?? [];
    const metrics = (data.metrics as unknown[] | undefined) ?? [];

    return ok({
      query,
      /** 工具真实执行耗时（不含网络） */
      durationMs,
      /** 分词结果，便于对照「为什么某些词没被匹配」 */
      tokens: significantTokens(splitQuestion(query)),
      ...data,
      tableCount: tables.length,
      metricCount: metrics.length,
      /**
       * topK=50 已取满：命中上限说明还有更多候选没展示。
       * 不隐藏这个事实，否则调试者会误以为「就这些」。
       */
      possiblyTruncated: tables.length >= 50 || metrics.length >= 50,
      totalMs: Date.now() - started,
    });
  });
}
