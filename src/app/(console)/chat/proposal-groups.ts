/**
 * 治理提案的批量展示分组（纯函数，便于单测）。
 *
 * 背景：一次批量治理（例如 20 张表改业务粒度、743 个字段取消召回）会产生很多
 * `operations`。旧卡片把每个操作渲染成一张带 before/after 的「配置卡」，
 * 聊天里瞬间堆成一面墙。这里把同一类操作归到一组，卡片只显示组头与计数，
 * 明细按需展开；只有少量操作的小提案仍沿用原来的逐项展示。
 */
import type { ProposalItem, ProposalOp } from "./chat-types";

export type ProposalItemEntry = { op: ProposalOp; item: ProposalItem };

export type ProposalOpGroup = {
  /** 组身份（目前按操作类型聚合） */
  key: string;
  /** 组标题，例如「业务粒度」「字段配置」 */
  label: string;
  ops: ProposalOp[];
  /** 目标级操作（有 target.diffs，没有 items） */
  targetOps: ProposalOp[];
  /** 明细行（跨 op 合并） */
  items: ProposalItemEntry[];
  itemCount: number;
  conflictCount: number;
  /** 该组对外的「变更项」计数：明细行数 + 目标级操作数 */
  changeCount: number;
};

/** 是不是一份「批量提案」：操作很多或明细很多，需要折叠分组 */
export function isBatchProposal(operations: ProposalOp[]): boolean {
  const itemCount = operations.reduce((n, op) => n + op.items.length, 0);
  return operations.length > 2 || itemCount > 8;
}

const OP_GROUP_LABEL: Record<string, string> = {
  "domain.create": "新建业务域",
  "domain.update": "完善业务域",
  "domain.set_datasource_default": "设置数据源默认域",
  "domain.assign_tables": "表归入业务域",
  "domain.delete": "删除业务域",
  "table.batch_patch": "表级配置",
  "table.set_domain": "表归入业务域",
  "table.set_default_filter": "表级默认筛选",
  "table.set_grain": "业务粒度",
  "column.batch_patch": "字段配置",
  "column.set_tags": "字段标签",
  "tag.create": "新建标签",
  "tag.update": "修改标签",
  "tag.delete": "删除标签",
  "definition.create": "新建业务口径",
  "definition.update": "修改业务口径",
  "definition.set_status": "业务口径状态",
  "definition.delete": "删除业务口径",
  "relation.create": "新建关联",
  "relation.update": "修改关联",
  "relation.toggle": "关联启停",
  "relation.declare_lookup": "声明维度退化",
  "relation.revoke_lookup": "撤销维度退化",
  "relation.delete": "删除关联",
};

function groupLabel(op: ProposalOp): string {
  return OP_GROUP_LABEL[op.op] ?? op.label;
}

/**
 * 按操作类型聚合。
 *
 * 顺序保持首次出现顺序；冲突明细排到组内最前（与设计文档「冲突项标黄置顶」一致）。
 * 不做「树形嵌套」：组内行仍然带各自的 op，后续勾选/编辑仍按 itemId / opIndex 落回原操作。
 */
export function groupProposalOps(operations: ProposalOp[]): ProposalOpGroup[] {
  const map = new Map<string, ProposalOpGroup>();
  for (const op of operations) {
    const key = op.op || op.label;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        label: groupLabel(op),
        ops: [],
        targetOps: [],
        items: [],
        itemCount: 0,
        conflictCount: 0,
        changeCount: 0,
      };
      map.set(key, group);
    }
    group.ops.push(op);
    for (const item of op.items) group.items.push({ op, item });
    if (op.target) group.targetOps.push(op);
  }

  for (const group of map.values()) {
    group.items.sort((a, b) => Number(Boolean(b.item.conflict)) - Number(Boolean(a.item.conflict)));
    group.itemCount = group.items.length;
    group.conflictCount = group.items.filter(({ item }) => Boolean(item.conflict)).length;
    group.changeCount = group.itemCount + group.targetOps.length;
  }
  return [...map.values()];
}
