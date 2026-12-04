"use client";

/**
 * 轮次 SSE 流的解析（**纯函数，不依赖 React**）
 *
 * 为什么单独拆出来：这里承载了「事件该贴到哪一轮」的判定，而它正是实测 bug 的现场
 * —— 第二轮之后界面一直停在「正在规划…」，刷新一次才全部出现。把 id 的推进逻辑
 * 从 `useConversationStream` 的闭包里挪出来，才能脱离浏览器直接测。
 *
 * 规则只有一条：**`turn_start` 到达时，本帧与之后所有帧都落到服务端的真 id 上**；
 * 在此之前（首轮）用的是本地占位 id。
 */
import type { TurnItem, TurnStreamEvent } from "./chat-types";

/**
 * 解析一段 SSE 文本（可能只是半帧：`flush` 为 true 表示流已结束，残留的尾帧也要处理）。
 *
 * - 心跳注释帧（`: ping`）没有 data 行，直接跳过
 * - 单帧 JSON 坏掉不影响后续帧
 *
 * 返回「尚未完整的尾部」：调用方把它留到下一个 chunk 前面再拼。
 */
export function drainFrames(buffer: string, flush = false): { events: TurnStreamEvent[]; rest: string } {
  const events: TurnStreamEvent[] = [];
  const frames = buffer.split("\n\n");
  // 未结束时最后一段是半帧；结束时它就是最后一帧
  if (flush) {
    for (const frame of frames) {
      const ev = parseFrame(frame);
      if (ev) events.push(ev);
    }
    return { events, rest: "" };
  }
  const rest = frames.pop() ?? "";
  for (const frame of frames) {
    const ev = parseFrame(frame);
    if (ev) events.push(ev);
  }
  return { events, rest };
}

function parseFrame(frame: string): TurnStreamEvent | null {
  const line = frame.split("\n").find((l) => l.startsWith("data:"));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(5).trim()) as TurnStreamEvent;
  } catch {
    /* 单帧解析失败不影响后续 */
    return null;
  }
}

/**
 * 一条流里的「当前轮次 id」。
 *
 * 首轮：`initial` 是本地占位 id（`pending_*`），`turn_start` 到达后换成服务端真 id；
 * 继续执行 / 接上已有轮次：`initial` 一开始就是真 id，`turn_start` 与之相同则什么都不变。
 */
export function createTurnCursor(initial: string) {
  let current = initial;
  /** 被真 id 替换掉的那个占位 id（本地可能还有一张卡挂着它） */
  let previous: string | null = null;
  return {
    get current() {
      return current;
    },
    /** 本帧要落到的 id；`turn_start` 先换再返回 */
    accept(ev: TurnStreamEvent): string {
      if (ev.type === "turn_start" && ev.turnId !== current) {
        previous = current;
        current = ev.turnId;
      }
      return current;
    },
    /** 这一轮在本地是否可能还以旧 id（占位 id）存在 */
    get previousId() {
      return previous;
    },
  };
}

/**
 * 把一个事件贴到 turns 上，返回新的 turns（**不可变更新，React setState 直接用**）。
 *
 * `id` 是本帧要落到的轮次；`aliases` 是「同一轮曾经用过的 id」（续接前是占位 id）。
 * 逐项 apply 的细节在 `useConversationStream`，这里只管「找哪几轮 + 换 id」。
 */
export function patchTurn(
  turns: TurnItem[],
  ids: (string | null | undefined)[],
  fn: (t: TurnItem) => TurnItem,
): TurnItem[] {
  const wanted = new Set(ids.filter((x): x is string => Boolean(x)));
  if (wanted.size === 0) return turns;
  let changed = false;
  const next = turns.map((t) => {
    if (!wanted.has(t.turnId)) return t;
    changed = true;
    return fn(t);
  });
  return changed ? next : turns;
}
