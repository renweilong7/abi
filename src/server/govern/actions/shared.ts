/** 执行层 action 共用的纯函数 / 小查询 */
import { inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { datasources } from "@/server/db/schema";
import { parseJson } from "@/lib/utils";
import { GovernError } from "@/server/govern/audit-meta";
import { getDomain } from "@/server/govern/domains";
import type { PatchDiff, PatchValue, ProposalItem } from "@/server/govern/proposal-types";

/** 逐字段比对，只保留**真的变了**的字段 */
export function diff(before: Record<string, PatchValue>, after: Record<string, PatchValue>): PatchDiff[] {
  const out: PatchDiff[] = [];
  for (const key of Object.keys(after)) {
    const b = before[key];
    const a = after[key];
    if (sameValue(b, a)) continue;
    out.push({ field: key, before: b ?? null, after: a ?? null });
  }
  return out;
}

export function sameValue(a: PatchValue | undefined, b: PatchValue | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
  return false;
}

/** 保留 before 里没被 patch 覆盖的字段，便于 `diff` 做统一比较 */
export function beforeOf(before: Record<string, PatchValue>, after: Record<string, PatchValue>): Record<string, PatchValue> {
  const out: Record<string, PatchValue> = {};
  for (const k of Object.keys(after)) out[k] = before[k] ?? null;
  return out;
}

export function cleanEntities(list: string[]): string[] {
  return [...new Set(list.map((s) => s.trim()).filter(Boolean))].slice(0, 12);
}

export function patchLabel(patch: Record<string, unknown>, isTable: boolean): string {
  const keys = Object.keys(patch);
  const names: Record<string, string> = {
    enabled: "是否纳入问数",
    displayName: "中文名",
    description: "描述",
    aliases: "别名",
    keywords: "关键词",
    certified: "认证状态",
    timeDimension: "时间维度",
    comment: "注释",
    semanticType: "语义类型",
    role: "角色",
    classification: "敏感级",
    tags: "标签",
  };
  const shown = keys.slice(0, 3).map((k) => names[k] ?? k).join("、");
  const more = keys.length > 3 ? " 等" : "";
  if (isTable && keys.length === 1 && keys[0] === "enabled") return " 移出问数召回";
  if (!isTable && keys.length === 1 && keys[0] === "enabled") return " 取消召回";
  return ` 更新 ${shown}${more}`;
}

/** 冲突行置顶 */
export function sortConflictsFirst(items: ProposalItem[]): ProposalItem[] {
  return [...items].sort((a, b) => Number(Boolean(b.conflict)) - Number(Boolean(a.conflict)));
}

/** 合成一次写入的字段值：以 item 的 after 为底，叠加卡内微调 */
export function itemDesired(diffs: PatchDiff[], override: Record<string, PatchValue> | undefined): Record<string, PatchValue> {
  const out: Record<string, PatchValue> = {};
  for (const d of diffs) out[d.field] = d.after;
  return { ...out, ...(override ?? {}) };
}

/** 快照里的 before 是「库里存的形状」，写回前转成人能用的值 */
export function restoreValue(field: string, value: PatchValue): PatchValue {
  if (field === "aliases" || field === "keywords" || field === "tags") {
    return Array.isArray(value) ? value : parseJson<string[]>(String(value ?? ""), []);
  }
  return value;
}

export async function loadDatasourceNames(ids: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const rows = await db.select({ id: datasources.id, name: datasources.name }).from(datasources).where(inArray(datasources.id, uniq));
  return new Map(rows.map((d) => [d.id, d.name]));
}

export async function assertDomain(domainId: string): Promise<void> {
  const d = await getDomain(domainId);
  if (!d) throw new GovernError(404, `业务域不存在：${domainId}`);
}

export function objectIdOfItem(itemId: string): string {
  const i = itemId.indexOf(":");
  return itemId.slice(i + 1);
}

export function columnIdOfItem(itemId: string): string {
  return objectIdOfItem(itemId);
}
