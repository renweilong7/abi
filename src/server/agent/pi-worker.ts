/**
 * 沙箱内 Pi RPC worker 的 app 侧 runner。
 *
 * 这一层只做「控制面」：
 *   - 生成 agent-dir 配置（SYSTEM.md / mcp.json / models.json）和会话级 token；
 *   - 让 sandbox 服务启动 / 复用 Pi worker；
 *   - 通过 sandbox 服务的 WebSocket 发 Pi RPC 命令、收 JSONL 事件；
 *   - 把 Pi 事件映射成 ABI 现有的 AgentEvent（TaskFolder / SSE 契约不变）；
 *   - 把 Pi extension_ui_request 桥到 ABI 的 ask_user 问题卡；
 *   - 治理提案通过内部 MCP 回调回到本轮的 emit / ProposalSession。
 *
 * 前端不需要知道 Pi、MCP 或沙箱的存在。
 */
import { createHash } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import { resolveLlm } from "@/server/llm/client";
import { getSandboxConfig } from "@/server/sandbox/config";
import { getSettings } from "@/server/settings";
import type { DatePreset } from "@/types/dashboard";
import {
  SandboxError,
  putSandboxAgentConfig,
  sandboxAgentRpcUrl,
  startSandboxAgent,
} from "@/server/sandbox/client";
import { getSandboxSessionId, markSandboxSessionMissing } from "@/server/sandbox/session";
import {
  AgentUnavailableError,
  extractText,
  extractToolCalls,
  pickToolDetail,
  readUsage,
  withHistory,
  type AgentEvent,
  type AgentToolTrace,
  type RunAgentParams,
  type RunAgentResult,
  type ToolRunDetail,
} from "./agent-contract";
import { buildPiSystemPrompt, localCodeEnabledFor } from "./pi-prompt";
import {
  askUser,
  askUserInput,
  closeAskSession,
  registerAskSession,
  type AskUserInput,
  type AskUserSession,
} from "./ask-user";
import {
  closeProposalSession,
  registerProposalSession,
  type ProposalSession,
} from "@/server/govern/proposal-broker";
import { getRunningTurnById } from "./turn-registry";
import { clearPiWorkerLive, markPiWorkerLive } from "./pi-worker-live";
import { createAgentToken, verifyAgentToken } from "./agent-token";
import type { ConversationMode } from "./turns";

const MCP_PREFIX = "mcp__abi__";
const ASK_META_PREFIX = "ABI_ASK_V1 ";
const TOOL_EXCLUDE_FOR_NO_LOCAL = "read,bash,edit,write,grep,find,ls,powershell";

type TokenEntry = { token: string; mode: ConversationMode };
type GlobalPiTokens = { __abiPiAgentTokens?: Map<string, TokenEntry> };
const globalForPiTokens = globalThis as unknown as GlobalPiTokens;

function appBaseUrl(): string {
  return (process.env.ABI_AGENT_APP_URL ?? "http://app:3000").trim().replace(/\/+$/, "");
}

function agentSessionId(conversationId: string): string {
  return `abi-${createHash("sha256").update(conversationId).digest("hex").slice(0, 32)}`;
}

function getAgentToken(userId: string, conversationId: string, mode: ConversationMode): string {
  if (!globalForPiTokens.__abiPiAgentTokens) globalForPiTokens.__abiPiAgentTokens = new Map();
  const cache = globalForPiTokens.__abiPiAgentTokens;
  const key = `${userId}\u0000${conversationId}\u0000${mode}`;
  const existing = cache.get(key);
  const now = Math.floor(Date.now() / 1000);
  if (existing && existing.mode === mode) {
    const claims = verifyAgentToken(existing.token);
    if (claims && claims.exp > now + 300) return existing.token;
  }
  const token = createAgentToken({ userId, conversationId, mode });
  cache.set(key, { token, mode });
  return token;
}

function buildAgentFiles(params: {
  user: RunAgentParams["user"];
  conversationId: string;
  mode: ConversationMode;
  message: string;
  scope: RunAgentParams["scope"];
  history: RunAgentParams["history"];
  llm: NonNullable<Awaited<ReturnType<typeof resolveLlm>>>;
  token: string;
  queryMaxRows: number;
  dashboardDefaultDatePreset: DatePreset;
  dashboardMaxDateSpanDays: number;
}): { files: Record<string, string>; command: string[]; sessionId: string; fingerprint: string } {
  const { llm } = params;
  const app = appBaseUrl();
  const sessionId = agentSessionId(params.conversationId);
  const localCode = localCodeEnabledFor(params.user, params.mode);
  const systemPrompt = buildPiSystemPrompt({
    user: params.user,
    mode: params.mode,
    scope: params.scope ?? null,
    hasHistory: (params.history?.length ?? 0) > 0,
    queryMaxRows: params.queryMaxRows,
    dashboardDefaultDatePreset: params.dashboardDefaultDatePreset,
    dashboardMaxDateSpanDays: params.dashboardMaxDateSpanDays,
  });

  const models = {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      abi: {
        name: "ABI 平台模型",
        baseUrl: `${app}/api/agent/llm/v1`,
        api: "openai-completions",
        apiKey: "${ABI_AGENT_TOKEN}",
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
      },
    },
  };

  const mcp = {
    mcpServers: {
      abi: {
        url: `${app}/api/agent/mcp`,
        headers: { Authorization: "Bearer ${ABI_AGENT_TOKEN}" },
        // 治理提交可能要等用户审批 10 分钟；默认 60s 会把等待判成超时
        timeout: 900,
        exposure: "direct",
      },
    },
  };

  const files: Record<string, string> = {
    "SYSTEM.md": systemPrompt,
    "models.json": JSON.stringify(models, null, 2),
    "mcp.json": JSON.stringify(mcp, null, 2),
  };

  const command = [
    "pi",
    "--mode",
    "rpc",
    "--agent-dir",
    "/workspace/.abi/pi",
    "--session-id",
    sessionId,
    "--provider",
    "abi",
    "--model",
    llm.model,
    // 只加载我们明确需要的内置扩展；避免项目里被写出的扩展悄悄执行
    "--no-extensions",
    "-e",
    "builtin:mcp",
    "-e",
    "/opt/abi-pi/ask-user.ts",
    // 不允许工作区的 AGENTS.md / 项目本地配置影响系统提示与工具
    "--no-context-files",
    "--no-approve",
    ...(localCode ? [] : ["--exclude-tools", TOOL_EXCLUDE_FOR_NO_LOCAL]),
  ];

  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ command, files, token: params.token }))
    .digest("hex");

  return { files, command, sessionId, fingerprint };
}

/* ------------------------------------------------------------------ 事件映射 */

type PendingResponse = {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
};

type AskMeta = {
  question: string;
  allowCustom: boolean;
  kind: "clarify" | "confirm";
  context?: string;
};

function normalizeToolName(name: string): string {
  return name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : name;
}

function extractToolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const r = result as { content?: Array<{ text?: unknown }>; output?: unknown; text?: unknown };
  if (Array.isArray(r.content)) return r.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("");
  if (typeof r.text === "string") return r.text;
  if (typeof r.output === "string") return r.output;
  return "";
}

function parseAskMeta(title: unknown, fallbackContext?: unknown): AskMeta {
  const raw = typeof title === "string" ? title : "";
  let question = raw;
  let allowCustom = true;
  let kind: "clarify" | "confirm" = "clarify";
  let context = typeof fallbackContext === "string" ? fallbackContext : undefined;

  if (raw.startsWith(ASK_META_PREFIX)) {
    const nl = raw.indexOf("\n");
    const encoded = (nl >= 0 ? raw.slice(ASK_META_PREFIX.length, nl) : raw.slice(ASK_META_PREFIX.length)).trim();
    question = nl >= 0 ? raw.slice(nl + 1) : "";
    try {
      const meta = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
        allowCustom?: unknown;
        kind?: unknown;
        context?: unknown;
      };
      if (typeof meta.allowCustom === "boolean") allowCustom = meta.allowCustom;
      if (meta.kind === "clarify" || meta.kind === "confirm") kind = meta.kind;
      if (typeof meta.context === "string" && meta.context.trim()) context = meta.context;
    } catch {
      /* metadata 坏了就按普通标题处理 */
    }
  }
  if (!question.trim()) question = "请补充信息";
  return { question, allowCustom, kind, context };
}

function buildAskInput(
  method: string,
  title: unknown,
  options: unknown,
  fallbackContext?: unknown,
  placeholder?: unknown,
): AskUserInput {
  const meta = parseAskMeta(title, fallbackContext);
  let opts = Array.isArray(options)
    ? options.filter((o): o is string => typeof o === "string").map((o) => o.slice(0, 120))
    : [];
  if (opts.length > 6) opts = opts.slice(0, 6);

  if (method === "confirm") {
    return {
      question: meta.question.slice(0, 500),
      options: ["确认", "取消"],
      allowCustom: false,
      kind: "confirm",
      ...(meta.context ? { context: meta.context.slice(0, 500) } : {}),
    };
  }
  if (method === "select") {
    const input: AskUserInput = {
      question: meta.question.slice(0, 500),
      allowCustom: meta.allowCustom,
      kind: meta.kind,
      ...(meta.context ? { context: meta.context.slice(0, 500) } : {}),
    };
    if (opts.length >= 2) input.options = opts;
    return input;
  }
  // input / editor
  return {
    question: meta.question.slice(0, 500),
    allowCustom: true,
    kind: "clarify",
    ...(meta.context
      ? { context: meta.context.slice(0, 500) }
      : typeof placeholder === "string" && placeholder.trim()
        ? { context: placeholder.slice(0, 500) }
        : {}),
  };
}

/* ------------------------------------------------------------------ runner */

export async function runPiWorker(params: RunAgentParams): Promise<RunAgentResult> {
  const conversationId = params.conversationId;
  if (!conversationId) throw new AgentUnavailableError("沙箱内 Pi worker 需要 conversationId");
  const mode: ConversationMode = params.mode ?? "ask";
  const cfg = getSandboxConfig();
  if (!cfg) {
    throw new AgentUnavailableError("代码沙箱未配置（需要 ABI_SANDBOX_URL 与 ABI_SANDBOX_TOKEN）");
  }

  const startedAt = Date.now();
  const emit = (event: AgentEvent) => {
    try {
      params.onEvent?.(event);
    } catch {
      /* 回调异常不能打断 Agent */
    }
  };

  if (params.signal?.aborted) {
    emit({ type: "run_end", ok: false, aborted: true });
    return {
      text: "",
      model: "",
      modelId: "",
      toolTrace: [],
      durationMs: 0,
      aborted: true,
      executedDatasources: [],
    };
  }

  const llm = await resolveLlm();
  if (!llm) {
    throw new AgentUnavailableError(
      "尚未配置大模型。请在「系统管理 → 模型管理」中新增一个 OpenAI 兼容模型，或设置环境变量 ABI_LLM_BASE_URL / ABI_LLM_API_KEY / ABI_LLM_MODEL。",
    );
  }

  const askSession: AskUserSession = registerAskSession(conversationId, {
    onQuestion: (q) => emit({ type: "question", ...q }),
    onAnswer: (id, answer) => emit({ type: "question_closed", id, turnId: params.turnId ?? null, answer }),
    onClose: (id, reason) => emit({ type: "question_closed", id, turnId: params.turnId ?? null, reason }),
  });
  askSession.runId = `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  const proposalSession: ProposalSession =
    mode === "govern" ? registerProposalSession(conversationId) : { closed: false };
  if (mode === "govern") proposalSession.runId = askSession.runId;

  const running = params.turnId ? getRunningTurnById(params.turnId) : undefined;
  if (running) {
    running.emitEvent = emit;
    running.askSession = askSession;
    running.proposalSession = proposalSession;
    running.executedDatasources = new Set();
  }

  const token = getAgentToken(params.user.id, conversationId, mode);
  const querySettings = await getSettings();
  const { files, command, fingerprint } = buildAgentFiles({
    user: params.user,
    conversationId,
    mode,
    message: params.message,
    scope: params.scope,
    history: params.history,
    llm,
    token,
    queryMaxRows: querySettings.query.maxRows,
    dashboardDefaultDatePreset: querySettings.dashboard.defaultDatePreset,
    dashboardMaxDateSpanDays: querySettings.dashboard.maxDateSpanDays,
  });

  const toolTrace: AgentToolTrace[] = [];
  const pendingByTool = new Map<string, AgentToolTrace[]>();
  let toolDetail: ToolRunDetail | undefined;
  let llmIndex = 0;
  let llmStartedAt = 0;
  let llmToolCalls: string[] = [];
  let llmError: string | undefined;
  let lastAssistantText = "";
  let aborted = false;
  let fatal: Error | undefined;
  let accepting = false;
  let finished = false;
  let closing = false;
  let agentSettled = false;
  let settleResolve: (() => void) | null = null;
  const settledPromise = new Promise<void>((resolve) => {
    settleResolve = resolve;
  });
  const pending = new Map<string, PendingResponse>();
  const uiTasks = new Set<Promise<void>>();
  let ws: WebSocket | undefined;
  let stateCommandId: string | null = null;
  let abortListener: (() => void) | undefined;
  const marked = params.turnId ? params.turnId : null;
  if (marked) markPiWorkerLive(marked);

  function resolveSettled(): void {
    settleResolve?.();
    settleResolve = null;
  }

  function failWorker(err: Error): void {
    if (!fatal) fatal = err;
    for (const [, p] of pending) p.reject(err);
    pending.clear();
    resolveSettled();
  }

  function sendRaw(message: Record<string, unknown>): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("Pi worker 连接已关闭");
    ws.send(JSON.stringify(message));
  }

  let nextRequest = 0;
  function request(commandBody: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const id = `abi_${Date.now().toString(36)}_${nextRequest++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Pi RPC 命令超时"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        sendRaw({ ...commandBody, id });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e as Error);
      }
    });
  }

  function handleExtensionUi(msg: Record<string, unknown>): void {
    const method = typeof msg.method === "string" ? msg.method : "";
    if (method === "notify" || method === "setStatus" || method === "setWidget" || method === "setTitle") return;
    if (!["select", "confirm", "input", "editor"].includes(method)) {
      try {
        sendRaw({ type: "extension_ui_response", id: msg.id, cancelled: true });
      } catch {
        /* 已关闭 */
      }
      return;
    }

    const task = (async () => {
      try {
        const input = buildAskInput(method, msg.title, msg.options, msg.message, msg.placeholder);
        // 走现有 ABI 提问状态机：问题卡、超时、停止、/turn/answer 全部复用
        const parsed = askUserInput.safeParse(input);
        const finalInput: AskUserInput = parsed.success
          ? parsed.data
          : {
              question: input.question,
              allowCustom: true,
              kind: "clarify",
              ...(input.context ? { context: input.context } : {}),
            };
        const out = await askUser(askSession, finalInput, {
          sessionId: conversationId ?? null,
          turnId: params.turnId ?? null,
          signal: params.signal,
        });
        if (finished || closing || !ws) return;
        if (out.status === "answered") {
          if (method === "confirm") {
            sendRaw({
              type: "extension_ui_response",
              id: msg.id,
              confirmed: out.answer !== "取消",
            });
          } else {
            sendRaw({ type: "extension_ui_response", id: msg.id, value: out.answer });
          }
        } else {
          sendRaw({ type: "extension_ui_response", id: msg.id, cancelled: true });
        }
      } catch (e) {
        if (finished || closing) return;
        try {
          sendRaw({ type: "extension_ui_response", id: msg.id, cancelled: true });
        } catch {
          /* 已关闭 */
        }
        failWorker(e as Error);
      }
    })();
    uiTasks.add(task);
    void task.finally(() => uiTasks.delete(task)).catch(() => undefined);
  }

  function mapEvent(msg: Record<string, unknown>): void {
    const type = String(msg.type ?? "");
    if (type === "message_start") {
      const role = (msg.message as { role?: string } | undefined)?.role;
      if (role === "assistant") {
        llmStartedAt = Date.now();
        llmToolCalls = [];
        emit({ type: "llm_start", index: ++llmIndex });
      }
      return;
    }
    if (type === "message_end") {
      const m = msg.message as
        | { role?: string; content?: unknown; usage?: unknown; stopReason?: string; errorMessage?: string }
        | undefined;
      if (m?.role !== "assistant") return;
      const text = extractText(m.content);
      if (text) lastAssistantText = text;
      const toolCalls = extractToolCalls(m.content);
      if (m.stopReason === "error") {
        llmError = m.errorMessage ?? "模型调用失败（未返回原因）";
      } else if (text || toolCalls.length > 0) {
        llmError = undefined;
      }
      emit({
        type: "llm_end",
        index: llmIndex,
        durationMs: llmStartedAt > 0 ? Date.now() - llmStartedAt : 0,
        text,
        toolCalls: toolCalls.map((c) => normalizeToolName(c.name)),
        usage: readUsage(m.usage),
      });
      emit({ type: "assistant_message", text, toolCalls: toolCalls.map((c) => normalizeToolName(c.name)) });
      return;
    }
    if (type === "message_update") {
      const inner = msg.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (inner?.type === "text_delta" && inner.delta) emit({ type: "text", text: inner.delta });
      return;
    }
    if (type === "tool_execution_start") {
      const tool = normalizeToolName(String(msg.toolName ?? ""));
      const args = msg.args;
      const entry: AgentToolTrace = { tool, args, ok: false };
      toolTrace.push(entry);
      const q = pendingByTool.get(tool) ?? [];
      q.push(entry);
      pendingByTool.set(tool, q);
      llmToolCalls.push(tool);
      emit({
        type: "tool_start",
        tool,
        args,
        toolCallId: typeof msg.toolCallId === "string" ? msg.toolCallId : undefined,
      });
      return;
    }
    if (type === "tool_execution_end") {
      const tool = normalizeToolName(String(msg.toolName ?? ""));
      const isError = Boolean(msg.isError);
      const durationMs = typeof msg.durationMs === "number" ? msg.durationMs : undefined;
      const queue = pendingByTool.get(tool);
      const entry = queue?.shift();
      const resultText = extractToolResultText(msg.result);
      const preview = resultText.slice(0, 500);
      if (entry) {
        entry.ok = !isError;
        entry.durationMs = durationMs;
        entry.preview = preview;
      } else {
        toolTrace.push({ tool, args: null, ok: !isError, durationMs, preview });
      }
      const detail = pickToolDetail(tool, resultText);
      if (detail) {
        if (params.captureFullTrace && entry) entry.detail = detail;
        toolDetail = detail;
      }
      emit({
        type: "tool_end",
        tool,
        ok: !isError,
        durationMs,
        preview,
        resultText,
        args: entry?.args,
        toolCallId: typeof msg.toolCallId === "string" ? msg.toolCallId : undefined,
      });
      return;
    }
  }

  function handleMessage(data: RawData): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(data.toString()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(msg.type ?? "");

    if (type === "response") {
      if (stateCommandId && msg.id === stateCommandId) accepting = true;
      const id = typeof msg.id === "string" ? msg.id : "";
      const p = id ? pending.get(id) : undefined;
      if (p) {
        pending.delete(id);
        p.resolve(msg);
      }
      return;
    }
    if (type === "abi_worker_exit") {
      const stderr = Array.isArray(msg.stderr) ? (msg.stderr as string[]).slice(-5).join("\n") : "";
      failWorker(new Error(`Pi worker 已退出（code=${String(msg.code ?? "?")}）${stderr ? `：${stderr}` : ""}`));
      return;
    }
    if (type === "abi_worker_error") {
      failWorker(new Error(String(msg.message ?? "Pi worker 内部错误")));
      return;
    }
    if (type === "extension_error") {
      console.warn("[pi-worker] extension error", msg.extensionPath, msg.error);
      return;
    }
    if (!accepting) return;
    if (type === "extension_ui_request") {
      handleExtensionUi(msg);
      return;
    }
    if (type === "agent_settled") {
      agentSettled = true;
      if (msg.aborted) aborted = true;
      resolveSettled();
      return;
    }
    if (type === "error" || type === "agent_error") {
      failWorker(new Error(String(msg.message ?? "Pi agent 错误")));
      return;
    }
    mapEvent(msg);
  }

  try {
    // 1) 会话 + agent 配置 + worker（容器若刚好过期，重建后重试一次）
    let sessionId = "";
    let lastSetupError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        sessionId = await getSandboxSessionId(
          { userId: params.user.id, conversationId, turnId: params.turnId ?? null },
          params.signal,
        );
        await putSandboxAgentConfig(cfg, sessionId, files, { signal: params.signal });
        await startSandboxAgent(
          cfg,
          sessionId,
          { command, env: { ABI_AGENT_TOKEN: token }, fingerprint },
          { signal: params.signal },
        );
        lastSetupError = undefined;
        break;
      } catch (e) {
        lastSetupError = e;
        if (e instanceof SandboxError && (e.status === 404 || e.status === 410) && attempt === 0) {
          markSandboxSessionMissing({ userId: params.user.id, conversationId, turnId: params.turnId ?? null });
          continue;
        }
        throw e;
      }
    }
    if (lastSetupError) throw lastSetupError;

    // 2) WebSocket 连接 sandbox 服务的 RPC bridge
    const rpcUrl = sandboxAgentRpcUrl(cfg, sessionId);
    const connect = async (): Promise<WebSocket> => {
      let lastError: Error | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const sock = new WebSocket(rpcUrl, { headers: { Authorization: `Bearer ${cfg.token}` } });
          await new Promise<void>((resolve, reject) => {
            const onOpen = () => {
              cleanup();
              resolve();
            };
            const onError = (err: Error) => {
              cleanup();
              reject(err);
            };
            const cleanup = () => {
              sock.off("open", onOpen);
              sock.off("error", onError);
            };
            sock.once("open", onOpen);
            sock.once("error", onError);
          });
          return sock;
        } catch (e) {
          lastError = e as Error;
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
        }
      }
      throw lastError ?? new Error("无法连接 Pi worker WebSocket");
    };
    ws = await connect();
    ws.on("message", handleMessage);
    ws.on("close", (code, reason) => {
      if (finished || closing) return;
      failWorker(new Error(`Pi worker 连接关闭（${code}${reason?.length ? `: ${reason.toString()}` : ""}）`));
    });
    ws.on("error", (err) => {
      if (finished || closing) return;
      failWorker(err instanceof Error ? err : new Error(String(err)));
    });

    // 3) get_state 作为事件屏障：连接时 worker 里可能还有上一轮遗留的输出，
    //    收到 get_state 之前的事件全部丢弃，避免把旧 agent_settled 当成这一轮结束。
    stateCommandId = `abi_state_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const fixedState = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = stateCommandId!;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Pi worker 状态查询超时"));
      }, 30_000);
      pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        sendRaw({ type: "get_state", id });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e as Error);
      }
    });
    if (!fixedState.success) throw new Error(String(fixedState.error ?? "Pi worker 无法读取会话状态"));
    const stateData = (fixedState.data ?? {}) as { messageCount?: number; isStreaming?: boolean };
    if (stateData.isStreaming) {
      throw new Error("Pi worker 正在执行上一轮，请稍后重试");
    }
    const messageCount = Number(stateData.messageCount ?? 0);

    if (params.signal?.aborted) {
      aborted = true;
      emit({ type: "run_end", ok: false, aborted: true });
      return {
        text: "",
        model: `${llm.name}（${llm.model}）`,
        modelId: llm.model,
        toolTrace,
        toolDetail,
        durationMs: Date.now() - startedAt,
        aborted: true,
        executedDatasources: [],
      };
    }

    // 4) 发送 prompt。Pi 会话已存在上下文；只有会话为空时才把 ABI 历史摘要补进去
    //    （用于老会话迁移 / 进程重启后 Pi session 文件丢失的兜底）。
    const promptText =
      messageCount === 0 && params.history?.length ? withHistory(params.history, params.message) : params.message;

    abortListener = () => {
      aborted = true;
      try {
        sendRaw({ type: "abort", id: `abi_abort_${Date.now().toString(36)}` });
      } catch {
        /* 连接已断，等待 close/exit 处理 */
      }
    };
    if (params.signal) {
      if (params.signal.aborted) abortListener();
      else params.signal.addEventListener("abort", abortListener, { once: true });
    }

    const promptResponse = await request({ type: "prompt", message: promptText }, 60_000);
    if (!promptResponse.success) {
      if (!params.signal?.aborted) {
        throw new Error(String(promptResponse.error ?? "Pi worker 拒绝了 prompt"));
      }
    }

    if (!agentSettled) await settledPromise;
    if (fatal) throw fatal;
    if (!agentSettled) throw new Error("Pi worker 在本轮结束前断开");

    const produced = Boolean(lastAssistantText) || toolTrace.length > 0;
    if (llmError && !produced) throw new Error(`模型调用失败：${llmError}`);

    emit({ type: "run_end", ok: !aborted, aborted });
    return {
      text: lastAssistantText,
      model: `${llm.name}（${llm.model}）`,
      modelId: llm.model,
      toolTrace,
      toolDetail,
      durationMs: Date.now() - startedAt,
      aborted,
      executedDatasources: [...(running?.executedDatasources ?? [])].map((id) => ({ id })),
    };
  } catch (e) {
    const message = (e as Error)?.message ?? "Pi worker 运行失败";
    emit({ type: "error", message });
    throw e;
  } finally {
    finished = true;
    closing = true;
    if (abortListener && params.signal) params.signal.removeEventListener("abort", abortListener);
    try {
      ws?.close(1000);
    } catch {
      /* ignore */
    }
    // 让正在等待的 extension UI 任务收口；此时 Pi 已 settle/关闭，不会再有真实提问
    closeAskSession(askSession);
    closeProposalSession(proposalSession);
    for (const task of uiTasks) {
      try {
        await Promise.race([task, new Promise((r) => setTimeout(r, 250))]);
      } catch {
        /* ignore */
      }
    }
    if (marked) clearPiWorkerLive(marked);
  }
}
