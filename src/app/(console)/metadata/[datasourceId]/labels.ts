/**
 * 字段配置页的展示名常量（召回命中维度 / 语义类型 / 语义角色 / 敏感级别）
 *
 * 抽出来供子组件引用；与 `types.ts` 一样只做搬运，不改任何取值。
 */

/** 召回命中维度 → 展示名（与 src/server/search/lexicon.ts 的 LexiconKind 对应） */
export const KIND_LABEL: Record<string, string> = {
  name: "字段名",
  tableName: "表名",
  displayName: "中文名",
  alias: "别名",
  keyword: "关键词",
  tag: "标签",
  comment: "注释",
};

export const SEMANTIC_LABEL: Record<string, string> = {
  measure: "度量",
  time: "时间",
  id: "标识",
  text: "文本",
  boolean: "布尔",
  unknown: "未识别",
};
export const ROLE_LABEL: Record<string, string> = { metric: "指标", dimension: "维度", none: "未归类" };
export const CLASS_LABEL: Record<string, string> = { none: "无", pii: "个人信息", sensitive: "敏感", financial: "财务" };
export const SENS: Record<string, { label: string; tone: string }> = {
  public: { label: "公开", tone: "badge-blue" },
  internal: { label: "内部", tone: "badge-slate" },
  confidential: { label: "机密", tone: "badge-amber" },
  restricted: { label: "受限", tone: "badge-red" },
};
