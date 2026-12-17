/**
 * 哪些轮次由沙箱内 Pi worker 执行且当前仍在进程内。
 *
 * `/turn/answer` 用它判断「作答后是否需要接管执行」：旧 runtime 看内存里的
 * AgentSession，新 runtime 没有 AgentSession，但同样有一个仍在等待的 RPC worker。
 * 没有它，用户回答 ask_user 后接口会误以为进程重启过，走旧的 resume 路径。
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
