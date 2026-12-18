/** 口径变化时交给 chart 模式的首条消息：带上可读的变更摘要，完整差异在详情抽屉 */
import type { DashboardChart, DefinitionChange } from "@/types/dashboard";

function clip(text: string, max: number): string {
  const s = (text || "").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function chartStaleUpdatePrompt(chart: DashboardChart, stale: DefinitionChange[]): string {
  const refs = new Map((chart.meta.definitionRefs ?? []).map((r) => [r.definitionId, r]));
  const shown = stale.slice(0, 3);
  const items = shown.map((c, i) => {
    const ref = refs.get(c.definitionId);
    const name = clip(c.name ?? ref?.name ?? c.key ?? c.definitionId, 40);
    const oldDefinition = clip(ref?.snapshot?.definition ?? "", 140);
    const currentDefinition = clip(c.currentDefinition ?? "", 140);
    return [
      `${i + 1}. 「${name}」建图 v${ref?.version || c.version || "未标注"} → 当前 v${c.currentVersion || "未标注"}`,
      `   建图时：${oldDefinition || "（未记录）"}`,
      `   当前：${currentDefinition || "（无当前定义）"}`,
    ].join("\n");
  });
  const more =
    stale.length > shown.length
      ? `\n另有 ${stale.length - shown.length} 项口径变更未展开；请打开图表详情的「依据的业务口径」查看完整差异，或用工具读取最新口径。`
      : "";
  return [
    "这张图表引用的业务口径已发生变化，请按当前口径评估并更新。",
    "",
    `变更（共 ${stale.length} 项）：`,
    ...items,
    ...(more ? [more] : []),
    "",
    "请先调用 get_chart 读取图表当前定义，并核对最新业务口径后再修改；如果某个变化不影响这张图，或无法确认业务规则，请说明理由，不要盲目改。需要更新时用 update_chart 保存新版本，不要固定到总览。",
  ].join("\n");
}
