/**
 * 看板单卡结果的进程内 TTL 缓存 + 单飞。
 *
 * 缓存 key 由调用方拼好（图表版本 + 筛选后的 SQL + 查看者权限指纹等），
 * 这里不关心语义，只保证：
 *   - 命中时返回副本（调用方会往 meta 里塞口径变更检查，不能污染缓存）
 *   - 同 key 并发只执行一次
 *   - TTL 过期、容量上限淘汰
 */
import type { ChartDataResponse } from "@/types/dashboard";

const TTL_MS = (() => {
  const n = Number(process.env.ABI_DASHBOARD_CACHE_TTL_MS ?? 60_000);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
})();
const MAX_ENTRIES = 400;

type Entry = { expiresAt: number; data: ChartDataResponse };
type Store = {
  data: Map<string, Entry>;
  inflight: Map<string, Promise<ChartDataResponse>>;
  /** 主动健康检查更新后递增，使进行中的旧查询不再写回缓存 */
  epoch: number;
};

const globalForCache = globalThis as unknown as { __abiDashboardCache?: Store };

function store(): Store {
  if (!globalForCache.__abiDashboardCache) {
    globalForCache.__abiDashboardCache = { data: new Map(), inflight: new Map(), epoch: 0 };
  }
  return globalForCache.__abiDashboardCache;
}

function clone(data: ChartDataResponse): ChartDataResponse {
  return structuredClone(data);
}

function evict(s: Store, now: number): void {
  for (const [key, entry] of s.data) {
    if (entry.expiresAt <= now) s.data.delete(key);
  }
  while (s.data.size > MAX_ENTRIES) {
    const first = s.data.keys().next();
    if (first.done) break;
    s.data.delete(first.value);
  }
}

/** 清空看板数据缓存（扫描导致图表定义失效时调用） */
export function clearChartDataCache(): void {
  const s = store();
  s.data.clear();
  s.epoch++;
}

export async function cachedChartData(
  key: string,
  loader: () => Promise<ChartDataResponse>,
  opts: { refresh?: boolean } = {},
): Promise<{ data: ChartDataResponse; cached: boolean }> {
  const s = store();
  const now = Date.now();

  if (!opts.refresh) {
    const hit = s.data.get(key);
    if (hit && hit.expiresAt > now) {
      // Map 的插入顺序当 LRU：命中的重新放到末尾
      s.data.delete(key);
      s.data.set(key, hit);
      return { data: clone(hit.data), cached: true };
    }
    if (hit) s.data.delete(key);
  }

  const inflightKey = `${key}:${s.epoch}`;
  const running = s.inflight.get(inflightKey);
  if (running) {
    const data = await running;
    return { data: clone(data), cached: true };
  }

  const epoch = s.epoch;
  const p = (async () => {
    const data = await loader();
    if (s.epoch === epoch) {
      s.data.set(key, { data: clone(data), expiresAt: Date.now() + TTL_MS });
      evict(s, Date.now());
    }
    return data;
  })();
  s.inflight.set(inflightKey, p);
  try {
    const data = await p;
    return { data: clone(data), cached: false };
  } finally {
    s.inflight.delete(inflightKey);
  }
}
