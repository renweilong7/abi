/**
 * 工具层共用的权限判定。
 *
 * 与 semantic/retrieve.ts 里的实现保持**同一口径**：表级看 grant，列级看 columnRules
 * （deny 不可见 / mask 脱敏）。这里抽出来是因为多个工具（T2/T3/T7）都要用，
 * 各处自己拼正则很容易出现「检索时看得到、详情时看不到」的不一致。
 */
import type { ColumnRule, RowRule } from "@/server/db/schema";
import type { EffectiveScope } from "@/server/policy/scope";

/** 该表在该数据源上的列规则是否命中（table 支持 * 与 schema.table） */
export function columnRuleAction(
  rules: ColumnRule[],
  datasourceId: string,
  tableName: string,
  schemaName: string,
  columnName: string,
): "mask" | "deny" | null {
  const target = columnName.toLowerCase();
  let hit: "mask" | "deny" | null = null;
  for (const r of rules) {
    if (r.datasourceId !== datasourceId) continue;
    if (r.column.toLowerCase() !== target) continue;
    const t = r.table.toLowerCase();
    const matches = t === "*" || t === tableName.toLowerCase() || t === `${schemaName}.${tableName}`.toLowerCase();
    if (!matches) continue;
    // deny 优先：同一条列上既有 mask 又有 deny 时按 deny 处理
    if (r.action === "deny") return "deny";
    hit = "mask";
  }
  return hit;
}

/** 该数据源上生效的全部列规则 / 行规则 */
export function flatRules(scope: EffectiveScope): { columnRules: ColumnRule[]; rowRules: RowRule[] } {
  return {
    columnRules: scope.scopes.flatMap((s) => s.columnRules),
    rowRules: scope.scopes.flatMap((s) => s.rowRules),
  };
}

/**
 * 该列是否已被某条行级规则约束（用于 T7 值探测：被行级过滤的列做值域探测没有意义，
 * 且会泄露「哪些取值存在」）。
 */
export function rowRuleCoversColumn(
  rules: RowRule[],
  datasourceId: string,
  tableName: string,
  columnName: string,
): boolean {
  const target = columnName.toLowerCase();
  return rules.some(
    (r) =>
      r.datasourceId === datasourceId &&
      r.column.toLowerCase() === target &&
      (r.table === "*" || r.table.toLowerCase() === tableName.toLowerCase()),
  );
}
