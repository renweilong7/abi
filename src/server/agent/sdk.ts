/**
 * 通用 Agent SDK（Pi SDK 接入层）
 *
 * 设计文档 §5.3：ABI 自己的 `/ask` 不再调旧管线，而是走「通用 chat-with-tools 循环 + 同一套工具」。
 * Agent 层可替换：这里把 Pi SDK 的差异全部收敛在本文件，上层只看到 `runAgent()`。
 *
 * 职责边界：
 *   - Pi SDK 负责：消息循环、tool_calls 解析分发、历史管理、自动重试
 *   - ABI 负责：工具（server/tools）、模型（现有 model_configs）、system prompt、审计
 */
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { resolveLlm, type LlmConfig } from "@/server/llm/client";
import { buildToolContext } from "@/server/tools/context-builder";
import { can, type SessionUser } from "@/server/auth";
import { abiToolsExtension, PI_EXCLUDED_TOOLS } from "./pi-tools";
import { closeProposalSession, registerProposalSession, type ProposalSession } from "@/server/govern/proposal-broker";
import { isSandboxConfigured } from "@/server/sandbox/config";
import type { ConversationMode } from "./turns";
import { closeAskSession, getPendingQuestion, askUser, registerAskSession, type AskUserSession } from "./ask-user";
import { buildAgentSystemPrompt } from "./system-prompt";
import { getSettings } from "@/server/settings";
import type { TaskScope } from "./run-stream";
import { registerLiveSession, releaseLiveSession, touchLiveSession } from "./turn-session";
import { buildSessionManagerFromMessages, saveTurnMessages, type PersistedMessage } from "./turn-session-store";

/**
 * 一次 Agent 运行的事件。
 *
 * 两类消费者：
 *   1. 执行过程（任务台的步骤时间线）—— 关心「现在到哪一步了」
 *   2. 轨迹面板（DSH 风格的调用详情）—— 关心「模型说了什么、工具收到什么、返回什么」
 * 后者要求比前者细：模型调用的起止、每次助手消息的完整内容、工具入参与返回原文。
 */
export type AgentEvent =
  /** 模型流式增量（用于实时正文） */
  | { type: "text"; text: string }
  /**
   * 一次模型调用开始。
   *
   * Pi 在 `agent_start` / `turn_start` 时不暴露「请求已发出」的精确时刻，
   * 但一条助手消息的开始（`message_start` 且 role=assistant）就等于一次模型调用开始 ——
   * 有了它，轨迹上才能画出「模型」泳道并给出真实耗时。
   */
  | { type: "llm_start"; index: number }
  /** 一次模型调用结束（拿到完整回复） */
  | {
      type: "llm_end";
      index: number;
      durationMs: number;
      /** 这次回复的完整文本（工具调用轮次里通常是空或一句话） */
      text: string;
      /** 该次回复发起的工具调用名列表 */
      toolCalls: string[];
      /** token 用量（Pi 在消息里带 usage 时才有） */
      usage?: { input?: number; output?: number };
    }
  /** 一条完整的助手消息（轨迹的行内容与时间线都靠它） */
  | { type: "assistant_message"; text: string; toolCalls: string[] }
  | { type: "tool_start"; tool: string; args: unknown; toolCallId?: string }
  | {
      type: "tool_end";
      tool: string;
      ok: boolean;
      durationMs?: number;
      preview?: string;
      /**
       * 工具返回的**完整** JSON 文本。
       *
       * 只给 preview 不够用：preview 截断在 500 字，工具结果里的 rows / columns
       * 往往在后面，任务台要它来渲染数据表与图表。由服务端内部消费，不进前端事件。
       */
      resultText?: string;
      /** 工具入参原文（轨迹详情需要与返回配对展示） */
      args?: unknown;
      toolCallId?: string;
    }
  /**
   * 模型向用户提问（`ask_user`）。UI 渲染成一张问题卡片，用户答复后经由
   * `POST /api/conversations/turn/answer` 交回等待中的工具调用，本轮继续。
   */
  | {
      type: "question";
      id: string;
      turnId: string | null;
      question: string;
      options?: string[];
      allowCustom: boolean;
      kind: "clarify" | "confirm";
      context?: string;
    }
  /**
   * 模型提交了一份治理提案（`propose_governance`）。前端据此立刻把卡片渲染在对话流里，
   * 不必等整轮结束再刷新。
   *
   * 提案的完整内容（明细、冲突、当前状态）由 `GET /api/govern/proposals/[id]` 拉取，
   * 这里只带 id —— 事件流应当轻，卡片状态则会随审批变化，不适合塞进事件。
   */
  | { type: "proposal"; proposalId: string; turnId: string | null }
  /** 用户已回答 / 问题已失效（超时、停止、本轮结束） */
  | {
      type: "question_closed";
      id: string;
      turnId: string | null;
      answer?: string;
      reason?: "timeout" | "aborted" | "run_ended" | "unavailable";
    }
  | { type: "run_end"; ok: boolean; aborted?: boolean }
  | { type: "error"; message: string };

export type AgentToolTrace = {
  tool: string;
  args: unknown;
  ok: boolean;
  durationMs?: number;
  /** 结果预览（前 500 字），供轨迹面板展示 */
  preview?: string;
  /** 结构化结果（仅在 captureFullTrace 时收集） */
  detail?: ToolRunDetail;
};

export type RunAgentParams = {
  user: SessionUser;
  /** 用户消息 */
  message: string;
  /**
   * 用户显式收窄的范围（可选）。缺省 = 全部可问范围，由模型自己挑库。
   *
   * 这里只影响系统提示词里的「检索范围」一句，**不影响任何工具的实际执行**：
   * 执行落哪个库永远是 `execute_sql` 入参里的 `datasourceId`。
   */
  scope?: TaskScope | null;
  conversationId?: string | null;
  /**
   * 轮次 ID（= `turns.id`，与 runTask 的 taskId 相同）。
   *
   * 写进工具上下文 → `query_runs.turn_id`，资产面板据此把「这一句提问跑过的查询」
   * 聚成一组，并标出哪一个是本轮主结果。
   */
  turnId?: string | null;
  /**
   * 历史轮次（由调用方从 `turns` 表读出，见 `loadConversationHistory`）。
   *
   * Pi 侧每次运行都是新会话，多轮能力靠把历史重新喂回来实现；
   * 只喂「问题 + 结论 + 执行过的 SQL + 用到的表」，不喂完整工具输出。
   */
  history?: { question: string; answer: string; sql?: string; tables?: string[] }[];
  /**
   * 会话模式：ask（智能问数）| govern（资产治理）。
   *
   * 决定**注册哪些工具**与**用哪套提示词**：治理模式拿不到 execute_sql 等问数工具，
   * 问数模式拿不到 govern_inspect / propose_governance。见 `pi-tools.ts` 与 `system-prompt.ts`。
   */
  mode?: ConversationMode;
  /** 是否记录工具完整输出（评测/轨迹面板需要）。默认只留预览，避免把大结果集留在内存里 */
  captureFullTrace?: boolean;
  /**
   * 续跑时用来**恢复上下文**的历史消息（`turns.agent_messages` 读回）。
   *
   * 只在该轮次需要跨进程恢复时传（进程内正常等待的场景会话还活着，不需要它）。
   * 用 `SessionManager.inMemory(cwd, opts, entries)` 构造，这是 Pi 文档指定的恢复方式：
   * `SessionManager` 是模型上下文的权威来源，事后改 `agent.state.messages` 不算数。
   */
  resumeMessages?: unknown[];
  /** 事件回调：做流式展示 */
  onEvent?: (event: AgentEvent) => void;
  /** 取消信号（用户点「停止」） */
  signal?: AbortSignal;
};

/** 工具返回里 UI 渲染需要的字段（不收集大结果集，只留摘要与内联行） */
export type ToolRunDetail = {
  tool: string;
  status?: "success" | "error";
  executedSql?: string;
  rows?: Record<string, unknown>[];
  columns?: { name: string; type: string }[];
  totalRows?: number;
  appliedRewrites?: unknown;
  error?: { message: string; verdict?: string; hints?: string[] };
  warnings?: string[];
};

export type RunAgentResult = {
  /** 最终回答（Markdown 原文；前端按 Markdown 渲染） */
  text: string;
  /** 本次用到的模型 */
  model: string;
  /** 模型原始名（如 deepseek-flash），用于 UI 角标 */
  modelId: string;
  toolTrace: AgentToolTrace[];
  /** 工具调用里有用的渲染字段（取「最近一次成功的 execute_sql」） */
  toolDetail?: ToolRunDetail;
  /** 本次运行的总耗时 */
  durationMs: number;
  aborted: boolean;
  /**
   * 本次运行**真正执行过查询**的数据源（按首次出现顺序，`execute_sql` 收口）。
   *
   * 「提问前不选库」之后，一轮用了哪些库只能在跑的过程中知道；
   * 任务层把它并进 `evidence.datasources`，会话里据此「必要时显示来源」。
   */
  executedDatasources: { id: string }[];
};

export class AgentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
  }
}

/** 当前时间（给提示词做日期锚点） */
function todayString(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 把 ABI 的模型配置（OpenAI 兼容）注册进 Pi。
 *
 * 平台已经支持任意 OpenAI 兼容端点（DeepSeek / Qwen / 自建网关），这里把它作为
 * 一个名为 `abi` 的 provider 注册给 Pi，模型 id 沿用配置里的 model 名。
 * `api: "openai-completions"` 是 Pi 对 /chat/completions 协议的实现。
 */
function abiProviderConfig(llm: LlmConfig) {
  return {
    name: "ABI 平台模型",
    baseUrl: normalizeBaseUrl(llm.baseUrl),
    apiKey: llm.apiKey,
    api: "openai-completions",
    models: [
      {
        id: llm.model,
        name: `${llm.name}（${llm.model}）`,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: llm.maxTokens ?? 8192,
      },
    ],
  };
}

function normalizeBaseUrl(baseUrl: string): string {
  const url = baseUrl.trim().replace(/\/+$/, "");
  return /\/chat\/completions$/.test(url) ? url.slice(0, -"/chat/completions".length) : url;
}

/**
 * 跑一轮 Agent。
 *
 * 每次调用创建独立的 in-memory 会话：ABI 的多轮上下文由 `conversations` / `turns` 表承载
 * （历史由调用方读好、拼进本次消息），这里不把会话挂在进程内存里，
 * 以免长驻进程积累无人回收的 Session 对象。
 */
export async function runAgent(params: RunAgentParams): Promise<RunAgentResult> {
  const llm = await resolveLlm();
  if (!llm) {
    throw new AgentUnavailableError(
      "尚未配置大模型。请在「系统管理 → 模型管理」中新增一个 OpenAI 兼容模型，或设置环境变量 ABI_LLM_BASE_URL / ABI_LLM_API_KEY / ABI_LLM_MODEL。",
    );
  }

  /**
   * 提问通道：模型用 `ask_user` 提问 → 事件推到 UI → 用户答复 → 交回等待中的工具调用。
   *
   * 会话状态按 conversationId 登记在进程内（`ask-user.ts`），所以浏览器连接断了
   * 也还能从 turn 接口重新接着答，答案不会随着 SSE 断开而丢。
   */
  const askSession: AskUserSession = registerAskSession(params.conversationId ?? null, {
    onQuestion: (q) => emit({ type: "question", ...q, id: q.id }),
    onAnswer: (id, answer) => emit({ type: "question_closed", id, turnId: params.turnId ?? null, answer }),
    onClose: (id, reason) => emit({ type: "question_closed", id, turnId: params.turnId ?? null, reason }),
  });
  askSession.runId = `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  /**
   * 治理提案的等待通道（仅 govern 模式用得上）。
   *
   * 与 ask-user 一样按 conversationId 登记在进程内，但**状态真相在数据库**：
   * 这里只负责「用户点确认时把正在等待的工具调用叫醒」。所以进程重启不影响提案卡能否被审批，
   * 只影响「提交提案的那一轮还在不在等结果」。
   */
  const mode: ConversationMode = params.mode ?? "ask";
  /** 代码沙箱：运行时已配置、当前用户有 sandbox:use，且是问数模式时才注册 */
  const sandboxEnabled = mode === "ask" && can(params.user, "sandbox:use") && isSandboxConfigured();
  const proposalSession: ProposalSession =
    mode === "govern" ? registerProposalSession(params.conversationId ?? null) : { closed: false };
  if (mode === "govern") {
    proposalSession.runId = askSession.runId;
  }

  /**
   * 本轮执行过的 `execute_sql` 各自落在哪个库：只在观测回调里收集，
   * 跑完后随 `RunAgentResult.executedDatasources` 交给任务层
   * （记进 `evidence.datasources`，会话里「必要时显示来源」用它）。
   */
  const executedDatasources = new Set<string>();
  const toolCtx = await buildToolContext(params.user, {
    origin: "agent",
    conversationId: params.conversationId ?? null,
    turnId: params.turnId ?? null,
    question: params.message,
    onToolAudit: (entry) => {
      const id = entry.tool === "execute_sql" && entry.status === "ok" ? entry.datasourceId : null;
      if (!id || id === "workspace") return;
      // 只收 id：名字从工具返回里补，没有名字时前端就显示 id
      executedDatasources.add(id);
    },
  });
  toolCtx.ask = (input, signal) =>
    askUser(askSession, input, {
      sessionId: params.conversationId ?? null,
      turnId: params.turnId ?? null,
      signal,
    });

  const toolTrace: AgentToolTrace[] = [];
  /** 同名工具的待配对队列（见 tool_execution_end 里的说明） */
  const pendingByTool = new Map<string, AgentToolTrace[]>();
  const startedAt = Date.now();
  let toolDetail: ToolRunDetail | undefined;
  const emit = (e: AgentEvent) => {
    try {
      params.onEvent?.(e);
    } catch {
      // 回调异常不能打断 Agent
    }
  };

  const querySettings = await getSettings();
  const systemPrompt = buildAgentSystemPrompt({
    user: params.user,
    mode,
    scope: params.scope ?? null,
    today: todayString(),
    hasHistory: (params.history?.length ?? 0) > 0,
    sandboxEnabled,
    queryMaxRows: querySettings.query.maxRows,
    dashboardDefaultDatePreset: querySettings.dashboard.defaultDatePreset,
    dashboardMaxDateSpanDays: querySettings.dashboard.maxDateSpanDays,
  });

  const promptText = withHistory(params.history ?? [], params.message);

  /**
   * 显式构造 ModelRuntime 并**在扩展注册之前**建好。
   *
   * 为什么顺序要紧：Pi 的 provider 注册要求「绑定运行时之后」才立即生效；
   * 在扩展 factory 里调用 `pi.registerProvider()` 时，如果 ModelRuntime 已经存在，
   * 注册会直接写进它的模型表，`getModel()` 立刻能取到。
   * 反过来先注册、后建 ModelRuntime，就等于让 ModelRuntime 自己重新去读 models.json，
   * 看不到我们动态注册的 `abi` provider —— 表现为「No API key found for the selected model」。
   */
  const modelRuntime = await ModelRuntime.create();
  // 直接把 ABI 的模型注册进运行时（不走扩展 API）：注册后立刻可按 provider/model 取回模型对象
  modelRuntime.registerProvider("abi", abiProviderConfig(llm) as never);

  /**
   * 资源加载器：
   *   - systemPromptOverride：完全接管提示词（不要 Pi 的编码助手人设）
   *   - appendSystemPromptOverride：清空，避免读到 ~/.pi 或项目里的追加提示
   *   - extensionFactories：注册全部 ABI 工具
   */
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
    extensionFactories: [
      abiToolsExtension(toolCtx, {
        mode,
        sandbox: sandboxEnabled,
        ...(mode === "govern"
          ? {
              proposals: {
                session: proposalSession,
                emitProposal: (proposalId: string) => emit({ type: "proposal", proposalId, turnId: params.turnId ?? null }),
              },
            }
          : {}),
      }),
    ],
  });
  await resourceLoader.reload();

  /**
   * 关闭内置 compaction / 自动重试以外的一切：ABI 的会话历史在数据库里，
   * 不依赖 Pi 的会话文件；工具调用失败由 Agent 自己改写 SQL，不交给 SDK 的重试。
   */
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });

  /**
   * 取回刚注册的模型。
   *
   * 不能依赖「配置里的默认模型」：Pi 会按自己的 models.json / 本机凭证挑一个默认模型，
   * 而 ABI 的模型来自平台配置（model_configs）。必须显式把这个模型对象传进会话，
   * 否则 Pi 会去找「本机已登录的默认模型」并因为拿不到 API key 而失败。
   */
  const abiModel = modelRuntime.getModel("abi", llm.model);
  if (!abiModel) {
    throw new AgentUnavailableError(
      `无法在 Pi 运行时中注册模型 abi/${llm.model}。请检查「模型管理」里的 baseUrl 与模型 ID 是否与 OpenAI 兼容端点一致。`,
    );
  }

  let session: AgentSession | undefined;
  try {
    /**
     * 会话历史从哪里来：
     *   - 正常新开一轮：从零开始（`inMemory()` 无 entries）
     *   - 跨进程恢复续跑：用上一段落库的 `agentMessages` 构造 entries
     *
     * `SessionManager.inMemory(cwd, options, entries)` 是 Pi 文档指定的恢复方式；
     * 事后给 `session.agent.state.messages` 赋值不会替换已有上下文。
     */
    const created = await createAgentSession({
      resourceLoader,
      settingsManager,
      sessionManager:
        params.resumeMessages && params.resumeMessages.length > 0
          ? buildSessionManagerFromMessages(process.cwd(), params.resumeMessages as PersistedMessage[])
          : SessionManager.inMemory(),
      modelRuntime,
      // 模型必须显式给：否则 Pi 会去挑「本机已登录的默认模型」
      model: abiModel,
      /**
       * 只保留 ABI 的工具。
       *
       * 注意**不能用 `tools: []`**：Pi 里 `tools` 是「要启用的工具白名单」，
       * 传空数组等于把自定义工具也一起关掉，模型侧看不到任何工具，
       * 于是它只能把要调的工具名写成文本（实测输出成 `<||DSML||> invoke ...` 这种伪调用）。
       * 正确做法是排除内置的编码工具（read / bash / edit / write / grep / find / ls），
       * 让自定义工具保持启用。
       */
      excludeTools: PI_EXCLUDED_TOOLS,
    });
    session = created.session;

    /**
     * 登记到进程内缓存：`ask_user` 等待期间用户作答时，靠它找到**还活着**的 session。
     *
     * 这一行是整个「不停重开会话」机制的前提：`ask_user` 的工具 Promise 挂着时
     * `session.prompt()` 不返回（已实测），所以这里登记的 session 在等答案期间一直有效。
     */
    if (params.turnId) registerLiveSession(params.turnId, session);

    const disposable = new AbortController();
    const onAbort = () => disposable.abort();
    params.signal?.addEventListener("abort", onAbort);

    /**
     * 模型调用的计时状态。
     *
     * 一轮任务里模型会被调用多次（每次工具往返一次），轨迹需要按次数区分。
     * 用 `message_start(role=assistant)` 作为调用开始、`message_end(role=assistant)` 作为结束。
     */
    let llmIndex = 0;
    let llmStartedAt = 0;
    /** 当前这次回复期间发起的工具调用名（给 llm_end 用） */
    let llmToolCalls: string[] = [];
    /**
     * 最近一次**模型调用自身失败**的原因（HTTP 错、鉴权失败、连接断开…）。
     *
     * Pi 把这类失败编码成一条 `stopReason: "error"` 的助手消息而不是抛异常，
     * 于是 `session.prompt()` 正常返回、文本为空 —— 上层会把它当成「任务成功但没结论」，
     * 用户只看到一个空回答，排查时毫无线索（实测：凭据目录不可读时就是这样）。
     * 这里把它记下来，在整轮拿不到任何可用输出时改成显式失败。
     */
    let llmError: string | undefined;

    const unsubscribe = session.subscribe((event) => {
      const e = event as { type: string; [k: string]: unknown };
      if (e.type === "message_start") {
        const role = (e as { message?: { role?: string } }).message?.role;
        if (role === "assistant") {
          llmStartedAt = Date.now();
          llmToolCalls = [];
          emit({ type: "llm_start", index: ++llmIndex });
        }
        return;
      }
      if (e.type === "message_end") {
        const msg = (e as { message?: { role?: string; content?: unknown; usage?: unknown } }).message;
        if (msg?.role !== "assistant") return;
        const text = extractText(msg.content);
        const toolCalls = extractToolCalls(msg.content);
        const stopReason = (msg as { stopReason?: string }).stopReason;
        const errorMessage = (msg as { errorMessage?: string }).errorMessage;
        if (stopReason === "error") {
          llmError = errorMessage ?? "模型调用失败（未返回原因）";
        } else if (text || toolCalls.length > 0) {
          // 后续有正常产出：之前的失败已被自动重试解决，不再当成整轮失败
          llmError = undefined;
        }
        emit({
          type: "llm_end",
          index: llmIndex,
          durationMs: llmStartedAt > 0 ? Date.now() - llmStartedAt : 0,
          text,
          toolCalls: toolCalls.map((c) => c.name),
          usage: readUsage(msg.usage),
        });
        emit({ type: "assistant_message", text, toolCalls: toolCalls.map((c) => c.name) });
        return;
      }
      if (e.type === "message_update") {
        const inner = (e as { assistantMessageEvent?: { type?: string; delta?: string } }).assistantMessageEvent;
        if (inner?.type === "text_delta" && inner.delta) emit({ type: "text", text: inner.delta });
        return;
      }
      if (e.type === "tool_execution_start") {
        const tool = String((e as { toolName?: string }).toolName ?? "");
        const args = (e as { args?: unknown }).args;
        const entry: AgentToolTrace = { tool, args, ok: false };
        toolTrace.push(entry);
        const q = pendingByTool.get(tool) ?? [];
        q.push(entry);
        pendingByTool.set(tool, q);
        const toolCallId = (e as { toolCallId?: string }).toolCallId;
        llmToolCalls.push(tool);
        emit({ type: "tool_start", tool, args, toolCallId });
        return;
      }
      if (e.type === "tool_execution_end") {
        const tool = String((e as { toolName?: string }).toolName ?? "");
        const isError = Boolean((e as { isError?: boolean }).isError);
        const durationMs = (e as { durationMs?: number }).durationMs;
        /**
         * 按「同名工具先进先出」配对开始事件。
         *
         * Pi 的 `tool_execution_end` 不带 args，只能按工具名回找。
         * 模型会**并行**调用同一个工具（实测一次性对两个字段做 probe_column_values），
         * 用 `find` 从后往前找会把两次结束都记到同一条开始事件上，
         * 另一条便永远没有结束时间（轨迹里显示为「失败 / 0ms」）。
         * 这里维护每个工具名的待配对队列，保证一一对应。
         */
        const queue = pendingByTool.get(tool);
        const entry = queue?.shift();
        const result = (e as { result?: { content?: { text?: string }[] } }).result;
        const resultText = result?.content?.map((c) => c.text ?? "").join("") ?? "";
        const preview = resultText.slice(0, 500);
        if (entry) {
          entry.ok = !isError;
          entry.durationMs = durationMs;
          entry.preview = preview;
        } else {
          toolTrace.push({ tool, args: null, ok: !isError, durationMs, preview });
        }
        // 收集 UI 需要的字段：解析工具返回的 JSON（工具统一返回 JSON 文本）
        const detail = pickToolDetail(tool, resultText);
        if (detail) {
          if (params.captureFullTrace && entry) entry.detail = detail;
          toolDetail = detail;
        }
        emit({ type: "tool_end", tool, ok: !isError, durationMs, preview, resultText, args: entry?.args, toolCallId: (e as { toolCallId?: string }).toolCallId });

        /**
         * 把这一轮的对话原文落库（慢路径）。
         *
         * 时机选在**每次工具往返结束**：此刻 `ask_user` 的作答（toolResult）与模型的
         * 后续回复都已进入 `session.messages`。进程若在这之后崩溃，重启时能恢复出
         * 「用户已经答过什么」——这正是过去丢失、导致模型重复提问的那部分上下文。
         *
         * 不 await：落库不该拖慢工具节奏，慢一步丢的也只是最后一次未完成的调用。
         */
        if (params.turnId) {
          touchLiveSession(params.turnId);
          void saveTurnMessages(params.turnId, session?.messages ?? []).catch(() => undefined);
        }
        return;
      }
    });

    try {
      if (params.signal?.aborted) disposable.abort();
      await session.prompt(promptText);

      /**
       * 整轮结束但模型一次都没有成功产出（也没有工具调用）：这不是「任务完成」。
       *
       * 抛出去让 `runTask` 收敛成 `failed`，轮次落库为 error 并在界面上给出原因，
       * 而不是存一条状态 success、结论为空的记录。
       */
      const produced = Boolean(session.getLastAssistantText()) || toolTrace.length > 0;
      if (llmError && !produced) throw new Error(`模型调用失败：${llmError}`);
    } finally {
      unsubscribe();
      params.signal?.removeEventListener("abort", onAbort);
      /**
       * 模型这一轮结束了，但可能还有一次提前被中断的 `ask_user` 在等答复
       * （例如 `session.prompt` 提前返回、或 Pi 吞掉了工具异常）。
       * 这里必须释放它：否则那条 await 永不返回，会话里会一直挂着一个「幽灵问题」，
       * 下一轮的提问还会被它挡住（同一会话同时只允许一个待答问题）。
       */
      const leftover = getPendingQuestion(params.conversationId ?? "");
      if (leftover) closeAskSession(askSession);
    }

    const aborted = Boolean(params.signal?.aborted);
    emit({ type: "run_end", ok: !aborted, aborted });
    return {
      text: session.getLastAssistantText() ?? "",
      model: `${llm.name}（${llm.model}）`,
      modelId: llm.model,
      toolTrace,
      toolDetail,
      durationMs: Date.now() - startedAt,
      aborted,
      executedDatasources: [...executedDatasources].map((id) => ({ id })),
    };
  } catch (e) {
    const message = (e as Error)?.message ?? "Agent 运行失败";
    emit({ type: "error", message });
    throw e;
  } finally {
    /**
     * 兜底释放提问：正常路径在 prompt 返回后已处理（见上），这里覆盖抛异常的路径。
     * closeAskSession 只针对**本段运行登记的会话对象**，不会误伤下一轮。
     */
    const leftover = getPendingQuestion(params.conversationId ?? "");
    if (leftover) closeAskSession(askSession);
    // 提案等待同理：没被审批的提案保持 pending（卡片仍可点），只是没人再等它了
    if (mode === "govern") closeProposalSession(proposalSession);
    /**
     * 释放这一轮的 session。
     *
     * 走到 finally 说明 `session.prompt()` 已经返回 —— 也就是这一轮**真的结束了**
     * （`ask_user` 挂着时 prompt 不会返回，所以「等答案」期间不会走到这里）。
     * 因此这里 dispose 是安全的：不会再有人来唤醒等待中的工具调用。
     *
     * 传 `session` 是为了让缓存只关**自己这一份**：同一轮若已被更新的 session 顶替，
     * 不能把别人的关掉。
     */
    if (params.turnId) releaseLiveSession(params.turnId, session);
    else session?.dispose();
  }
}

/* ------------------------------------------------------------------ 辅助 */

/** 把历史轮次拼成一段「此前对话」，放在当前问题前面 */
export function withHistory(
  history: { question: string; answer: string; sql?: string; tables?: string[] }[],
  message: string,
): string {
  if (history.length === 0) return message;
  const lines: string[] = ["## 此前的对话（供参考，不要重复上一轮的结论）"];
  for (const [i, t] of history.entries()) {
    lines.push(`### 第 ${i + 1} 轮`);
    if (t.question) lines.push(`用户：${t.question}`);
    lines.push(`助手：${t.answer}`);
    if (t.sql) lines.push(`当时执行的 SQL：\n\`\`\`sql\n${t.sql}\n\`\`\``);
    if (t.tables?.length) lines.push(`涉及的表：${t.tables.join("、")}`);
  }
  lines.push("", "## 本轮问题", message);
  return lines.join("\n");
}

/**
 * 从工具返回的 JSON 文本里挑出 UI 要用的字段。
 *
 * 工具统一返回 JSON 字符串（content[0].text），这里只取渲染需要的部分：
 * execute_sql 的记录里包含 executedSql / rows / columns / appliedRewrites，
 * 其它工具只借它的 warnings 与 error。解析失败就返回 undefined —— 展示层的问题
 * 绝不能反过来影响 Agent 运行。
 */
export function pickToolDetail(tool: string, text: string): ToolRunDetail | undefined {
  if (!text) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;

  // 工具错误：MCP / Pi 都把错误包装成 { error: {...} }
  const err = d.error as { message?: string; verdict?: string; hints?: string[] } | undefined;
  if (err && typeof err.message === "string") {
    return { tool, status: "error", error: { message: err.message, verdict: err.verdict, hints: err.hints } };
  }

  if (tool !== "execute_sql") {
    const warnings = Array.isArray(d.warnings) ? (d.warnings as string[]) : undefined;
    return warnings?.length ? { tool, warnings } : undefined;
  }

  return {
    tool,
    status: d.status === "error" ? "error" : "success",
    executedSql: typeof d.executedSql === "string" ? d.executedSql : undefined,
    rows: Array.isArray(d.rows) ? (d.rows as Record<string, unknown>[]) : undefined,
    columns: Array.isArray(d.columns) ? (d.columns as { name: string; type: string }[]) : undefined,
    totalRows: typeof d.totalRows === "number" ? d.totalRows : undefined,
    appliedRewrites: d.appliedRewrites,
    warnings: Array.isArray(d.warnings) ? (d.warnings as string[]) : undefined,
  };
}

/* ------------------------------------------------------------------ 消息解析 */

/**
 * 从模型回复里取纯文本。
 *
 * Pi 的 `message.content` 在不同提供方/轮次下形态不一：
 *   - 字符串
 *   - `[{ type: "text", text: "..." }, { type: "toolCall", ... }]`
 * 这里统一取「所有 text 片段拼接」，忽略图片与工具调用块。
 */
export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const p = part as { type?: string; text?: unknown };
        if (typeof p.text === "string") return p.text;
      }
      return "";
    })
    .join("");
}

/** 从模型回复里取工具调用（名称 + 入参） */
export function extractToolCalls(content: unknown): { name: string; args: unknown }[] {
  if (!Array.isArray(content)) return [];
  const out: { name: string; args: unknown }[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; name?: string; input?: unknown; args?: unknown; arguments?: unknown };
    if (p.type !== "toolCall" && p.type !== "tool_call" && p.type !== "function_call") continue;
    if (typeof p.name !== "string") continue;
    out.push({ name: p.name, args: p.input ?? p.args ?? p.arguments });
  }
  return out;
}

/** 读取 token 用量（字段名在不同提供方下不一致，尽量兼容） */
export function readUsage(usage: unknown): { input?: number; output?: number } | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const input = num(u.input) ?? num(u.inputTokens) ?? num(u.prompt_tokens) ?? num(u.promptTokens);
  const output = num(u.output) ?? num(u.outputTokens) ?? num(u.completion_tokens) ?? num(u.completionTokens);
  if (input === undefined && output === undefined) return undefined;
  return { input, output };
}
