/**
 * 两阶段问数的「第二阶段」：在已经拉宽的宽表 w 上做自由计算。
 *
 * 安全边界：这一阶段的 SQL 只允许引用 w，不允许碰任何原始表。
 * 这样即使模型写出了复杂的窗口函数/子查询，也无法绕过第一阶段的关联与权限约束。
 */
import type { Dialect } from "@/server/connectors";
import { referencedTables } from "@/server/policy/scope";

export type Stage2Check = { ok: true } | { ok: false; reason: string };

/**
 * 校验第二阶段的 SQL 是否只引用了宽表 w。
 *
 * 允许：任意复杂度的查询 —— 子查询、窗口函数、CTE、CASE WHEN、多聚合比值都不限制。
 * 拦截：引用除 w 以外的任何原始表（包括藏在子查询里的）。
 *
 * 难点是 referencedTables 会把 FROM/JOIN 后面的标识符都当成表名，其中包括
 * 第二阶段自己定义的 CTE（WITH agg AS ... FROM agg）。所以要先收集本层声明的 CTE 名，
 * 把它们从「非法表」里排除；同时 w 不能被第二阶段重定义，否则就能用同名覆盖掉宽表。
 */
export function checkStage2Sql(sql: string): Stage2Check {
  const bare = sql.replace(/`[^`]*`|'(?:[^']|'')*'/g, " ");
  // 本层声明的 CTE：`WITH a AS (...), b AS (...)` 以及每个嵌套子查询里的 WITH
  // 不能只匹配 WITH 后面的第一个，否则 `WITH a AS (...), b AS (...)` 里的 b 会被当成原始表
  const declared = new Set<string>();
  const cteRe = /(\bwith\s+(?:recursive\s+)?|,\s*)([A-Za-z_][\w$]*)\s+as\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = cteRe.exec(bare))) declared.add(m[2].toLowerCase());

  if (declared.has("w")) {
    return { ok: false, reason: "第二阶段不能重新定义宽表名 w" };
  }

  const tables = referencedTables(sql);
  const outside = tables.filter((t) => {
    const key = t.toLowerCase();
    if (key === "w") return false;
    // 自己声明的 CTE（含 schema. 前缀形式）都合法
    const tail = key.split(".").pop() ?? key;
    return !declared.has(tail);
  });
  if (outside.length > 0) {
    return {
      ok: false,
      reason: `第二阶段只能查询宽表 w，不能直接引用原始表：${outside.join("、")}`,
    };
  }
  return { ok: true };
}

/** 把第一阶段生成的 CTE 与第二阶段的查询拼成真正执行的语句 */
export function composeFinalSql(cteSql: string, stage2Sql: string): string {
  const body = stage2Sql.trim().replace(/^```(?:sql)?/i, "").replace(/```$/, "").trim().replace(/;$/, "");
  // 第二阶段如果自己又写了 WITH，要拼在宽表 CTE 后面而不是覆盖它
  if (/^with\b/i.test(body)) {
    return `${cteSql.replace(/\s*\)\s*$/, "")},\n${body.replace(/^with\b/i, "").trim()}`;
  }
  return `${cteSql}\n${body}`;
}

/** 宽表的列清单 → 给模型看的 schema 文本 */
export function wideSchemaText(
  columns: { alias: string; tableId: string; column: string }[],
  tableNameOf: (id: string) => string,
): string {
  return columns.map((c) => `- \`${c.alias}\`（来自 ${tableNameOf(c.tableId)}.${c.column}）`).join("\n");
}

export type Stage2Spec = {
  sql: string;
  title?: string;
  explanation?: string;
  chart?: string;
  xField?: string;
  yFields?: string[];
};

export { type Dialect };
