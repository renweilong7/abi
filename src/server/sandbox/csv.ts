/**
 * 送进沙箱的数据 CSV 编码
 *
 * 与 `export/csv.ts` 的目的不同：导出 CSV 是给 Excel 打开的，会做公式注入防护
 * （以 = + - @ Tab CR 开头的值前面加单引号）。但沙箱里的 CSV 是**数据文件**：
 * pandas 读到的负数字符串、以 + 开头的区号、以 = 开头的备注必须原样保留，
 * 前面多一个单引号就是数据被改写了。所以这里只做 RFC 4180 的引号转义，
 * 不做任何公式前缀处理，也不加 BOM。
 */
import type { ResultColumn } from "@/server/workspace/types";

export function sandboxCsvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();

  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function sandboxCsvHeader(columns: Pick<ResultColumn, "name">[]): string {
  return columns.map((c) => sandboxCsvEscape(c.name)).join(",") + "\r\n";
}

export function sandboxCsvChunk(columns: Pick<ResultColumn, "name">[], rows: Record<string, unknown>[]): string {
  const names = columns.map((c) => c.name);
  return rows.map((r) => names.map((n) => sandboxCsvEscape(r[n])).join(",")).join("\r\n") + "\r\n";
}
