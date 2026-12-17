/**
 * 沙箱会话登记（进程内）+ 持久工作区 key
 *
 * 一个**会话**对应沙箱服务里的一个隔离容器和一份按 `workspaceKey` 持久化的
 * Docker 卷（挂到 `/workspace`）。ABI 侧按 `用户 + 会话` 复用同一个沙箱：
 *   - 同一个 ABI 进程内，后续追问复用同一个容器 / 工作区；
 *   - 容器被空闲 TTL 回收、沙箱服务重启或 ABI 进程重启后，重新建容器时会用
 *     同一个 `workspaceKey`，沙箱服务会把该会话的旧卷重新挂上，脚本与中间结果仍在。
 *
 * 容器只是计算资源；工作区的生命周期跟会话走。容器映射仍放在进程内存里，
 * 丢失了就按 workspaceKey 重新挂卷，不需要把 container/session id 落库。
 */
import { createHash } from "node:crypto";
import { SandboxError, createSandboxSession, deleteSandboxSession, deleteSandboxWorkspace } from "./client";
import { getSandboxConfig } from "./config";

export type SandboxScope = {
  userId: string;
  conversationId?: string | null;
  turnId?: string | null;
};

type Entry = {
  sessionId: string;
  createdAt: number;
  lastUsed: number;
  creating?: Promise<string>;
};

const globalForSandbox = globalThis as unknown as {
  __abiSandboxSessions?: Map<string, Entry>;
};

function sessions(): Map<string, Entry> {
  if (!globalForSandbox.__abiSandboxSessions) globalForSandbox.__abiSandboxSessions = new Map();
  return globalForSandbox.__abiSandboxSessions;
}

/** 本地会话登记键：同一用户同一会话共用一个沙箱；没有 conversationId 时按轮次隔离 */
export function sandboxSessionKey(scope: SandboxScope): string {
  const group = scope.conversationId ? `c:${scope.conversationId}` : scope.turnId ? `t:${scope.turnId}` : "adhoc";
  return `${scope.userId}\u0000${group}`;
}

/**
 * 持久工作区 key：由 `用户 + 会话` 稳定派生，ABI 重启后仍能重新找到同一个卷。
 *
 * 用哈希而不是直接拼用户 / 会话 id：volume 名会出现在 Docker 侧，哈希避免把
 * 账号或会话 id 写进基础设施对象名；碰撞概率可忽略。只传给沙箱服务，不暴露给模型。
 */
export function sandboxWorkspaceKey(scope: SandboxScope): string {
  const group = scope.conversationId ? `c:${scope.conversationId}` : scope.turnId ? `t:${scope.turnId}` : "adhoc";
  return createHash("sha256").update(`${scope.userId}\u0000${group}`).digest("hex").slice(0, 32);
}

/** 丢弃本地登记（不保证已经通知沙箱服务） */
export function forgetSandboxSession(scope: SandboxScope): void {
  sessions().delete(sandboxSessionKey(scope));
}

/**
 * 只销毁容器，清掉本地登记；**保留持久工作区卷**。
 *
 * 用于用户点停止、或本地登记过期后重建容器：工作区里的脚本/中间结果不应因为
 * 一次取消或容器回收而丢失。容器下次会被重新挂回同一个卷。
 */
export async function destroySandboxContainer(scope: SandboxScope): Promise<void> {
  const key = sandboxSessionKey(scope);
  const entry = sessions().get(key);
  sessions().delete(key);
  const cfg = getSandboxConfig();
  if (!cfg || !entry) return;
  await deleteSandboxSession(cfg, entry.sessionId).catch(() => undefined);
}

/** 删除会话的持久工作区（先拆容器，再删卷）；用于删除会话 */
export async function destroySandboxWorkspace(scope: SandboxScope): Promise<void> {
  const key = sandboxSessionKey(scope);
  const entry = sessions().get(key);
  sessions().delete(key);
  const cfg = getSandboxConfig();
  if (!cfg) return;
  await deleteSandboxWorkspace(cfg, sandboxWorkspaceKey(scope)).catch(async () => {
    // 新接口失败时至少尝试拆掉容器；工作区卷留给服务端 / 运维清理
    if (entry) await deleteSandboxSession(cfg, entry.sessionId).catch(() => undefined);
  });
}

/**
 * 取当前作用域的沙箱会话；没有就懒创建。
 *
 * 同一作用域的并发工具调用通过 `creating` 去重，避免一次创建两个容器。
 * 创建请求带稳定的 workspaceKey：如果沙箱服务里还有这个工作区的容器，服务端会
 * 直接复用；容器已回收但卷还在，则新建容器并挂回同一个卷。
 */
export async function getSandboxSessionId(scope: SandboxScope, signal?: AbortSignal): Promise<string> {
  const cfg = getSandboxConfig();
  if (!cfg) throw new SandboxError("代码沙箱未配置（需要 ABI_SANDBOX_URL 与 ABI_SANDBOX_TOKEN）", 503);

  const key = sandboxSessionKey(scope);
  const map = sessions();
  const now = Date.now();
  const ttlMs = cfg.sessionTtlSeconds * 1000;
  const workspaceKey = sandboxWorkspaceKey(scope);

  const existing = map.get(key);
  if (existing) {
    if (existing.creating) return existing.creating;
    if (now - existing.lastUsed <= ttlMs) {
      existing.lastUsed = now;
      return existing.sessionId;
    }
    // 本地认为容器已过期：清掉登记并销毁容器，但工作区卷保留
    map.delete(key);
    void deleteSandboxSession(cfg, existing.sessionId).catch(() => undefined);
  }

  const entry: Entry = {
    sessionId: "",
    createdAt: now,
    lastUsed: now,
  };
  entry.creating = createSandboxSession(cfg, workspaceKey, { signal })
    .then((info) => {
      entry.sessionId = info.id;
      entry.createdAt = Date.now();
      entry.lastUsed = Date.now();
      entry.creating = undefined;
      return info.id;
    })
    .catch((e) => {
      // 创建失败：不要留下一个空会话占位
      if (map.get(key) === entry) map.delete(key);
      throw e;
    });
  map.set(key, entry);
  return entry.creating;
}

/**
 * 调沙箱前拿到会话 ID；会话不存在时清掉本地登记，下一次调用会按同一 workspaceKey
 * 重新建容器并挂回原来的工作区卷。
 */
export async function requireSandboxSessionId(scope: SandboxScope, signal?: AbortSignal): Promise<string> {
  try {
    return await getSandboxSessionId(scope, signal);
  } catch (e) {
    throw normalizeSandboxError(e);
  }
}

/**
 * 执行一次需要会话的沙箱操作；若容器已经不存在（404/410），清掉本地登记后
 * 按同一 workspaceKey 重建容器并重试**一次**。
 *
 * 持久工作区卷让这个重试是安全的：容器没了但 `/workspace` 里的文件还在；
 * 404 表示请求根本没有落到容器上，不会把代码执行两次。
 */
export async function withSandboxSessionRecovery<T>(
  scope: SandboxScope,
  fn: (sessionId: string) => Promise<T>,
): Promise<T> {
  const first = await requireSandboxSessionId(scope);
  try {
    return await fn(first);
  } catch (e) {
    if (e instanceof SandboxError && (e.status === 404 || e.status === 410)) {
      markSandboxSessionMissing(scope);
      const second = await requireSandboxSessionId(scope);
      return await fn(second);
    }
    throw e;
  }
}

export function normalizeSandboxError(e: unknown): SandboxError {
  if (e instanceof SandboxError) {
    if (e.status === 404 || e.status === 410) {
      return new SandboxError("沙箱容器已过期或不可用，请重试；持久工作区会保留。", e.status);
    }
    return e;
  }
  return new SandboxError((e as Error)?.message ?? "沙箱调用失败", 502);
}

export function markSandboxSessionMissing(scope: SandboxScope): void {
  forgetSandboxSession(scope);
}
