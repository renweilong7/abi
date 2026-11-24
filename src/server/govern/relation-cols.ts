/**
 * 关联关系的列配对工具。
 *
 * 存储格式：left_column / right_column 都是 JSON 字符串数组，按**下标一一配对**：
 *   ["order_id","tenant_id"]  ↔  ["order_id","tenant_id"]
 * 生成的条件：a.order_id = b.order_id AND a.tenant_id = b.tenant_id
 *
 * 兼容：老数据（迁移前）存的是裸列名字符串，parsePairs 会自动包成单元素数组。
 * 所有读写关联关系列的地方都必须走这里，不要直接 JSON.parse。
 */

/** 解析一端的列数组，容忍历史单值格式 */
export function parseCols(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const s = raw.trim();
  if (!s) return [];
  if (s.startsWith("[")) {
    try {
      const v = JSON.parse(s);
      if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean);
    } catch {
      // 落到下面的单值分支
    }
  }
  // 历史格式：裸列名
  return [s];
}

export const serializeCols = (cols: string[]): string => JSON.stringify(cols);

/** 展示用：a.x + b.z → a.x, b.z */
export function formatCols(cols: string[]): string {
  return cols.join(" + ");
}

/** 两条关系是否是同一条边（含反向）。顺序敏感：下标配对，所以要逐位比较 */
export function sameEdge(
  a: { leftTableId: string; leftCols: string[]; rightTableId: string; rightCols: string[] },
  b: { leftTableId: string; leftCols: string[]; rightTableId: string; rightCols: string[] },
): boolean {
  const eq = (x: string[], y: string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
  const forward = a.leftTableId === b.leftTableId && a.rightTableId === b.rightTableId && eq(a.leftCols, b.leftCols) && eq(a.rightCols, b.rightCols);
  const backward = a.leftTableId === b.rightTableId && a.rightTableId === b.leftTableId && eq(a.leftCols, b.rightCols) && eq(a.rightCols, b.leftCols);
  return forward || backward;
}

/** 校验两端列配对：数量相等、无重复、无空值 */
export function validatePairs(leftCols: string[], rightCols: string[]): string | null {
  if (leftCols.length === 0 || rightCols.length === 0) return "请至少选择一列";
  if (leftCols.length !== rightCols.length) return "两端的关联列数量必须相等";
  if (new Set(leftCols).size !== leftCols.length) return "左表关联列有重复";
  if (new Set(rightCols).size !== rightCols.length) return "右表关联列有重复";
  return null;
}

/** 生成 JOIN 条件：a.x = b.y AND a.z = b.w */
export function joinCondition(
  leftTable: string,
  leftCols: string[],
  rightTable: string,
  rightCols: string[],
): string {
  return leftCols.map((c, i) => `${leftTable}.${c} = ${rightTable}.${rightCols[i]}`).join(" AND ");
}
