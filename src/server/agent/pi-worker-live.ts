/**
 * 哪些轮次由沙箱内 Pi worker 执行且当前仍在进程内。
 *
 * `/turn/answer` 用它确认：作答被等待中的 Pi worker 接收后，本轮仍在执行。
 * 旧 app 内 SDK 的会话缓存与 resume 路径已删除，这里只需要标记 Pi worker 的活跃轮次。
 */
const globalForPi = globalThis as unknown as { __abiPiWorkerLive?: Set<string> };

function live(): Set<string> {
  if (!globalForPi.__abiPiWorkerLive) globalForPi.__abiPiWorkerLive = new Set();
  return globalForPi.__abiPiWorkerLive;
}

export function markPiWorkerLive(turnId: string): void {
  live().add(turnId);
}

export function clearPiWorkerLive(turnId: string): void {
  live().delete(turnId);
}

export function isPiWorkerLive(turnId: string): boolean {
  return live().has(turnId);
}
