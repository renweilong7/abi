/**
 * 沙箱服务 HTTP 客户端
 *
 * 只做协议层：Bearer 鉴权、JSON 编解码、超时与错误归一。会话生命周期在
 * session.ts，数据/产物编排在各自的服务里。
 */
import type { SandboxConfig } from "./config";

export class SandboxError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "SandboxError";
  }
}

export type SandboxSessionInfo = {
  id: string;
  expiresAt: number;
  /** 服务端确认的持久工作区 key（同一 key 会重新挂上同一个卷） */
  workspaceKey?: string;
};

export type SandboxFile = {
  path: string;
  size: number;
};

export type SandboxExecResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated: boolean;
  durationMs: number;
  files: SandboxFile[];
};

type RequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** 带超时 + 外部取消的 fetch；返回原始 Response，错误交给调用方归一 */
async function sandboxFetch(
  cfg: SandboxConfig,
  path: string,
  init: RequestInit,
  opts: RequestOptions = {},
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("沙箱请求超时")), opts.timeoutMs ?? 30_000);
  const onAbort = () => ctrl.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort(opts.signal.reason);
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await fetch(`${cfg.url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        ...(init.headers ?? {}),
      },
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

async function throwIfError(res: Response): Promise<void> {
  if (res.ok) return;
  const text = await res.text().catch(() => "");
  let message = text || `沙箱服务返回 ${res.status}`;
  try {
    const parsed = JSON.parse(text) as { detail?: unknown; error?: unknown };
    const value = parsed.detail ?? parsed.error;
    if (typeof value === "string") message = value;
    else if (value) message = JSON.stringify(value);
  } catch {
    /* 非 JSON 错误体，保留原文 */
  }
  throw new SandboxError(message.slice(0, 1000), res.status);
}

async function parseJson<T>(res: Response): Promise<T> {
  await throwIfError(res);
  try {
    return (await res.json()) as T;
  } catch {
    throw new SandboxError("沙箱服务返回了无法解析的 JSON", 502);
  }
}

function wrapNetworkError(e: unknown): never {
  if (e instanceof SandboxError) throw e;
  const err = e as Error;
  if (err?.name === "AbortError" || /aborted|timeout|Timeout/i.test(err?.message ?? "")) {
    throw new SandboxError("沙箱请求超时或已取消", 504);
  }
  throw new SandboxError(`无法连接沙箱服务：${err?.message ?? "未知错误"}`, 502);
}

export async function createSandboxSession(
  cfg: SandboxConfig,
  workspaceKey: string,
  opts: RequestOptions = {},
): Promise<SandboxSessionInfo> {
  try {
    const res = await sandboxFetch(
      cfg,
      "/v1/sessions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceKey }),
      },
      { ...opts, timeoutMs: 30_000 },
    );
    return await parseJson<SandboxSessionInfo>(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

export async function runSandboxPython(
  cfg: SandboxConfig,
  sessionId: string,
  code: string,
  timeoutMs: number,
  opts: RequestOptions = {},
): Promise<SandboxExecResult> {
  try {
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}/python`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, timeoutMs }),
      },
      { ...opts, timeoutMs: Math.min(cfg.maxExecTimeoutMs, Math.max(1000, timeoutMs)) + 20_000 },
    );
    return await parseJson<SandboxExecResult>(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

export type UploadBody = ReadableStream<Uint8Array> | Uint8Array | Buffer;

export async function uploadSandboxFile(
  cfg: SandboxConfig,
  sessionId: string,
  path: string,
  body: UploadBody,
  opts: RequestOptions = {},
): Promise<{ bytes: number }> {
  try {
    const isStream = typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
    const qs = new URLSearchParams({ path });
    const init: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: body as unknown as BodyInit,
      ...(isStream ? { duplex: "half" as const } : {}),
    };
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}/files?${qs.toString()}`,
      init,
      { ...opts, timeoutMs: opts.timeoutMs ?? 180_000 },
    );
    return await parseJson<{ bytes: number }>(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

export async function downloadSandboxFile(
  cfg: SandboxConfig,
  sessionId: string,
  path: string,
  maxBytes: number,
  opts: RequestOptions = {},
): Promise<Buffer> {
  try {
    const qs = new URLSearchParams({ path, maxBytes: String(maxBytes) });
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}/files?${qs.toString()}`,
      { method: "GET" },
      { ...opts, timeoutMs: opts.timeoutMs ?? 60_000 },
    );
    await throwIfError(res);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new SandboxError(`产物超过大小上限（${maxBytes} 字节）`, 413);
    }
    return buf;
  } catch (e) {
    wrapNetworkError(e);
  }
}

export async function listSandboxFiles(
  cfg: SandboxConfig,
  sessionId: string,
  opts: RequestOptions = {},
): Promise<SandboxFile[]> {
  try {
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}/files/list`,
      { method: "GET" },
      { ...opts, timeoutMs: 30_000 },
    );
    const data = await parseJson<{ files?: SandboxFile[] }>(res);
    return Array.isArray(data.files) ? data.files : [];
  } catch (e) {
    wrapNetworkError(e);
  }
}

export async function deleteSandboxSession(
  cfg: SandboxConfig,
  sessionId: string,
  opts: RequestOptions = {},
): Promise<void> {
  try {
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
      { ...opts, timeoutMs: 30_000 },
    );
    await throwIfError(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

/** 删除一个会话的持久工作区（先拆容器，再删卷） */
export async function deleteSandboxWorkspace(
  cfg: SandboxConfig,
  workspaceKey: string,
  opts: RequestOptions = {},
): Promise<void> {
  try {
    const res = await sandboxFetch(
      cfg,
      `/v1/workspaces/${encodeURIComponent(workspaceKey)}`,
      { method: "DELETE" },
      { ...opts, timeoutMs: 60_000 },
    );
    await throwIfError(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

/* ------------------------------------------------------------------ Pi Agent worker */

export type SandboxAgentStartResult = {
  status: "started" | "running";
  execId: string;
  fingerprint?: string | null;
};

/** 启动 / 复用会话内的 Pi RPC worker */
export async function startSandboxAgent(
  cfg: SandboxConfig,
  sessionId: string,
  body: {
    command: string[];
    env?: Record<string, string>;
    fingerprint?: string;
  },
  opts: RequestOptions = {},
): Promise<SandboxAgentStartResult> {
  try {
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}/agent/start`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      { ...opts, timeoutMs: 60_000 },
    );
    return await parseJson<SandboxAgentStartResult>(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

/** 写入 Pi agent-dir 配置（SYSTEM.md / mcp.json / models.json 等） */
export async function putSandboxAgentConfig(
  cfg: SandboxConfig,
  sessionId: string,
  files: Record<string, string>,
  opts: RequestOptions = {},
): Promise<void> {
  try {
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}/agent/config`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files }),
      },
      { ...opts, timeoutMs: 120_000 },
    );
    await throwIfError(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

export async function stopSandboxAgent(
  cfg: SandboxConfig,
  sessionId: string,
  opts: RequestOptions = {},
): Promise<void> {
  try {
    const res = await sandboxFetch(
      cfg,
      `/v1/sessions/${encodeURIComponent(sessionId)}/agent`,
      { method: "DELETE" },
      { ...opts, timeoutMs: 30_000 },
    );
    await throwIfError(res);
  } catch (e) {
    wrapNetworkError(e);
  }
}

/** 沙箱服务内部 Agent RPC 的 WebSocket 地址（Bearer 头由调用方设置） */
export function sandboxAgentRpcUrl(cfg: SandboxConfig, sessionId: string): string {
  const wsBase = cfg.url.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  return `${wsBase}/v1/sessions/${encodeURIComponent(sessionId)}/agent/rpc`;
}
