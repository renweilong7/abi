/**
 * 任务运行：Agent + 折叠器 → 任务台事件流
 *
 * 这是任务台 UI 的唯一后端入口。职责：
 *   1. 调 `runAgent` 跑一轮（工具、权限、审计都在那层已就绪）
 *   2. 把细粒度事件喂给 `TaskFolder` 折叠成步骤 / 阶段
 *   3. 结束时把 Agent 的结构化答案与工具产物合成为 `TaskOutcome`
 *
 * 产物直接落 `turns` 表（见 `agent/turns.ts` 的 `finishTurn`），供会话回放使用。
 */
import { runAgent, type AgentEvent } from "./sdk";
import { runPiWorker, shouldUsePiWorker } from "./pi-worker";
import { parseFinalAnswer } from "@/lib/answer-text";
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
import { closeAskSession, getAskSession } from "./ask-user";
import { finishRunningTurn, registerRunningTurn, unregisterRunningTurn } from "./turn-registry";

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
  /**
   * 这一轮被重新打开继续跑（用户回答完 `ask_user` 之后）。
   *
   * 重连时任务已经在跑，前端**不该**再出现一个「新一轮」卡片：不重发 task_start，
   * 直接接着推后续步骤与最终 done。
   */
  resuming?: boolean;
  /** 跨进程恢复续跑时用来重建 session 的对话原文 */
  resumeMessages?: unknown[];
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
  /**
   * 折叠器与本轮的耗时共用同一个开始时刻。
   *
   * 不传的话折叠器会用「构造它的时刻」当零点，首条模型 span 的 startMs 就只剩
   * 注册 + 读历史那几十毫秒（时间轴上模型块贴在 0 处），前端「最近轨迹」还会先显示
   * 一条 0ms 的模型调用再被改掉。
   */
  const folder = new TaskFolder(params.emit, params.user.id, startedAt);
  /**
   * 登记「这一轮正在跑」+ 本轮的累积快照。
   *
   * 两个用途：用户刷新 / 切页回来后能接上还在等答案的那一轮；
   * 即便在等答案期间浏览器断连、任务跑完，也能把结果落库（否则那条 turn 会永远停在 running）。
   */
  const turnState = registerRunningTurn(params.conversationId ?? null, {
    turnId: params.taskId,
    input: params.input,
    user: params.user,
  });
  let finished = false;

  /**
   * 中止信号：**用登记表里的控制器，而不是 HTTP 请求的 `signal`**。
   *
   * 请求的 `signal` 在客户端断开时就会触发（刷新页面 / 切标签页 / 网络抖动），
   * 而那时这一轮应该继续跑 —— `turn-registry` 承诺「刷新回来能接上」。
   * 用户真正的「停止」通过 POST /api/conversations/turn/abort 触发同一个控制器。
   */
  const abortSignal = turnState.abort?.signal ?? params.signal;

  if (!params.resuming) {
    params.emit({
      type: "task_start",
      taskId: params.taskId,
      input: params.input,
      startedAt,
    });
  }

  try {
    const agentParams = {
      user: params.user,
      conversationId: params.conversationId ?? null,
      // 轮次 ID 一起下发：execute_sql 的台账据此按轮分组（资产面板）
      turnId: params.taskId,
      message: params.input.question,
      scope: params.input.scope ?? null,
      mode: params.input.mode ?? "ask",
      history: params.history,
      captureFullTrace: true,
      ...(params.resumeMessages ? { resumeMessages: params.resumeMessages } : {}),
      signal: abortSignal,
      onEvent: (e: AgentEvent) => void folder.push(e),
    };
    // 跨进程续跑仍走旧运行时：它有 agent_messages 恢复机制；Pi worker 的
    // 活跃轮次目前不跨 app 重启恢复（但 Pi session 文件本身在持久卷里）。
    const run =
      shouldUsePiWorker() && !params.resumeMessages
        ? await runPiWorker(agentParams)
        : await runAgent(agentParams);

    // 模型名在运行时才确定：回填到轨迹的模型 span（轨迹面板要显示是哪个模型在推）
    folder.setModelName(run.modelId);

    const status: TaskStatus = run.aborted ? "aborted" : "success";
    const outcome = buildOutcome(folder, run.text, run.toolDetail);
    /**
     * 「本轮实际用到了哪些库」以 **execute_sql 的入参**为准（`run.executedDatasources`），
     * 而不是 SQL 文本里认出来的表：后者只能推断「可能来自哪个库」，
     * 前者是执行层真实连过的库，会话里显示来源必须用这个。
     */
    const sources = mergeDatasources(outcome.evidence?.datasources, run.executedDatasources);
    if (outcome.evidence) outcome.evidence.datasources = sources;
    else outcome.evidence = { tables: [], metrics: [], unmatchedTokens: [], datasources: sources };

    // 收尾：仍处于 running 的步骤 / 轨迹项（如被中断的调用）标成 error，避免前端永远转圈
    folder.settle();
    folder.settleTrace();
    folder.finalize(outcome);
    /**
     * 耗时取「本轮总时长」而不是 `run.durationMs`（= runAgent 内部计时，从解析模型配置之后
     * 才起算）：后者只覆盖 Agent 主体，注册、读历史、取数据源都在外面。
     * 前端结束瞬间把秒表从本地时钟切成 durationMs，两者基准不一致会看到时间倒退。
     */
    const durationMs = Date.now() - startedAt;
    turnState.finish = {
      status,
      steps: folder.snapshot.steps,
      phases: folder.snapshot.phases,
      outcome,
      trace: folder.trace,
      durationMs,
    };
    finished = true;
    params.emit({ type: "done", status, taskId: params.taskId, durationMs });
    return { status, outcome, trace: folder.trace, durationMs };
  } catch (e) {
    const message = (e as Error)?.message ?? "任务执行失败";
    const durationMs = Date.now() - startedAt;
    params.emit({ type: "failed", taskId: params.taskId, message, durationMs });
    folder.settleTrace();
    turnState.finish = {
      status: "error",
      steps: folder.snapshot.steps,
      phases: folder.snapshot.phases,
      outcome: null,
      trace: folder.trace,
      error: message,
      durationMs,
    };
    finished = true;
    return {
      status: "error",
      error: message,
      durationMs,
      outcome: { summary: "", explanation: "", results: [], exports: [], artifacts: [], warnings: [] },
      trace: folder.trace,
    };
  } finally {
    /**
     * 本轮结束：还没被回答的问题就地失效。
     *
     * 正常路径下 `runAgent` 在 prompt 返回时就已经释放；这里兜住「runAgent 自己抛异常」
     * 的情况（模型未配置、构造会话失败）—— 那种时候不会有 prompt 返回可等。
     * 不释放的话，等待中的 `ask_user` 会永远挂着，下一次提问还会被它挡住。
     */
    if (params.conversationId) closeAskSession(getAskSession(params.conversationId));
    /**
     * 结果落库放在这里而不是交给 HTTP 层：SSE 连接可能早就断了（用户在等答案时刷新），
     * 那一轮跑完时已经没有「发起它的请求」可以负责写库 —— 不在这里兜住，
     * 这条 turn 会永远停在 running。
     *
     * 不 await：落库不该拖慢收尾（工作流引擎可能不允许 finally 里 await），
     * HTTP 层紧接着还会再调一次，`finishRunningTurn` 只让先到的那一方写。
     */
    if (finished) {
      void finishRunningTurn(params.conversationId ?? null, params.taskId).catch(() => undefined);
    } else {
      unregisterRunningTurn(params.conversationId ?? null, params.taskId);
    }
  }
}

/* ------------------------------------------------------------------ 成果合成 */

/**
 * 合成最终成果。
 *
 * 规则：
 *   - answer（Markdown 正文）来自 Agent 的最终回复；summary 只用于会话列表/历史摘要
 *   - dataset / query / evidence 来自**工具的真实产物**（不信任模型复述的数字）
 */
function buildOutcome(
  folder: TaskFolder,
  agentText: string,
  toolDetail: { tool: string; executedSql?: string; rows?: Record<string, unknown>[]; columns?: { name: string; type: string }[]; totalRows?: number; hasMore?: boolean; durationMs?: number } | undefined,
): TaskOutcome {
  const acc = folder.accumulated;
  const answer = parseFinalAnswer(agentText);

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

  const warnings = dedupe([...(acc.warnings ?? []), ...(acc.query?.warnings ?? [])]);

  return {
    summary: answer.summary || (acc.dataset ? `共 ${acc.dataset.totalRows} 行结果` : "任务已完成"),
    answer: answer.answer || undefined,
    // 新回答只存一份 Markdown（answer）；explanation 保留给旧数据 / 旧客户端读取
    explanation: "",
    dataset,
    /**
     * 本轮完整的结果集清单（每次成功 execute_sql 一份）。
     * 交付给前端后由用户自己选要看哪一张 —— 不再替用户猜「哪一个是主结果」。
     */
    results: acc.results ?? [],
    /**
     * 本轮通过 export_data 交付的文件。与 results 并列而不是嵌在 dataset 里：
     * 导出可能针对**任意一次**查询（甚至同一轮的第一次），不一定是主结果集。
     */
    exports: acc.exports ?? [],
    artifacts: acc.artifacts ?? [],
    query: acc.query ? { ...acc.query, sql: acc.query.executedSql } : undefined,
    evidence: acc.evidence,
    warnings,
  };
}

function dedupe(list: string[]): string[] {
  return [...new Set(list.filter(Boolean))];
}

/** 导出给测试：判定某个工具是否独立成行 */
export { isStandalone, summarizeToolResult };

/**
 * 合并两份「用到的数据源」：执行层的事实（id）优先，名字能补上就补上。
 *
 * 两边的来源不同 —— 一个是 `execute_sql` 的入参，一个是工具返回里的表所属库 ——
 * 但都描述同一件事，所以按 id 去重成一个列表，顺序以先出现者为准。
 */
function mergeDatasources(
  fromTables: { id: string; name?: string }[] | undefined,
  executed: { id: string }[],
): { id: string; name?: string }[] {
  const out: { id: string; name?: string }[] = [];
  const seen = new Set<string>();
  for (const d of [...(fromTables ?? []), ...executed]) {
    if (!d.id || d.id === "workspace" || seen.has(d.id)) continue;
    seen.add(d.id);
    const known = (fromTables ?? []).find((x) => x.id === d.id)?.name;
    out.push({ id: d.id, ...(known ? { name: known } : {}) });
  }
  return out;
}
