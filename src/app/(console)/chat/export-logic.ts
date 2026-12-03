/**
 * 导出交付卡 · 纯函数
 *
 * 抽出来的原因与 `asset-logic.ts` 一样：这里的判定是**展示层的安全逻辑**。
 * 导出是「数据离开平台」的动作，界面上把「聚合汇总」写成「全量明细」、
 * 把「至少 1000 行」写成「共 1000 行」，用户就会拿着一份错口径的数据去对账。
 * 判断错了比 UI 丑严重得多，所以放在这里脱离 React 直接测。
 */
import type { TaskExport } from "./chat-types";

/**
 * 行数口径：**永远把「下限」说出来**。
 *
 * `knownRows` 来自 execute_sql 的探针（只存了前 1000 行），导出时才按全量重跑，
 * 所以被截断过的结果只能说「至少 N 行」。前端不能自己把数字说圆 —— 那正是
 * 工具契约里反复强调「不要把 knownRows 说成共 N 行」的地方。
 */
export function rowsLabel(exp: Pick<TaskExport, "knownRows" | "truncatedByProbe">): string {
  // `Math.max(0, NaN)` 仍然是 NaN —— 历史会话回放时字段可能缺失，必须显式兜住
  const raw = exp.knownRows;
  const n = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  return exp.truncatedByProbe ? `至少 ${n.toLocaleString("zh-CN")} 行` : `${n.toLocaleString("zh-CN")} 行`;
}

/** 口径标签：聚合口径的文件**不能**被当成逐行明细 */
export function isAggregated(exp: Pick<TaskExport, "aggregated">): boolean {
  return exp.aggregated === true;
}

/**
 * 下载地址只接受**站内相对路径**。
 *
 * 与 `run-stream.toTaskExport` 是同一道闸口，客户端再校验一次的理由：
 * 历史会话是从库里回放的，回放内容不一定经过当次的 absorb。
 * `//evil.com` 这种协议相对地址会被浏览器当成外站，必须挡掉。
 */
export function safeDownloadHref(url: string): string | null {
  const u = (url ?? "").trim();
  if (!u.startsWith("/") || u.startsWith("//")) return null;
  return u;
}

/** 文件名里不该出现的控制字符（会破坏下载行为之外的展示） */
export function displayFilename(exp: Pick<TaskExport, "filename" | "runId">): string {
  const name = (exp.filename ?? "").trim();
  if (name) return name.replace(/[\u0000-\u001f\u007f]/g, "");
  return `${exp.runId}.csv`;
}

/**
 * 提示列表：去重后合并主注意事项与脱敏说明。
 *
 * 为什么去重：`warnings` 来自工具，`maskedColumns` 是结构化字段，
 * 两者可能说的是同一件事（「列 X 已脱敏」），并排出现两遍会让用户以为是两条不同的限制。
 */
export function exportNotes(exp: Pick<TaskExport, "warnings" | "maskedColumns" | "maxRows">): string[] {
  // 回放数据的字段可能缺失或类型不对：一律按空处理，不让展示层抛错
  const raw = Array.isArray(exp.warnings) ? exp.warnings : [];
  const notes = raw.filter((w) => typeof w === "string" && w.trim().length > 0);
  const masked = Array.isArray(exp.maskedColumns) ? exp.maskedColumns.filter((c) => typeof c === "string" && c) : [];
  if (masked.length > 0) {
    const note = `列 ${masked.join("、")} 已按数据范围脱敏，文件里同样是 ******`;
    if (!notes.some((n) => n.includes("脱敏"))) notes.push(note);
  }
  return [...new Set(notes)];
}
