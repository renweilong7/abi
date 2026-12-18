/**
 * 看板查询的服务端并发闸门。
 *
 * 数据源连接池默认 max=4；如果看板把连接占满，问数/治理的交互查询会被饿死。
 * 这里按「用户」和「数据源」各设一道上限，超出的请求排队，超时返回 503。
 * 只在缓存未命中、真正要打源库时获取槽位。
 */
import { ChartError } from "./errors";

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const MAX_PER_USER = envNumber("ABI_DASHBOARD_MAX_PER_USER", 3);
const MAX_PER_DATASOURCE = envNumber("ABI_DASHBOARD_MAX_PER_DATASOURCE", 2);
const QUEUE_TIMEOUT_MS = envNumber("ABI_DASHBOARD_QUEUE_TIMEOUT_MS", 10_000);
const MAX_QUEUE = envNumber("ABI_DASHBOARD_MAX_QUEUE", 200);

type Waiter = {
  userKey: string;
  sourceKey: string;
  resolve: (release: () => void) => void;
  reject: (e: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
};

type State = {
  users: Map<string, number>;
  sources: Map<string, number>;
  queue: Waiter[];
};

const globalForLimiter = globalThis as unknown as { __abiDashboardLimiter?: State };

function state(): State {
  if (!globalForLimiter.__abiDashboardLimiter) {
    globalForLimiter.__abiDashboardLimiter = { users: new Map(), sources: new Map(), queue: [] };
  }
  return globalForLimiter.__abiDashboardLimiter;
}

function canRun(s: State, w: Waiter): boolean {
  return (s.users.get(w.userKey) ?? 0) < MAX_PER_USER && (s.sources.get(w.sourceKey) ?? 0) < MAX_PER_DATASOURCE;
}

function pump(s: State): void {
  // 全局 FIFO 中找第一个当前可运行的请求；不用按 key 分队列（那样会制造队头阻塞）
  for (let i = 0; i < s.queue.length; ) {
    const w = s.queue[i]!;
    if (!canRun(s, w)) {
      i++;
      continue;
    }
    s.queue.splice(i, 1);
    s.users.set(w.userKey, (s.users.get(w.userKey) ?? 0) + 1);
    s.sources.set(w.sourceKey, (s.sources.get(w.sourceKey) ?? 0) + 1);
    clearTimeout(w.timer);
    w.settled = true;
    let released = false;
    w.resolve(() => {
      if (released) return;
      released = true;
      s.users.set(w.userKey, Math.max(0, (s.users.get(w.userKey) ?? 1) - 1));
      s.sources.set(w.sourceKey, Math.max(0, (s.sources.get(w.sourceKey) ?? 1) - 1));
      pump(s);
    });
    // 槽位已释放，继续尝试填充下一个
  }
}

function busy(): ChartError {
  return new ChartError("看板查询繁忙，请稍后重试", "busy", ["同时查询的图表太多，或数据源繁忙"]);
}

export function acquireChartSlot(params: { userId: string; datasourceId: string }): Promise<() => void> {
  const s = state();
  if (s.queue.length >= MAX_QUEUE) return Promise.reject(busy());
  return new Promise((resolve, reject) => {
    const userKey = `u:${params.userId}`;
    const sourceKey = `d:${params.datasourceId}`;
    const waiter: Waiter = {
      userKey,
      sourceKey,
      resolve,
      reject,
      timer: setTimeout(() => {
        const i = s.queue.indexOf(waiter);
        if (i >= 0) s.queue.splice(i, 1);
        if (!waiter.settled) {
          waiter.settled = true;
          reject(busy());
        }
      }, QUEUE_TIMEOUT_MS),
      settled: false,
    };
    (waiter.timer as { unref?: () => void }).unref?.();
    s.queue.push(waiter);
    pump(s);
  });
}
