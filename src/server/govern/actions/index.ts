/**
 * 执行层动作注册表。
 *
 * 资源模块各自导出 expand / apply / revert / readSnapshot；这里只做分发。
 * `proposals.ts` 负责编排（事务、快照、审批状态机），不再按资源写 switch。
 */
import type { ApplyItemsFn, ApplyTargetFn, ExpandFn, ReadSnapshotFn, RevertFn } from "./context";
import { domainExpanders, domainItemAppliers, domainTargetAppliers, domainReverts, domainReaders } from "./domain";
import { tableExpanders, tableItemAppliers, tableTargetAppliers, tableReverts, tableReaders } from "./table";
import { columnExpanders, columnItemAppliers, columnReverts, columnReaders } from "./column";
import { tagExpanders, tagTargetAppliers, tagReverts, tagReaders } from "./tag";
import { definitionExpanders, definitionTargetAppliers, definitionReverts, definitionReaders } from "./definition";
import { relationExpanders, relationTargetAppliers, relationReverts, relationReaders } from "./relation";

const expanders = new Map<string, ExpandFn>();
const targetAppliers = new Map<string, ApplyTargetFn>();
const itemAppliers = new Map<string, ApplyItemsFn>();
const reverts: RevertFn[] = [];
const readers: ReadSnapshotFn[] = [];

function register(part: {
  expanders?: Record<string, ExpandFn>;
  targetAppliers?: Record<string, ApplyTargetFn>;
  itemAppliers?: Record<string, ApplyItemsFn>;
  reverts?: RevertFn[];
  readers?: ReadSnapshotFn[];
}) {
  for (const [k, v] of Object.entries(part.expanders ?? {})) expanders.set(k, v);
  for (const [k, v] of Object.entries(part.targetAppliers ?? {})) targetAppliers.set(k, v);
  for (const [k, v] of Object.entries(part.itemAppliers ?? {})) itemAppliers.set(k, v);
  reverts.push(...(part.reverts ?? []));
  readers.push(...(part.readers ?? []));
}

register({
  expanders: domainExpanders,
  targetAppliers: domainTargetAppliers,
  itemAppliers: domainItemAppliers,
  reverts: domainReverts,
  readers: domainReaders,
});
register({
  expanders: tableExpanders,
  targetAppliers: tableTargetAppliers,
  itemAppliers: tableItemAppliers,
  reverts: tableReverts,
  readers: tableReaders,
});
register({
  expanders: columnExpanders,
  itemAppliers: columnItemAppliers,
  reverts: columnReverts,
  readers: columnReaders,
});
register({
  expanders: tagExpanders,
  targetAppliers: tagTargetAppliers,
  reverts: tagReverts,
  readers: tagReaders,
});
register({
  expanders: definitionExpanders,
  targetAppliers: definitionTargetAppliers,
  reverts: definitionReverts,
  readers: definitionReaders,
});
register({
  expanders: relationExpanders,
  targetAppliers: relationTargetAppliers,
  reverts: relationReverts,
  readers: relationReaders,
});

/** 返回 undefined：这个 op 还没迁到注册表（调用方走旧 switch） */
export async function tryExpandAction(opIndex: number, op: Parameters<ExpandFn>[1]) {
  const fn = expanders.get(op.op);
  return fn ? fn(opIndex, op) : undefined;
}

export async function tryApplyTarget(...args: Parameters<ApplyTargetFn>): Promise<number | undefined> {
  const fn = targetAppliers.get(args[0].op);
  return fn ? fn(...args) : undefined;
}

export async function tryApplyItems(...args: Parameters<ApplyItemsFn>): Promise<boolean> {
  const fn = itemAppliers.get(args[0].op);
  if (!fn) return false;
  await fn(...args);
  return true;
}

export async function tryRevert(...args: Parameters<RevertFn>): Promise<number | undefined> {
  for (const fn of reverts) {
    const n = await fn(...args);
    if (n !== undefined) return n;
  }
  return undefined;
}

export async function tryReadSnapshot(...args: Parameters<ReadSnapshotFn>) {
  for (const fn of readers) {
    const v = await fn(...args);
    if (v !== undefined) return v;
  }
  return undefined;
}
