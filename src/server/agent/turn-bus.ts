/**
 * 一轮执行的事件总线（进程内）
 *
 * ## 为什么需要它
 *
 * 修复前，一轮的所有事件只能推给**发起它的那个 HTTP 连接**。于是：
 *   - 用户作答后，第二个请求（`/turn/answer`）想拿到后续进度，只能**重新执行一遍**这一轮
 *     —— 那会把 session 换掉、上下文丢掉（模型于是重复提问）；
 *   - 刷新页面后原连接断了，之后的事件无处可去，界面永远停在「正在规划」。
 *
 * 现在把事件发到这里，由它负责：
 *   - **顺序缓冲**：保留足够重建界面的事件，新订阅者先补历史再跟实时；
 *   - **多订阅者**：原来的连接、作答后的连接、刷新后的连接，都能各自拿到同一份事件；
 *   - **与执行解耦**：连接在不在都不影响这一轮继续跑（配合 app 侧 Pi worker 与 ask_user 状态机）。
 *
 * ## 为什么不缓冲流式文本增量
 *
 * `text` 事件是「一个字符一个字符」的增量，只对**正在看的人**有意义：
 * 补历史时重放它们只会让正文重复一遍。补历史靠的是 `assistant_message`
 * （整条助手消息），它已经包含最终文本。
 */
import type { TaskStreamEvent } from "./run-stream";

type Subscriber = (event: TaskStreamEvent) => void;
type EndListener = () => void;

type TurnBus = {
  turnId: string;
  /** 重建界面所需的事件（不含流式文本增量） */
  buffer: TaskStreamEvent[];
  subscribers: Set<Subscriber>;
  /** 轮次结束时通知订阅者收流（用回调而不是伪造一个事件，避免污染事件类型） */
  endListeners: Set<EndListener>;
  /** 已结束：不再接受发布，订阅者会被立即关闭 */
  ended: boolean;
};

const buses = new Map<string, TurnBus>();

/** 缓冲上限：正常一轮几百条以内；超了就丢最老的，避免长任务把内存吃光 */
const MAX_BUFFER = 2000;

/** 这些事件只对实时观看者有意义，不参与补历史 */
function isTransient(event: TaskStreamEvent): boolean {
  return event.type === "text";
}

/** 一轮开始时建立总线（重复调用会复用，避免丢掉已有订阅者） */
export function openTurnBus(turnId: string): TurnBus {
  const existing = buses.get(turnId);
  if (existing && !existing.ended) return existing;
  const bus: TurnBus = { turnId, buffer: [], subscribers: new Set(), endListeners: new Set(), ended: false };
  buses.set(turnId, bus);
  return bus;
}

/**
 * 发布一条事件。
 *
 * **无论有没有订阅者、原连接是否还活着，都要发布**：这一轮的执行不依赖连接，
 * 刷新页面后回来的订阅者要能看到中间发生过什么。
 */
export function publishTurnEvent(turnId: string, event: TaskStreamEvent): void {
  const bus = buses.get(turnId);
  if (!bus || bus.ended) return;

  if (!isTransient(event)) {
    bus.buffer.push(event);
    if (bus.buffer.length > MAX_BUFFER) bus.buffer.splice(0, bus.buffer.length - MAX_BUFFER);
  }

  for (const sub of bus.subscribers) {
    try {
      sub(event);
    } catch {
      /**
       * 单个订阅者写失败（连接已断）不能影响其它订阅者与本轮执行。
       *
       * 并且**就地移除**：写不进去通常意味着那条连接已经没了，
       * 留着它只会让之后每条事件都白白抛一次错。
       */
      bus.subscribers.delete(sub);
    }
  }
}

/**
 * 订阅一轮的事件：先补历史（按原顺序），再跟实时。
 *
 * 返回退订函数，调用方在连接结束时务必调用，否则订阅者集合会一直涨。
 */
export function subscribeTurn(turnId: string, sink: Subscriber, onEnd?: EndListener): () => void {
  const bus = buses.get(turnId);
  if (!bus) {
    // 没有总线 = 这一轮要么还没开始、要么早已结束：直接告诉调用方收流
    onEnd?.();
    return () => undefined;
  }

  // 补历史：让刚接上的界面立刻拥有与老连接一致的状态
  for (const event of bus.buffer) {
    try {
      sink(event);
    } catch {
      onEnd?.();
      return () => undefined;
    }
  }

  if (bus.ended) {
    onEnd?.();
    return () => undefined;
  }

  bus.subscribers.add(sink);
  if (onEnd) bus.endListeners.add(onEnd);
  return () => {
    bus.subscribers.delete(sink);
    if (onEnd) bus.endListeners.delete(onEnd);
  };
}

/** 这一轮是否还有活的总线（据此判断「能否挂上去看」） */
export function hasTurnBus(turnId: string): boolean {
  const bus = buses.get(turnId);
  return Boolean(bus && !bus.ended);
}

/**
 * 轮次结束：标记终结并通知所有订阅者。
 *
 * 不立刻删除 bus：可能还有连接在补历史（例如刚刷新就要看结果）。
 * 留给 `releaseTurnBus` 在连接收尾时清理。
 */
export function endTurnBus(turnId: string): void {
  const bus = buses.get(turnId);
  if (!bus) return;
  bus.ended = true;
  for (const onEnd of bus.endListeners) {
    try {
      onEnd();
    } catch {
      /* 连接已断 */
    }
  }
  bus.subscribers.clear();
  bus.endListeners.clear();
}

/** 彻底释放（连接都收尾之后） */
export function releaseTurnBus(turnId: string): void {
  const bus = buses.get(turnId);
  if (!bus) return;
  bus.subscribers.clear();
  bus.endListeners.clear();
  buses.delete(turnId);
}

/** 测试用：清空 */
export function resetTurnBuses(): void {
  buses.clear();
}
