/**
 * 执行失败后的重试判定。
 *
 * 不是所有失败都值得重试：模型写错了字段名 / 方言函数，把错误丢回去它能改对；
 * 但连接超时、源库不可用、权限不足，重试只会让用户多等一轮。
 *
 * 这一层只做**纯判定**，不碰数据库、不调模型，便于单测。
 */

export type RetryVerdict = {
  retry: boolean;
  /** 给模型看的一句话归因（拼进重试提示词） */
  hint?: string;
  /** 判定理由，进轨迹 */
  reason: string;
};

/**
 * 可修复的错误特征：都是「SQL 写错了」这一类，模型看到错误能自我修正。
 * 维度一：标识符 / 语法 / 类型
 */
const FIXABLE = [
  // ClickHouse
  /\bunknown (identifier|column|expression|table function)\b/i,
  /\bmissing columns?\b/i,
  /\bno such column\b/i,
  /\bdoesn't exist\b/i,
  /\bmissing (closing|parenthesis)\b/i,
  /\bsyntax error\b/i,
  /\billegal type\b/i,
  // ClickHouse 类型兼容：UNION / 多分支合并时数值类型不一致，
  // 通常加 toFloat64() / CAST 即可，模型完全能修
  /\bno supertype for types\b/i,
  /\bno lossless conversion\b/i,
  /\bno common type\b/i,
  /\bcannot be cast\b/i,
  /\barguments? of function\b/i,
  /\bnumber of arguments doesn't match\b/i,
  /\bcannot (parse|convert)\b/i,
  // MySQL
  /\bunknown column\b/i,
  /\byou have an error in your sql syntax\b/i,
  /\bincorrect (date|datetime|value)\b/i,
  // PostgreSQL
  /\bcolumn "[^"]*" does not exist\b/i,
  /\brelation "[^"]*" does not exist\b/i,
  /\bfunction "[^"]*" does not exist\b/i,
  /\boperator does not exist\b/i,
  /\bmissing FROM-clause entry\b/i,
  // SQLite
  /\bno such (column|table|function)\b/i,
  /\bnear "\S+": syntax error\b/i,
];

/** 不可修复：重试无意义，甚至有害 */
const UNFIXABLE = [
  /\btimeout\b/i,
  /\btimed out\b/i,
  // 注意：\b 是 ASCII 词边界，中文两侧不算边界（"查询超时" 用 \b 匹配不到），
  // 所以中文关键词不能加 \b。
  /查询超时/,
  /超时/,
  /\bconnection\b.*\b(refused|reset|lost|closed)\b/i,
  /\bECONNREFUSED\b/i,
  /\bETIMEDOUT\b/i,
  /\baccess denied\b/i,
  /\bpermission denied\b/i,
  /\bnot enough privileges\b/i,
  /\bmemory limit\b/i,
  /\btoo many active queries\b/i,
];

/** 判定一次执行失败是否值得重试 */
export function shouldRetryExecution(errorMessage: string, attempt: number, maxAttempts = 2): RetryVerdict {
  const msg = errorMessage ?? "";

  if (attempt >= maxAttempts) {
    return { retry: false, reason: `已达最大重试次数（${maxAttempts}）` };
  }
  if (UNFIXABLE.some((re) => re.test(msg))) {
    return { retry: false, reason: "不是 SQL 写错导致的失败（超时/连接/权限），重试无意义" };
  }
  if (FIXABLE.some((re) => re.test(msg))) {
    return {
      retry: true,
      reason: "疑似 SQL 写错（字段名/语法/类型），可以让模型纠正",
      hint: buildHint(msg),
    };
  }
  // 认不出来的错误：默认重试一次，因为数据库报错种类繁多，
  // 宁可多试一次也不要让用户面对一个可能一行就能修好的失败。
  return {
    retry: true,
    reason: "未识别的错误类型，尝试让模型自行纠正",
    hint: buildHint(msg),
  };
}

function buildHint(error: string): string {
  return [
    "上一条 SQL 执行失败了，数据库返回的错误是：",
    `「${error.slice(0, 500)}」`,
    "",
    "请据此修正 SQL 后重新给出完整结果：",
    "- 只使用候选表里真实存在的字段名，不要臆造；",
    "- 注意方言差异（日期函数、标识符引号、聚合函数名）；",
    "- 如果错误提示字段不存在，检查是否把中文别名当成了字段名；",
    "- 不要重复上一次错误的写法。",
  ].join("\n");
}
