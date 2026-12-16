/**
 * 轮次对话消息的落库与恢复（慢路径）
 *
 * 与 `turn-session.ts` 的关系：
 *   - 快路径：进程内缓存 session，`ask_user` 作答直接唤醒同一个 `prompt()`，**不重开会话**
 *   - 慢路径：每次工具往返把 `session.messages` 存进 `turns.agent_messages`；
 *     进程重启（内存里的等待已随进程消失）后，用这些消息重建一个等价的 session
 *
 * **为什么必须存消息原文而不是 trace**：
 *   trace 是给人看的轨迹（预览被截断到 500 字）。恢复模型上下文要的是
 *   `AssistantMessage(toolCall)` + `ToolResultMessage` 这种原始结构 —— 尤其是
 *   `ask_user` 的作答，它只以 toolResult 形式存在。少了它，模型就会
 *   「不记得用户已经答过」，于是重复提问（这正是修复前的实际 bug）。
 *
 * 恢复方式遵循 Pi 文档：`SessionManager` 是模型上下文的权威来源，
 * 要通过**构造 session 时传入 entries** 来恢复，而不是事后改 `state.messages`。
 */
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { turns } from "@/server/db/schema";

/** 复用的消息类型（Pi 的 `Message` 是可 JSON 序列化的普通对象） */
export type PersistedMessage = Record<string, unknown> & { role: string };

/**
 * 把消息序列化成可存库的 JSON。
 *
 * 只保留模型上下文需要的形状（role / content / timestamp 及工具调用相关字段），
 * 因此直接用 JSON.stringify —— 消息里没有循环引用，也没有二进制内容（图片是 base64 字符串）。
 * 大字段（工具结果）在这里不截断：截断会让模型看到与真实结果不一致的历史。
 */
export function serializeMessages(messages: readonly unknown[]): string {
  const plain = messages.filter(isPersistable);
  try {
    return JSON.stringify(plain);
  } catch {
    // 理论上不会发生；真发生了也不能让「存历史」失败拖垮主流程
    return "[]";
  }
}

/** 反序列化；坏数据一律当空，不抛 */
export function deserializeMessages(raw: string | null | undefined): PersistedMessage[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPersistable);
  } catch {
    return [];
  }
}

/**
 * 只保留 LLM 消息（user / assistant / toolResult / system）。
 *
 * Pi 允许宿主往 transcript 里放自定义消息（`CustomAgentMessages`），ABI 没有用，
 * 但 `convertToLlm` 阶段会把无法转换的过滤掉 —— 这里提前做，避免存进去一堆无用的东西。
 */
function isPersistable(m: unknown): m is PersistedMessage {
  if (!m || typeof m !== "object") return false;
  const role = (m as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult" || role === "system";
}

/** 把这一轮的模型对话存进 `turns.agent_messages`（每次工具往返调用） */
export async function saveTurnMessages(turnId: string, messages: readonly unknown[]): Promise<void> {
  const payload = serializeMessages(messages);
  // 空消息不覆盖已有内容：宁可留着上一版，也不要因为一次空快照把上下文清空
  if (payload === "[]") return;
  await db.update(turns).set({ agentMessages: payload }).where(eq(turns.id, turnId));
}

/** 读回这一轮的模型对话 */
export async function loadTurnMessages(turnId: string): Promise<PersistedMessage[]> {
  const [row] = await db.select({ agentMessages: turns.agentMessages }).from(turns).where(eq(turns.id, turnId)).limit(1);
  return deserializeMessages(row?.agentMessages);
}

/**
 * 用已存的消息构造一个可恢复上下文的 `SessionManager`。
 *
 * entries 的形状遵循 Pi 的会话文件格式：
 *   header(type="session") → 每条消息一个 { type:"message", id, parentId, timestamp, message }
 * `parentId` 串成一条链，`buildContextEntries()` 会沿叶子回溯出完整上下文。
 *
 * 空的 messages 返回一个全新的 inMemory manager（等价于「从零开始」）。
 */
export function buildSessionManagerFromMessages(cwd: string, messages: readonly PersistedMessage[]): SessionManager {
  if (messages.length === 0) return SessionManager.inMemory(cwd);

  const now = new Date().toISOString();
  const entries: FileEntry[] = [
    {
      type: "session",
      version: 1,
      id: `restored_${Date.now().toString(36)}`,
      timestamp: now,
      cwd,
    },
  ];

  let parentId: string | null = null;
  messages.forEach((message, i) => {
    const id = `m${i + 1}`;
    entries.push({
      type: "message",
      id,
      parentId,
      timestamp: now,
      message: message as never,
    });
    parentId = id;
  });

  return SessionManager.inMemory(cwd, undefined, entries);
}
