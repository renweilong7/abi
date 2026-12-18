/**
 * 从问数结果交接给建图工作区。
 *
 * 聊天页把「哪一次查询」写进 sessionStorage，跳到总览后由 DashboardClient 读取并打开
 * chart 模式的建图抽屉。SQL/结果列不放进 URL，也不直接塞进消息里；chart 模式通过
 * get_query_run 工具读取原始 inputSql（而不是执行后的 guardedSql）和结果列。
 */
export type ChartBuildSeed = {
  runId: string;
  question: string;
  datasourceId: string;
  label?: string;
  columns?: { name: string; type: string }[];
  isPrimary?: boolean;
};

const KEY = "abi:chart-build-seed";

export function stashChartBuildSeed(seed: ChartBuildSeed): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(seed));
  } catch {
    /* sessionStorage 不可用（隐私模式等）：仍可由用户手动新建图表 */
  }
}

export function takeChartBuildSeed(): ChartBuildSeed | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    sessionStorage.removeItem(KEY);
    return JSON.parse(raw) as ChartBuildSeed;
  } catch {
    return null;
  }
}

/** 生成建图工作区的首条消息（控制在接口 2000 字限制内） */
export function chartBuildPromptFromSeed(seed: ChartBuildSeed): string {
  const question = (seed.question || "").trim().slice(0, 600);
  const columns = (seed.columns ?? []).slice(0, 8).map((c) => c.name.slice(0, 40));
  const columnText = columns.length
    ? `${columns.join("、")}${(seed.columns?.length ?? 0) > columns.length ? ` 等 ${seed.columns?.length} 列` : ""}`
    : "（见 get_query_run 返回）";
  const label = (seed.label || "").trim().slice(0, 80);
  return [
    "请把下面这次问数的结果做成一张个人看板图表。",
    "",
    `问数结果 runId：${seed.runId}`,
    `原问题：${question || "（未记录）"}`,
    `数据源：${seed.datasourceId || "（未记录，请重新确认物理数据源）"}`,
    `结果列：${columnText}`,
    ...(label ? [`查询备注：${label}`] : []),
    "",
    "请先调用 get_query_run 读取这次查询的原始 inputSql 与完整结果列，再按 chart 模式重新提炼带日期/条件筛选占位的图表定义：",
    "- 不要直接照搬原 SQL 里写死的日期或权限条件；",
    "- 如果原查询引用了 workspace / 中间结果，必须改用物理表重新展开，或先向用户确认；",
    "- 保存到「我的图表」，不要自动固定；保存前真实执行校验。",
  ].join("\n");
}
