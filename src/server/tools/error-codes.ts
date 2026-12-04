/**
 * 执行失败的分类码
 *
 * 与 `retry.ts` 的分工：
 *   - `retry.ts` 回答「要不要让模型再试一次」（布尔）
 *   - 这里回答「**这是什么错**」（给模型看的稳定码）
 *
 * 模型的修复提示是按码写的，所以码必须**稳定且可枚举** —— 不能直接把数据库原文当码，
 * 那既没法在 prompt 里分支，也没法做监控统计（设计文档里 `error_code` 列的初衷）。
 */

export type ErrorCode =
  | "SYNTAX_ERROR"
  | "UNKNOWN_COLUMN"
  | "UNKNOWN_TABLE"
  | "TYPE_MISMATCH"
  | "TIMEOUT"
  | "PERMISSION_DENIED"
  | "RESOURCE_LIMIT"
  | "CONNECTION_ERROR"
  | "CACHE_EXPIRED"
  | "TRUNCATED_SOURCE"
  | "MASKED_KEY_JOIN"
  | "CROSS_SOURCE_REF"
  | "SELF_REF_BLOCKED"
  | "EXPLAIN_FAILED"
  | "UNKNOWN_ERROR";

export type RankedError = {
  code: ErrorCode;
  message: string;
  /** 默认可修复性；调用方仍可用 retry.ts 二次判定 */
  verdict: "FIXABLE" | "UNFIXABLE";
  /** 一句话归因，拼进 hints */
  hint: string;
};

/**
 * 按错误文本归类。
 *
 * 顺序有讲究：**不可修复的放前面**。例如 PG 的 `column "x" does not exist` 既像语法错
 * 也可能是权限问题（RLS 下看不到列），但只要它同时带 `permission denied` 就必须判成后者。
 */
export function rankError(message: string): RankedError {
  const m = message ?? "";

  /**
   * 结果工作区相关的业务错误：这些不是「SQL 写错了」，
   * 而是「引用的中间结果有问题」，重试同一写法没有意义。
   */
  if (/\bCACHE_EXPIRED\b|缓存已过期|结果已过期/.test(m)) {
    return { code: "CACHE_EXPIRED", message: m, verdict: "FIXABLE", hint: "上游结果已过期，先按 expiredRun.inputSql 重跑上一步" };
  }
  if (/\bTRUNCATED_SOURCE\b/.test(m)) {
    return { code: "TRUNCATED_SOURCE", message: m, verdict: "UNFIXABLE", hint: "中间结果只存了前 maxRows 行，全量计算请回原物理库" };
  }
  if (/\bMASKED_KEY_JOIN\b/.test(m)) {
    return { code: "MASKED_KEY_JOIN", message: m, verdict: "FIXABLE", hint: "脱敏列不能作为关联键或分组键，换一个非脱敏键" };
  }
  if (/\bCROSS_SOURCE_REF\b/.test(m)) {
    return { code: "CROSS_SOURCE_REF", message: m, verdict: "UNFIXABLE", hint: "对中间结果做计算时必须用 datasourceId='workspace'" };
  }

  if (/permission denied|not enough privileges|access denied|ACCESS_DENIED|只读事务|read-only transaction/i.test(m)) {
    return { code: "PERMISSION_DENIED", message: m, verdict: "UNFIXABLE", hint: "当前账号或数据范围不允许该操作" };
  }
  if (/timeout|timed out|超时|TIMEOUT_EXCEEDED|canceling statement due to statement timeout/i.test(m)) {
    return { code: "TIMEOUT", message: m, verdict: "UNFIXABLE", hint: "查询超时：缩小范围或调整写法后重试" };
  }
  if (/memory limit|MEMORY_LIMIT_EXCEEDED|too many (active queries|parts)|out of memory/i.test(m)) {
    return { code: "RESOURCE_LIMIT", message: m, verdict: "UNFIXABLE", hint: "资源受限：缩小范围后重试" };
  }
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|connection .* (refused|reset|lost|closed)|connection is closed/i.test(m)) {
    return { code: "CONNECTION_ERROR", message: m, verdict: "UNFIXABLE", hint: "数据源连接异常" };
  }

  if (/syntax error|near "\S+": syntax error|missing (closing|parenthesis)|you have an error in your sql syntax/i.test(m)) {
    return { code: "SYNTAX_ERROR", message: m, verdict: "FIXABLE", hint: "SQL 语法错误，检查方言写法与括号引号" };
  }
  if (/unknown column|column "[^"]*" does not exist|no such column|missing columns?|unknown identifier/i.test(m)) {
    return { code: "UNKNOWN_COLUMN", message: m, verdict: "FIXABLE", hint: "字段不存在：用 get_table_detail 核对列名" };
  }
  if (/relation "[^"]*" does not exist|table .* doesn't exist|unknown table|no such table|missing FROM-clause entry/i.test(m)) {
    return { code: "UNKNOWN_TABLE", message: m, verdict: "FIXABLE", hint: "表不存在或未授权：检查表名与授权范围" };
  }
  if (/cannot (be )?cast|no supertype|no lossless conversion|no common type|operator does not exist|illegal type|incorrect (date|datetime|value)/i.test(m)) {
    return { code: "TYPE_MISMATCH", message: m, verdict: "FIXABLE", hint: "类型不匹配：显式 CAST 后再比较或合并" };
  }

  return { code: "UNKNOWN_ERROR", message: m, verdict: "FIXABLE", hint: "未识别的错误，请检查 SQL 后重试" };
}
