/**
 * 轮次会话缓存（进程内快路径）
 *
 * 解决的问题：`ask_user` 要求「同一个 session 里挂起 → 用户作答 → 继续」。
 * 早期实现让 `runAgent` 在作答后**重建** session 并重发原问题，导致用户的回答
 * 根本没有进入模型上下文（模型会再问一遍）——那是语义错误，不是实现瑕疵。
 *
 * 现在的机制（已用假 provider 实测验证）：
 *   - `ask_user` 的工具 Promise 挂着时，`session.prompt()` **不会返回**、`session.isIdle === false`
 *   - 用户作答 → resolve 那个 Promise → 同一个 `prompt()` 继续跑，模型在
 *     `toolResult` 里看到答案，**不会重开会话**
 *
 * 所以「续跑」根本不需要第二个 HTTP 请求去重建 session：第一轮请求的 SSE 流一直开着，
 * 作答只是唤醒等待中的工具调用。`/api/conversations/turn/answer` 因此只做两件事：
 *   1. 唤醒挂着的 `ask_user`（`submitAnswer`）
 *   2. 把这一轮**已有的** SSE 输出接给新连接（重连场景），而不是重新执行
 *
 * 慢路径（跨进程恢复）见 `turn-session-store.ts`：轮次的消息会随工具往返落库，
 * 进程重启后用 `SessionManager.inMemory(cwd, options, entries)` 重建。
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";

export type CachedSession = {
  turnId: string;
  session: AgentSession;
  /** 这一轮开始执行的时间（用于回收长时间不动的僵尸会话） */
  startedAt: number;
  /** 最近一次活动时间（每次工具往返刷新） */
  touchedAt: number;
};

/** turnId → 进行中的 session（一轮同一时刻只应有一个） */
const live = new Map<string, CachedSession>();

/** 登记一轮的 session；若该 turn 已有活的 session，先把它交还给调用方处理 */
export function registerLiveSession(turnId: string, session: AgentSession): CachedSession {
  const entry: CachedSession = { turnId, session, startedAt: Date.now(), touchedAt: Date.now() };
  live.set(turnId, entry);
  return entry;
}

/** 取一轮的 session（重连 / 续跑时用） */
export function getLiveSession(turnId: string): CachedSession | undefined {
  return live.get(turnId);
}

/** 刷新活动时间：每次工具往返调用，避免长任务被误判为僵尸 */
export function touchLiveSession(turnId: string): void {
  const e = live.get(turnId);
  if (e) e.touchedAt = Date.now();
}

/**
 * 释放一轮的 session 并 `dispose()`。
 *
 * 只有**归属于这个 session 对象**的释放才会真正 dispose：调用方可能在
 * 一轮刚被新一轮替换之后才走到 finally，此时不能把别人的 session 关掉。
 */
export function releaseLiveSession(turnId: string, session?: AgentSession): void {
  const entry = live.get(turnId);
  if (!entry) {
    // 没登记过（例如构造失败）但调用方给了对象：仍然要释放，避免泄漏
    if (session) disposeQuietly(session);
    return;
  }
  if (session && entry.session !== session) return; // 已被更新的 session 顶替
  live.delete(turnId);
  disposeQuietly(entry.session);
}

/** 该 turn 是否仍有一个活着的 session（判断「这一轮还在进程里跑」） */
export function hasLiveSession(turnId: string): boolean {
  return live.has(turnId);
}

/** 测试用：清空登记（会 dispose 所有 session） */
export function resetLiveSessions(): void {
  for (const e of live.values()) disposeQuietly(e.session);
  live.clear();
}

function disposeQuietly(session: AgentSession): void {
  try {
    session.dispose();
  } catch {
    /* dispose 失败不应影响调用方 */
  }
}
