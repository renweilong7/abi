/**
 * 任务运行：Agent + 折叠器 → 任务台事件流
 *
 * 这是任务台 UI 的唯一后端入口。职责：
 *   1. 调 `runAgent` 跑一轮（工具、权限、审计都在那层已就绪）
 *   2. 把细粒度事件喂给 `TaskFolder` 折叠成步骤 / 阶段
 *   3. 结束时把 Agent 的结构化答案与工具产物合成为 `TaskOutcome`
 *
 * 产物直接落 `tasks` 表（`agent/tasks.ts`），供任务队列与回放使用；
 * 不涉及旧的 `messages` / `AskResult` 契约（那套随旧 UI 一起下线）。
 */
import { runAgent } from "./sdk";
import {
  TaskFolder,
  isStandalone,
  summarizeToolResult,
  type TaskInput,
  type TaskOutcome,
  type TaskStatus,
  type TaskStreamEvent,
  type TraceItem,
} from "./run-stream";
import type { SessionUser } from "@/server/auth";

export type RunTaskParams = {
  taskId: string;
  /**
   * 所属会话。**必须透传到工具上下文**：
   * `execute_sql` 会把每次结果登记进 query_runs，而资产清单按会话查台账 ——
   * 这里断了，所有台账的 conversation_id 都会是 null，前端就永远只有一个资产。
   * 与 taskId（= turn.id）是两个不同的东西，不要混用。
   */
  conversationId?: string | null;
  user: SessionUser;
  input: TaskInput;
  history?: { question: string; answer: string; sql?: string; tables?: string[] }[];
  /** 模型名（写进轨迹的模型 span） */
  modelName?: string;
  signal?: AbortSignal;
  /** 事件出口（HTTP 层写 SSE，测试里收集数组） */
  emit: (event: TaskStreamEvent) => void;
};

export type RunTaskResult = {
  status: TaskStatus;
  outcome: TaskOutcome;
  /** 模型与工具调用的完整轨迹（落库后可回放） */
  trace: TraceItem[];
  error?: string;
  durationMs: number;
};

/**
 * 跑一个任务，边跑边 emit。
 *
 * 任何一层抛错都要收敛成 `failed` 事件 + status=error，绝不让 SSE 流在语义上「悬空」：
 * 前端的上一个状态可能是「正在执行查询」，没有终态事件它会永远转圈。
 */
export async function runTask(params: RunTaskParams): Promise<RunTaskResult> {
  const startedAt = Date.now();
  const folder = new TaskFolder(params.emit, params.user.id);

  params.emit({
    type: "task_start",
    taskId: params.taskId,
    input: params.input,
    startedAt,
  });

  try {
    const run = await runAgent({
      user: params.user,
      conversationId: params.conversationId ?? null,
      // 轮次 ID 一起下发：execute_sql 的台账据此按轮分组（资产面板）
      turnId: params.taskId,
      message: params.input.question,
      datasourceId: params.input.datasourceId,
      datasourceName: params.input.datasourceName,
      history: params.history,
      structuredOutput: true,
      captureFullTrace: true,
      signal: params.signal,
      onEvent: (e) => void folder.push(e),
    });

    // 模型名在运行时才确定：回填到轨迹的模型 span（轨迹面板要显示是哪个模型在推）
    folder.setModelName(run.modelId);

    const status: TaskStatus = run.aborted ? "aborted" : "success";
    const outcome = buildOutcome(folder, run.text, run.toolDetail);

    // 收尾：仍处于 running 的步骤 / 轨迹项（如被中断的调用）标成 error，避免前端永远转圈
    folder.settle();
    folder.settleTrace();
    folder.finalize(outcome);
    params.emit({ type: "done", status, taskId: params.taskId, durationMs: run.durationMs });
    return { status, outcome, trace: folder.trace, durationMs: run.durationMs };
  } catch (e) {
    const message = (e as Error)?.message ?? "任务执行失败";
    const durationMs = Date.now() - startedAt;
    params.emit({ type: "failed", taskId: params.taskId, message, durationMs });
    folder.settleTrace();
    return {
      status: "error",
      error: message,
      durationMs,
      outcome: { summary: "", explanation: "", chart: { type: "table" }, results: [], warnings: [] },
      trace: folder.trace,
    };
  }
}

/* ------------------------------------------------------------------ 成果合成 */

/**
 * 合成最终成果。
 *
 * 规则：
 *   - summary / explanation 来自 Agent 的结构化答案（它知道自己查了什么）
 *   - dataset / query / evidence 来自**工具的真实产物**（不信任模型复述的数字）
 *   - chart 由模型建议 + 真实列名校验后决定（模型给的列名可能不存在）
 */
function buildOutcome(
  folder: TaskFolder,
  agentText: string,
  toolDetail: { tool: string; executedSql?: string; rows?: Record<string, unknown>[]; columns?: { name: string; type: string }[]; totalRows?: number; hasMore?: boolean; durationMs?: number } | undefined,
): TaskOutcome {
  const acc = folder.accumulated;
  const answer = parseAnswer(agentText);

  /**
   * 结果集以**工具产物**为准。`toolDetail` 是 runAgent 记住的「最近一次 execute_sql」，
   * 在 absorb 没拿到（例如结果被截断成 preview）时用它兜底，避免有数据却显示空表。
   */
  const dataset =
    acc.dataset ??
    (toolDetail?.rows
      ? {
          columns: toolDetail.columns ?? [],
          rows: toolDetail.rows,
          totalRows: toolDetail.totalRows ?? toolDetail.rows.length,
          hasMore: toolDetail.hasMore === true,
          durationMs: toolDetail.durationMs,
        }
      : undefined);

  const warnings = dedupe([...(acc.query?.warnings ?? []), ...(answer.warnings ?? [])]);

  return {
    summary: answer.summary || (acc.dataset ? `共 ${acc.dataset.totalRows} 行结果` : "任务已完成"),
    explanation: answer.explanation ?? "",
    chart: pickChart(answer.chart, dataset?.rows ?? [], acc.query?.executedSql),
    dataset,
    /**
     * 本轮完整的结果集清单（每次成功 execute_sql 一份）。
     * 交付给前端后由用户自己选要看哪一张 —— 不再替用户猜「哪一个是主结果」。
     */
    results: acc.results ?? [],
    query: acc.query
      ? {
          ...acc.query,
          // Agent 给的 sql 是「它想跑的」，executedSql 是「实际跑的（含权限改写）」
          sql: answer.sql || acc.query.executedSql,
        }
      : undefined,
    evidence: acc.evidence,
    warnings,
  };
}

/** 解析 Agent 的结构化答案（system prompt 约定的 JSON；解析失败时退化成纯文本结论） */
export function parseAnswer(text: string): {
  summary?: string;
  explanation?: string;
  sql?: string;
  chart?: { type?: string; xField?: string; yFields?: string[] } | string;
  warnings?: string[];
} {
  const raw = (text ?? "").trim();
  if (!raw) return {};
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1] : raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        return {
          summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
          explanation: typeof parsed.explanation === "string" ? parsed.explanation : undefined,
          sql: typeof parsed.sql === "string" ? parsed.sql : undefined,
          chart: (parsed.chart as { type?: string; xField?: string; yFields?: string[] } | string | undefined) ?? undefined,
          warnings: Array.isArray(parsed.warnings) ? (parsed.warnings as string[]) : undefined,
        };
      }
    } catch {
      /* 落到纯文本 */
    }
  }
  // 纯文本：整段当结论
  return { summary: raw.slice(0, 300), explanation: raw.length > 300 ? raw.slice(300) : undefined };
}

const CHART_TYPES = new Set(["line", "bar", "pie", "table", "kpi"]);

/** 图表决定：模型的建议要经过真实列名校验，推不出来就用表格 */
export function pickChart(
  chart: { type?: string; xField?: string; yFields?: string[] } | string | undefined,
  rows: Record<string, unknown>[],
  executedSql?: string,
): TaskOutcome["chart"] {
  const obj = typeof chart === "string" ? { type: chart } : (chart ?? {});
  const type = CHART_TYPES.has(String(obj.type)) ? (obj.type as TaskOutcome["chart"]["type"]) : "table";
  const keys = Object.keys(rows[0] ?? {});
  if (type === "table" || keys.length === 0) return { type: "table" };

  const isNumeric = (k: string) =>
    rows.some((r) => {
      const v = r[k];
      if (typeof v === "number") return true;
      return typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim());
    });
  const numeric = keys.filter(isNumeric);
  const nonNumeric = keys.filter((k) => !numeric.includes(k));

  /**
   * KPI 是单值展示，没有分类轴：只挑一个度量列。
   * 给它配 xField 会让前端渲染出「维度 + 度量」的错觉（实测模型会给出
   * `{type:"kpi", xField:"min_date", yFields:["date_cnt"]}`，那个 min_date 完全没用）。
   */
  if (type === "kpi") {
    const y = (obj.yFields ?? []).find((k) => keys.includes(k));
    const fallbackY = numeric[0];
    const finalY = y ?? fallbackY;
    return finalY ? { type, yFields: [finalY] } : { type: "table" };
  }

  const x = (obj.xField && keys.includes(obj.xField) ? obj.xField : undefined) ?? nonNumeric[0] ?? keys[0];
  const ys = (obj.yFields ?? []).filter((k) => keys.includes(k) && k !== x);
  const finalYs = ys.length > 0 ? ys : numeric.filter((k) => k !== x).slice(0, 2);
  if (!x || finalYs.length === 0) return { type: "table" };
  void executedSql;
  return { type, xField: x, yFields: finalYs };
}

function dedupe(list: string[]): string[] {
  return [...new Set(list.filter(Boolean))];
}

/** 导出给测试：判定某个工具是否独立成行 */
export { isStandalone, summarizeToolResult };
