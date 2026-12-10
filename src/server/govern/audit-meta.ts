/**
 * 治理写服务的公共契约：审计来源标记 + 可注入的数据库句柄 + 业务错误
 *
 * 设计文档：docs/ai-governance-design.md §5.1
 *
 * 两件事必须只有一份定义：
 *
 *   1. **审计来源（`AuditMeta`）**：表单修改、AI 提案应用、AI 提案回滚写的是同一张
 *      `audit_logs` 表，靠 `detail` 里的标记区分来源。如果每个服务各自拼一段字符串，
 *      一周之后就会出现 "source=aiproposal" / "AI提案" / "via=ai" 三种写法，
 *      验收标准 §5「能通过 source = "ai_proposal" 精确回溯到 proposalId」就无从谈起。
 *
 *   2. **数据库句柄（`DbHandle`）**：提案的 apply / revert 必须在**一个事务**里
 *      采集快照 + 应用变更 + 写审计（设计文档 §7.1）。事务里的写与事务外的写
 *      走的是完全相同的服务函数，所以这些函数接受可选句柄，默认用全局 `db`。
 */
import type { db as globalDb } from "@/server/db";

/**
 * 一次写操作的审计来源。
 *
 * `ui` 是前端表单（默认）；`ai_proposal` 是 AI 提案的 apply；`ai_revert` 是撤销。
 * 三者写进同一条 `detail`，格式固定为在业务说明后面追加
 * `· via=ai_proposal proposalId=prop_xxx`。
 */
export type AuditMeta = {
  source: "ui" | "ai_proposal" | "ai_revert";
  proposalId?: string;
};

/**
 * 可注入的 drizzle 句柄：全局 `db` 或事务对象 `tx`。
 *
 * 两个类型的方法签名一致（`tx` 是 `db` 的子类型用法），所以服务函数只要用
 * `select / insert / update / delete` 就能在事务内外复用。
 */
export type DbHandle = Pick<typeof globalDb, "select" | "insert" | "update" | "delete">;

/**
 * 治理写服务的业务错误。
 *
 * 带上 HTTP 语义的 status，路由层 `handle()` 会把它原样转成响应；
 * 工具层（`propose_governance`）则把 message 作为 `invalid_input` 交给模型自我修正。
 */
export class GovernError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GovernError";
  }
}

/**
 * 把来源标记拼进审计 detail。
 *
 * `source = "ui"` 时**不加**任何后缀：表单修改是常态，给常态加噪音会让审计变难读，
 * 也让历史记录的格式与现在不一致。
 */
export function auditDetail(detail: string, meta?: AuditMeta): string {
  if (!meta || meta.source === "ui") return detail;
  const via = meta.proposalId ? `${meta.source} proposalId=${meta.proposalId}` : meta.source;
  return detail ? `${detail} · via=${via}` : `via=${via}`;
}
