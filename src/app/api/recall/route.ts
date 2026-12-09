import { NextRequest } from "next/server";
import { requireUser, can } from "@/server/auth";
import { handle, ok, fail } from "@/server/http";
import { buildToolContext } from "@/server/tools/context-builder";
import { getToolDef, runTool } from "@/server/tools/registry";

/**
 * 检索召回调试：**直接调用 search_assets 工具本体**
 *
 * 为什么不是「用同一套词表再实现一遍」：
 *   调试页的全部价值在于「看到的就是问数时真实发生的事」。
 *   `search_assets` 除关键词匹配外还有 IDF、跨关键词最强证据聚合、域 / 数据源范围过滤、
 *   指标自有分数（不与表分混排）—— 任何一项自己重写，排序就会和真实问数不一致，调试结论也就不可信。
 *
 * 参数：`kw`（可重复，每个是一个完整关键词，对应工具的 `keywords[]`）、
 * `domains`（可重复，域 id 或 key）、`datasourceId`（单个数据源）。
 * 兼容期仍接受旧的 `q`：它会作为**一个**关键词传下去（不切词），与工具本体的旧参数语义一致。
 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "catalog:read") && !can(user, "ask:use")) return fail(403, "没有权限");

    const sp = new URL(req.url).searchParams;
    const kws = sp.getAll("kw").map((k) => k.trim()).filter(Boolean);
    const legacyQ = (sp.get("q") ?? "").trim();
    const keywords = kws.length ? kws : legacyQ ? [legacyQ] : [];
    if (keywords.length === 0) return fail(400, "缺少关键词：用 kw=... 传，可重复多次");

    const datasourceId = sp.get("datasourceId") ?? undefined;
    const domains = sp.getAll("domains").map((d) => d.trim()).filter(Boolean);

    const def = getToolDef("search_assets");
    if (!def) return fail(500, "search_assets 未注册");

    const ctx = await buildToolContext(user, { origin: "agent", enableAudit: false });
    const started = Date.now();
    const { result, durationMs } = await runTool(
      def,
      {
        keywords,
        ...(domains.length ? { domains } : {}),
        ...(datasourceId ? { datasourceIds: [datasourceId] } : {}),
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
      keywords,
      /** 工具真实执行耗时（不含网络） */
      durationMs,
      ...data,
      tableCount: tables.length,
      metricCount: metrics.length,
      /**
       * topK=50 已取满：命中上限说明还有更多候选没展示。
       * 不隐藏这个事实，否则调试者会误以为「就这些」。
       */
      possiblyTruncated: tables.length >= 50 || metrics.length >= 50 || data.truncated === true,
      totalMs: Date.now() - started,
    });
  });
}
