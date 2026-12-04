/**
 * 把 SQL 里的**派生字段（指标）引用**展开成可执行的表达式
 *
 * 为什么要在执行期做这件事（而不是让模型自己展开）：
 *   模型可能写 `SELECT 客单价 FROM orders`，也可能写 `ORDER BY avg_order_value`。
 *   直接交给数据库会报「列不存在」。这里在**安全闸门之前**把它改写成
 *   `(SUM(o.amount) / NULLIF(COUNT(*), 0))`，于是：
 *     - 闸门校验的是真实列名与真实表，权限不会被绕过
 *     - 模型只要引用指标名，就能得到与治理口径完全一致的 SQL
 *
 * 展开只替换**裸标识符**（不在字符串里、不是自带前缀的列引用）。
 */
import type { Dialect } from "@/server/connectors";
import { compileDerived, loadFieldsOfTables, type Field } from "./store";

export type ExpandResult = {
  sql: string;
  /** 被展开的指标（key → 展开后的表达式），用于审计与结果说明 */
  expanded: { key: string; table: string; sql: string; type: string }[];
  /** 引用到了什么派生字段却找不到（或不可用） */
  unknown: string[];
};

/** 去掉 SQL 里的字符串字面量与注释，避免在它们内部做替换（导出以便单测） */
export function maskLiterals(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      out += " ";
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += "  ";
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          out += " ";
          i++;
          break;
        }
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
        out += " ";
        i++;
      }
      out += "  ";
      i += 2;
      continue;
    }
    // 普通字符原样保留（只有字符串与注释内部才抹成空格，保证下标与原文对齐）
    out += ch;
    i++;
  }
  return out;
}

/**
 * 展开 SQL 中的派生字段引用。
 *
 * @param tableAliases 物理表名 → 它在本次 SQL 里使用的别名（由调用方从 SQL 里解析；
 *                      为空时用表名本身，且不加别名前缀）
 */
export async function expandDerivedFields(
  sql: string,
  dialects: Dialect,
  visibleObjectIds: string[],
  tableAliases: (tableName: string, objectId: string) => string | null,
): Promise<ExpandResult> {
  const fields = await loadFieldsOfTables(visibleObjectIds);
  const derived = fields.filter((f) => f.kind === "derived" && f.enabled && f.derived?.status !== "deprecated");
  if (derived.length === 0) return { sql, expanded: [], unknown: [] };

  // 指标名 → 字段（key 与中文名都接受）
  const byName = new Map<string, Field>();
  for (const f of derived) {
    byName.set(f.key.toLowerCase(), f);
    if (f.displayName) byName.set(f.displayName.toLowerCase(), f);
  }

  const out: ExpandResult["expanded"] = [];
  const unknown: string[] = [];
  const occurrences = findBareOccurrences(sql, byName.keys());
  if (occurrences.length === 0) return { sql, expanded: out, unknown };
  let result = sql;

  // 逐个展开（同名字段的多次出现都要替换）
  const seen = new Set<string>();
  for (const occ of occurrences.sort((a, b) => b.start - a.start)) {
    const field = byName.get(occ.name.toLowerCase())!;
    const compiled = await compileDerived(field, (nf) => {
      // 原生列：能拿到别名就加别名前缀（避免多表同名列歧义），拿不到就只写列名
      const alias = nf.objectId ? tableAliases(nf.key, nf.objectId) : null;
      return alias ? `${alias}."${nf.key}"` : `"${nf.key}"`;
    }, dialects);
    result = result.slice(0, occ.start) + compiled.sql + result.slice(occ.end);
    if (!seen.has(field.id)) {
      seen.add(field.id);
      // 指标不再归属单张表：table 记它涉及的第一张表（跨表时展开记录里另有 natives 可查）
      out.push({ key: field.key, table: compiled.natives[0]?.objectId ?? "", sql: compiled.sql, type: compiled.type });
    }
  }
  return { sql: result, expanded: out, unknown };
}

/** 判断一个词是否是某个可见派生字段的名字（供 prompt / 提示使用） */
export async function isDerivedName(name: string, objectIds: string[]): Promise<boolean> {
  const fields = await loadFieldsOfTables(objectIds);
  const lower = name.toLowerCase();
  return fields.some((f) => f.kind === "derived" && (f.key.toLowerCase() === lower || f.displayName.toLowerCase() === lower));
}

/**
 * 找出 SQL 中「裸引用」的指标名出现位置。
 *
 * 裸引用 = 不在字符串/注释里、且没有带表前缀（如 `o.amount` 是列不是指标）。
 * 导出以便单测。
 */
export function findBareOccurrences(sql: string, names: Iterable<string>): { start: number; end: number; name: string }[] {
  const masked = maskLiterals(sql);
  const lower = new Set([...names].map((n) => n.toLowerCase()));
  const out: { start: number; end: number; name: string }[] = [];
  const re = /[\p{L}_][\p{L}\p{N}_]*/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const word = m[0];
    if (!lower.has(word.toLowerCase())) continue;
    // 排除已带前缀的引用：前一个非空字符是 "." 或引号
    const before = masked.slice(Math.max(0, m.index - 1), m.index);
    if (before === "." || /["`\]]$/.test(before)) continue;
    out.push({ start: m.index, end: m.index + word.length, name: word });
  }
  return out;
}
