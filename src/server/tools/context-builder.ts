/**
 * 工具上下文的构造。
 *
 * 两个入口共用同一份构造逻辑：
 *   - MCP Server（外部 Agent 经 /api/mcp 接入）
 *   - ABI 内置 Agent（/api/conversations/turn → runTask）
 * 评测脚本也直接复用本模块。
 *
 * 这里不做鉴权：调用方已经拿到了 SessionUser（MCP 走 Bearer token，内置走会话 Cookie），
 * 本模块只负责「把用户变成可用的工具上下文」。
 */
import { db } from "@/server/db";
import { datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { getDriver } from "@/server/connectors/pool";
import { loadGrantsFor, loadScopeRows, buildAccessPlan } from "@/server/policy/access";
import type { AccessPlan } from "@/server/policy/access";
import type { SessionUser } from "@/server/auth";
import { logAudit } from "@/server/audit";
import type { ToolAuditEntry, ToolContext } from "./context";

export type BuildContextOptions = {
  origin: ToolContext["origin"];
  conversationId?: string | null;
  /** 轮次 ID（= turns.id）：台账用它把同一句提问跑过的多次查询归到一起 */
  turnId?: string | null;
  /** 当前轮次的用户原始输入（图表 provenance） */
  question?: string | null;
  clientInfo?: { name?: string; version?: string } | null;
  /** 凭证信息（PAT 名称 / 末 4 位），写进审计便于定位是哪个令牌在调用 */
  credential?: { kind: "pat" | "session" | "agent"; patName?: string; patLast4?: string } | null;
  /** 覆盖审计落库行为（评测时通常关掉，避免污染真实审计日志） */
  enableAudit?: boolean;
  /**
   * 每次工具调用完成的回调（**观测用，不参与任何判定**）。
   *
   * 内置 Agent 用它收口「这一轮实际在哪些库上执行过」：提问前不再选库，
   * 轮次里用到了哪些库只能在跑的过程中记下来（见 `TaskEvidence.datasources`）。
   * 放在这里而不是各工具里，是因为「哪一个工具真的碰了哪个库」只有执行层知道。
   */
  onToolAudit?: (entry: ToolAuditEntry) => void;
};

export async function buildToolContext(user: SessionUser, opts: BuildContextOptions): Promise<ToolContext> {
  /**
   * 一次请求内缓存 grant 与 scope：
   * 同一轮对话里工具会被连续调用十几次，每次重新查授权表是纯浪费。
   */
  const grantsPromise = loadGrantsFor(user);
  const scopeRowsPromise = loadScopeRows();
  const planCache = new Map<string, AccessPlan>();
  const driverCache = new Map<string, Awaited<ReturnType<typeof getDriver>>>();

  const accessPlan = async (datasourceId: string): Promise<AccessPlan> => {
    const cached = planCache.get(datasourceId);
    if (cached) return cached;
    const [grants, scopeRows, dsRow] = await Promise.all([
      grantsPromise,
      scopeRowsPromise,
      db.select().from(datasources).where(eq(datasources.id, datasourceId)).limit(1),
    ]);
    const plan = buildAccessPlan(grants, datasourceId, scopeRows, user.isAdmin, dsRow[0]?.defaultScopeId ?? null);
    planCache.set(datasourceId, plan);
    return plan;
  };

  const driver = async (datasourceId: string) => {
    const cached = driverCache.get(datasourceId);
    if (cached) return cached;
    const resolved = await getDriver(datasourceId);
    driverCache.set(datasourceId, resolved);
    return resolved;
  };

  const audit = (entry: ToolAuditEntry) => {
    try {
      opts.onToolAudit?.(entry);
    } catch {
      // 观测回调失败不能影响工具执行
    }
    if (opts.enableAudit === false) return;
    void logAudit({
      userId: user.id,
      actorName: user.name,
      action: `mcp.${entry.tool}`,
      targetType: "tool",
      targetId: entry.datasourceId ?? "",
      detail: JSON.stringify({
        origin: opts.origin,
        client: opts.clientInfo ?? null,
        credential: opts.credential ?? null,
        input: entry.input,
        status: entry.status,
        summary: entry.summary,
        durationMs: entry.durationMs,
        executedSql: entry.executedSql,
        error: entry.error,
      }).slice(0, 8000),
    }).catch(() => {
      // 审计失败不能影响业务；但要在服务端日志留痕
      console.error("[tools/audit] 写审计失败", entry.tool, entry.summary);
    });
  };

  // 预热 scope 表查询，减少首个工具的等待（失败不影响主流程）
  scopeRowsPromise.catch(() => undefined);

  /**
   * 观测标签（写进 query_runs.scope_key）：
   * MCP 外部调用看令牌末 4 位、内置 Agent 看对话 id，都没有就用用户 id。
   * 只用于事后排查「同一条令牌并发跑了几套分析」，**不参与访问判定**。
   */
  const scopeKey =
    opts.credential?.kind === "pat" && opts.credential.patLast4
      ? `pat:${opts.credential.patLast4}`
      : opts.conversationId
        ? `conv:${opts.conversationId}`
        : `user:${user.id}`;

  return {
    user,
    origin: opts.origin,
    conversationId: opts.conversationId ?? null,
    turnId: opts.turnId ?? null,
    question: opts.question ?? null,
    clientInfo: opts.clientInfo ?? null,
    scopeKey,
    accessPlan,
    driver,
    audit,
  };
}
