/**
 * 数据范围（Row / Column Level Security）
 *
 * 用户在问数或预览数据时：
 *   1. 行级：把 scope 中的 RowRule 编译成 WHERE 条件注入到最终 SQL
 *   2. 列级：mask → 用占位符替换引用；deny → 引用直接报错
 * 所有改写都发生在 SQL 执行前，且对用户可见（右侧“权限信息”面板会展示生效范围）。
 */
import type { RowRule, ColumnRule } from "@/server/db/schema";
import type { Dialect } from "@/server/connectors";
import { parseJson } from "@/lib/utils";
import { qualifyColumn } from "@/server/connectors";

export type EffectiveScope = {
  roles: string[];
  scopes: { id: string; name: string; rowRules: RowRule[]; columnRules: ColumnRule[] }[];
};

export type AppliedFilters = {
  column: string;
  operator: RowRule["operator"];
  values: string[];
  scopeName: string;
};

export type AppliedMasks = { column: string; action: "mask" | "deny"; scopeName: string };

const MASK_LITERAL: Record<Dialect, string> = {
  clickhouse: "'******'",
  mysql: "'******'",
  postgres: "'******'",
  sqlite: "'******'",
};

function literal(dialect: Dialect, value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** 从 SQL 文本中粗略识别涉及的表（FROM / JOIN 后的标识符） */
export function referencedTables(sql: string): string[] {
  const names = new Set<string>();
  const re = /\b(?:from|join)\s+((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*))?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) {
    const raw = m[1].replace(/["`\[\]]/g, "").replace(/\s+/g, "");
    names.add(raw);
    const parts = raw.split(".");
    names.add(parts[parts.length - 1]);
  }
  return Array.from(names);
}

function ruleMatchesTable(ruleTable: string, tables: string[]): boolean {
  if (ruleTable === "*") return true;
  const t = ruleTable.toLowerCase();
  return tables.some((x) => {
    const xl = x.toLowerCase();
    return xl === t || xl.endsWith("." + t);
  });
}

export type RewriteResult = {
  sql: string;
  filters: AppliedFilters[];
  masks: AppliedMasks[];
  blocked: string[];
};

/** 对最终 SQL 应用行级过滤（只处理最外层 WHERE / LIMIT，不做子查询级改写） */
export function applyRowRules(dialect: Dialect, sql: string, scope: EffectiveScope, datasourceId: string): RewriteResult {
  const tables = referencedTables(sql);
  const filters: AppliedFilters[] = [];
  const masks: AppliedMasks[] = [];
  const blocked: string[] = [];

  // ---- 列级：deny 优先
  for (const s of scope.scopes) {
    for (const r of s.columnRules) {
      if (r.datasourceId !== datasourceId) continue;
      if (!ruleMatchesTable(r.table, tables)) continue;
      const colRe = new RegExp(`(?<![\\w."\`])((?:[\\w"]+\\.)?)"?\`?${escapeRe(r.column)}"?\`?(?![\\w"])`, "gi");
      if (!colRe.test(sql)) continue;
      if (r.action === "deny") {
        blocked.push(`${r.column}（${s.name}）`);
      } else {
        masks.push({ column: r.column, action: "mask", scopeName: s.name });
      }
    }
  }

  // ---- 行级：同一个列的多个规则先取并集，再与其他列取交集
  const byColumn = new Map<string, { rule: RowRule; scopeName: string }[]>();
  for (const s of scope.scopes) {
    for (const r of s.rowRules) {
      if (r.datasourceId !== datasourceId) continue;
      if (!ruleMatchesTable(r.table, tables)) continue;
      const colRe = new RegExp(`(?<![\\w."\`])((?:[\\w"]+\\.)?)"?\`?${escapeRe(r.column)}"?\`?(?![\\w"])`, "i");
      if (!colRe.test(sql)) continue;
      const key = r.column.toLowerCase();
      if (!byColumn.has(key)) byColumn.set(key, []);
      byColumn.get(key)!.push({ rule: r, scopeName: s.name });
    }
  }

  const whereParts: string[] = [];
  for (const [, group] of byColumn) {
    const orParts: string[] = [];
    for (const { rule, scopeName } of group) {
      const alias = findAlias(sql, rule.column);
      const col = qualifyColumn(rule.column, alias);
      let expr: string;
      if (rule.operator === "eq") {
        expr = `${col} = ${literal(dialect, rule.values[0] ?? "")}`;
        filters.push({ column: col, operator: "eq", values: [rule.values[0] ?? ""], scopeName });
      } else if (rule.operator === "like") {
        expr = `${col} LIKE ${literal(dialect, rule.values[0] ?? "")}`;
        filters.push({ column: col, operator: "like", values: [rule.values[0] ?? ""], scopeName });
      } else {
        // 值为空表示「不限制」（例如管理员角色共享同一规则集时不加过滤）
        if (rule.values.length === 0) continue;
        const list = rule.values.map((v) => literal(dialect, v)).join(", ");
        expr = rule.operator === "in" ? `${col} IN (${list})` : `${col} NOT IN (${list})`;
        filters.push({ column: col, operator: rule.operator, values: rule.values, scopeName });
      }
      orParts.push(expr);
    }
    if (orParts.length === 1) whereParts.push(orParts[0]);
    else if (orParts.length > 1) whereParts.push(`(${orParts.join(" OR ")})`);
  }

  let out = sql;
  if (whereParts.length > 0) {
    out = injectWhere(out, whereParts.join(" AND "));
  }
  if (masks.length > 0) {
    for (const m of masks) {
      const colRe = new RegExp(`(?<![\\w."\`])"?(?:[\\w"]+\\.)?"?${escapeRe(m.column)}"?(?![\\w"])`, "gi");
      let count = 0;
      out = out.replace(colRe, (match, offset: number) => {
        // 只遮蔽 SELECT 列清单中的第一次引用；WHERE / GROUP BY 中的过滤列保持原样
        const before = out.slice(0, offset);
        if (/\b(?:where|group\s+by|having|order\s+by)\b/i.test(stripStrings(before))) return match;
        if (count++ > 0) return match;
        return `${MASK_LITERAL[dialect]} AS "${m.column}"`;
      });
    }
  }
  return { sql: out, filters, masks, blocked };
}

/** 在最后一个顶层 ORDER BY / LIMIT 之前插入 WHERE */
/**
 * 把权限条件合入最外层查询：
 *   - 已有 WHERE：只把 WHERE 的条件部分（到 GROUP BY / ORDER BY / LIMIT 之前）整体括起来再 AND
 *   - 无 WHERE：插在 GROUP BY / ORDER BY / LIMIT 之前
 */
export function injectWhere(sql: string, condition: string): string {
  const whereIdx = findTopLevel(sql, /\bwhere\b\s/i);
  if (whereIdx >= 0) {
    const tailIdx = findTopLevel(sql.slice(whereIdx), /\b(?:group\s+by|having|order\s+by|limit|union)\b/i);
    const head = sql.slice(0, whereIdx);
    const body = sql.slice(whereIdx + 5, tailIdx >= 0 ? whereIdx + tailIdx : sql.length);
    const tail = tailIdx >= 0 ? "\n" + sql.slice(whereIdx + tailIdx) : "";
    return `${head}WHERE (${body.trim()}) AND ${condition}${tail}`;
  }
  const idx = findTopLevel(sql, /\b(?:group\s+by|having|order\s+by|limit|union)\b/i);
  if (idx >= 0) {
    return `${sql.slice(0, idx).trimEnd()}\nWHERE ${condition}\n${sql.slice(idx)}`;
  }
  return `${sql.trimEnd()}\nWHERE ${condition}`;
}


/** 找到字符串字面量之外、括号深度 0 处首次出现 pattern 的位置 */
export function findTopLevel(sql: string, pattern: RegExp): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      if (ch === quote) {
        if (sql[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) {
      const rest = sql.slice(i);
      const m = pattern.exec(rest);
      if (m && m.index === 0) return i;
    }
  }
  return -1;
}

/** 找出某字段在 SQL 中使用的别名（`o.customer_id` → o）；未加前缀时返回 undefined */
export function findAlias(sql: string, column: string): string | undefined {
  const re = new RegExp(String.raw`([A-Za-z_][\w$]*)\.` + '"?' + escapeRe(column) + '"?' + String.raw`(?!\w)`);
  const m = sql.match(re);
  return m ? m[1] : undefined;
}

/**
 * 抹掉字符串字面量（保留长度）以便做关键字扫描。
 * 注意：双引号在 SQL 里是标识符，不能当字符串处理，否则整段 SQL 会被吃掉。
 */
export function stripStrings(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, (m) => "'" + " ".repeat(Math.max(0, m.length - 2)) + "'");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function readRules(raw: { rowRules: string; columnRules: string }) {
  return {
    rowRules: parseJson<RowRule[]>(raw.rowRules, []),
    columnRules: parseJson<ColumnRule[]>(raw.columnRules, []),
  };
}
