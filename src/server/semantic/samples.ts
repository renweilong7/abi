/**
 * 示例问题生成：结合已认证指标与业务术语，让新用户在无历史数据时也能“一键试问”。
 */
export function pickSampleQuestions(metricNames: string[], terms: string[]): { q: string; tag: string }[] {
  const month = metricNames.find((n) => /销售额|收入|GMV|营收/.test(n)) ?? metricNames[0] ?? "订单量";
  const countMetric = metricNames.find((n) => /订单量|订单数|单量|数量/.test(n)) ?? metricNames[1] ?? "订单量";
  const ratioMetric = metricNames.find((n) => /客单价|平均|率/.test(n));
  const out: { q: string; tag: string }[] = [
    { q: `近 12 个月${month}的月度趋势`, tag: "趋势" },
    { q: `按大区对比${month}，并标出排名前 3`, tag: "对比" },
    { q: `各销售渠道的${countMetric}占比`, tag: "占比" },
    { q: "近 30 天每天的销售额与前一天环比", tag: "环比" },
  ];
  if (ratioMetric) out.push({ q: `${ratioMetric}按客户等级的比较`, tag: "口径" });
  if (termNames(terms)) out.push({ q: "哪些商品的销售额最高？列出前 10", tag: "排名" });
  return out.slice(0, 6);
}

function termNames(terms: string[]): boolean {
  return terms.some((t) => /商品|客户|区域/.test(t));
}
