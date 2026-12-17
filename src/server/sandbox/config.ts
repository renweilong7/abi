/**
 * 代码沙箱配置
 *
 * 沙箱是**独立服务**（见 sandbox/）：ABI 只通过 `ABI_SANDBOX_URL` + 共享 token 调用它。
 * 两项任一缺失时整体禁用：内置 Agent 不会看到沙箱工具，问数/治理照常工作。
 *
 * 所有限制都从环境变量读取，前端不提供配置入口 —— 代码执行是基础设施能力，
 * 不该由业务用户在页面上临时开关。
 */

export type SandboxConfig = {
  /** 沙箱服务根地址（不带尾部斜杠） */
  url: string;
  /** 共享 token：ABI 与沙箱服务都要配置同一个值 */
  token: string;
  /** 沙箱会话空闲多久后被回收（秒） */
  sessionTtlSeconds: number;
  /** 单次 Python 执行的默认超时（ms） */
  execTimeoutMs: number;
  /** 单次 Python 执行允许的最大超时（ms） */
  maxExecTimeoutMs: number;
  /** 送入沙箱的 CSV 上限（字节） */
  maxInputBytes: number;
  /** 产物落库 / 下载上限（字节） */
  maxArtifactBytes: number;
};

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 当前配置；未配置时返回 null（调用方据此关闭沙箱能力） */
export function getSandboxConfig(): SandboxConfig | null {
  const url = (process.env.ABI_SANDBOX_URL ?? "").trim().replace(/\/+$/, "");
  const token = (process.env.ABI_SANDBOX_TOKEN ?? "").trim();
  if (!url || !token) return null;

  const execTimeoutMs = envInt("ABI_SANDBOX_EXEC_TIMEOUT_MS", 30_000);
  const maxExecTimeoutMs = Math.max(execTimeoutMs, envInt("ABI_SANDBOX_MAX_EXEC_TIMEOUT_MS", 120_000));

  return {
    url,
    token,
    sessionTtlSeconds: envInt("ABI_SANDBOX_SESSION_TTL_SECONDS", 30 * 60),
    execTimeoutMs,
    maxExecTimeoutMs,
    maxInputBytes: envInt("ABI_SANDBOX_MAX_INPUT_BYTES", 128 * 1024 * 1024),
    maxArtifactBytes: envInt("ABI_ARTIFACT_MAX_BYTES", 25 * 1024 * 1024),
  };
}

export function isSandboxConfigured(): boolean {
  return getSandboxConfig() !== null;
}
