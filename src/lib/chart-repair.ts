/** 运行失败时交给 chart 模式的首条消息：把当前错误带给 Agent，让它改定义而不是猜 */
export function chartRepairPrompt(error: string): string {
  const message = (error || "").trim().slice(0, 700);
  return [
    "这张图表在运行时失败，请根据下面的错误信息修复它。",
    "",
    `错误信息：${message || "（没有错误文本）"}`,
    "",
    "修复要求：",
    "- 保持这张图的用途和业务口径不变，优先修正 SQL、筛选表达式或图表编码；",
    "- 用 update_chart 保存新版本，不要固定到总览；",
    "- 如果是权限、数据源不可用等无法通过改定义解决的问题，请明确说明，不要编造可用的字段或表。",
  ].join("\n");
}
