"use client";

import { useEffect, useMemo, useState } from "react";
import { Brackets, Plus } from "lucide-react";

/**
 * 条件编辑器（可复用）
 *
 * 「多行条件」在数据范围（行级过滤）、关联附加条件、表级默认筛选里语义一致，
 * 只有一处实现，避免三处各自演进后口径漂移：
 *   - 每行一个「列 op 值」谓词
 *   - 行与行之间的连接符可切换 AND / OR / NOT，**由用户决定**
 *   - 括号：左括号开启一个分组，分组结束后显式写一个右括号
 *
 * 表达式的语义见 predicate.ts 的 PredicateGroup：
 *   同一分组内的条件按各自的连接符从左到右依次结合（NOT 为一元前缀，只作用于紧随其后的那一项），
 *   括号分组整体作为一项参与外层结合。
 *
 * 编号（left）表示该行开头有几个未闭合的左括号，用来呈现嵌套结构。
 */
import { Select } from "@/components/ui/select";
import { cn } from "@/components/ui/cn";
import { CONDITION_OPS, isMultiValueOp, isNoValueOp, type ConditionOp } from "@/server/govern/predicate";
import { isGroup, type Cond, type JoinOp, type PredicateGroup } from "@/server/govern/predicate";

export type ColumnOption = { name: string; displayName?: string; comment?: string; dataType?: string };

export const OP_LABEL: Record<ConditionOp, string> = {
  "=": "=",
  "!=": "≠",
  ">": ">",
  ">=": "≥",
  "<": "<",
  "<=": "≤",
  IN: "∈",
  "NOT IN": "∉",
  "IS NULL": "为空",
  "IS NOT NULL": "不为空",
  BETWEEN: "介于",
};

/** 行与行之间的连接符：NOT 表示「非」紧随其后的那一项 */
export const JOIN_LABEL: Record<JoinOp, string> = {
  and: "且 AND",
  or: "或 OR",
  not: "非 NOT",
};

export type Connector = "and" | "or" | "not" | null;

/** 编辑态的一行：谓词本身 + 连接符 + 左括号数（数值/日期标记随谓词一起带出） */
export type CondDraft = Omit<Cond, "link"> & { connector: Connector; left: number };

/** 服务端条件树 → 编辑态的行（一行一个叶子条件，括号用 left 表示） */
export function toDrafts(group: PredicateGroup): CondDraft[] {
  const out: CondDraft[] = [];
  for (const item of group.items) {
    if (isGroup(item)) {
      const inner = toDrafts(item);
      if (inner.length === 0) continue;
      // 分组的第一行挂上该分组的连接符与左括号；分组内第一行的连接符无意义（保持 null）
      inner[0] = { ...inner[0], connector: (item.link as Connector) ?? "and", left: inner[0].left + 1 };
      out.push(...inner);
    } else {
      out.push({
        ...item,
        connector: out.length === 0 ? null : ((item.link as Connector) ?? "and"),
        left: 0,
      });
    }
  }
  return out;
}

/**
 * 编辑态的行 → 服务端条件树。
 *
 * 每一行开头有 `left` 个左括号：它们开启分组，该行属于**最深的那一层**。
 * 分组何时结束由后续行的 `left` 回退决定（例如 0,1,1,0 → 第 2、3 行在同一对括号里）。
 * 行自己的连接符挂到它所在那一层的这一项上；分组作为整体参与外层结合。
 */
export function draftsToGroup(rows: CondDraft[]): PredicateGroup {
  const root: PredicateGroup = { items: [] };
  const stack: PredicateGroup[] = [root];
  for (const row of rows) {
    // 先按左括号数收尾：括号数比当前浅，说明前一组已经结束
    while (stack.length - 1 > row.left) stack.pop();
    // 再按左括号数开新组
    while (stack.length - 1 < row.left) {
      const g: PredicateGroup = { items: [] };
      stack[stack.length - 1].items.push(g);
      stack.push(g);
    }
    const { connector, left: _depth, ...predicate } = row;
    void _depth;
    const leaf: Cond = { ...predicate, op: row.op as ConditionOp };
    if (connector) leaf.link = connector;
    stack[stack.length - 1].items.push(leaf);
  }
  return root;
}

export function valueText(values: string[]): string {
  return values.join(",");
}

export function splitValues(s: string): string[] {
  return s
    .split(/[,，、]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** 单行是否填写完整 */
export function rowInvalid(row: CondDraft, enabled: Set<string>): boolean {
  if (!enabled.has(row.column)) return true;
  if (isNoValueOp(row.op)) return row.values.length > 0;
  if (row.op === "BETWEEN") return row.values.length !== 2 || row.values.some((v) => !v);
  if (isMultiValueOp(row.op)) return row.values.length === 0 || row.values.some((v) => !v);
  return row.values.length !== 1 || !row.values[0];
}

export function ConditionsEditor({
  rows,
  columns,
  canWrite,
  onChange,
  emptyText = "未设置：不加任何条件",
  addLabel = "添加条件",
}: {
  rows: CondDraft[];
  columns: ColumnOption[];
  canWrite: boolean;
  onChange: (rows: CondDraft[]) => void;
  emptyText?: string;
  addLabel?: string;
}) {
  const enabled = useMemo(() => new Set(columns.map((c) => c.name)), [columns]);

  function patch(i: number, next: Partial<CondDraft>) {
    onChange(rows.map((r, j) => (j === i ? { ...r, ...next } : r)));
  }

  function add() {
    const first = columns[0];
    if (!first) return;
    onChange([...rows, { column: first.name, op: "=", values: [""], connector: rows.length ? "and" : null, left: 0 }]);
  }

  /** 追加一组用括号括起来的连线条件（默认 AND，可改成 OR） */
  function addGroup() {
    const first = columns[0];
    if (!first) return;
    const base = rows.length ? 1 : 0;
    onChange([
      ...rows,
      { column: first.name, op: "=", values: [""], connector: rows.length ? "and" : null, left: base },
      { column: first.name, op: "=", values: [""], connector: "or", left: base },
    ]);
  }

  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-200 px-3 py-4 text-center">
        <p className="text-[12px] text-slate-400">{emptyText}</p>
        {canWrite && columns.length > 0 && (
          <button type="button" className="mt-1.5 text-[11.5px] font-medium text-brand-700 hover:underline" onClick={add}>
            + {addLabel}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {rows.map((row, i) => {
        const openCount = row.left;
        const missing = !enabled.has(row.column);
        return (
          <div key={i} className="flex items-stretch gap-1.5">
            {/* 左括号（按行首的左括号数量渲染） */}
            <div className="flex w-5 shrink-0 items-center justify-end font-mono text-[15px] leading-none text-slate-400">
              {"(".repeat(openCount)}
            </div>
            <div
              className={cn(
                "grid min-w-0 flex-1 grid-cols-2 gap-1.5 rounded-lg border p-2 sm:grid-cols-12",
                missing ? "border-amber-300 bg-amber-50/40" : "border-slate-200",
              )}
            >
              <div className="sm:col-span-3">
                {i === 0 ? (
                  // 第一行没有「与前文的连接」，用占位保持列宽与对齐
                  <div className="flex h-9 items-center px-2 text-[11.5px] text-slate-400">起始条件</div>
                ) : (
                  <Select
                    value={row.connector ?? "and"}
                    disabled={!canWrite}
                    onChange={(v) => patch(i, { connector: (v || "and") as Connector })}
                    options={[
                      { value: "and", label: JOIN_LABEL.and },
                      { value: "or", label: JOIN_LABEL.or },
                      { value: "not", label: JOIN_LABEL.not },
                    ]}
                    ariaLabel={`第 ${i + 1} 行的连接符`}
                  />
                )}
              </div>
              <Select
                width="sm:col-span-4"
                value={row.column}
                disabled={!canWrite}
                searchable
                onChange={(v) => patch(i, { column: v })}
                options={columns.map((c) => ({
                  value: c.name,
                  label: c.name,
                  hint: [c.displayName, c.comment].filter(Boolean).join(" · ") || c.dataType,
                }))}
                placeholder="字段"
              />
              <Select
                width="sm:col-span-2"
                value={row.op}
                disabled={!canWrite}
                onChange={(v) => {
                  const op = v as ConditionOp;
                  // 切换操作符时校正值的个数，避免留下非法状态
                  patch(i, { op, values: isNoValueOp(op) ? [] : row.values.slice(0, op === "BETWEEN" ? 2 : 1) });
                }}
                options={CONDITION_OPS.map((op) => ({ value: op, label: OP_LABEL[op] }))}
              />
              {isNoValueOp(row.op) ? (
                <div className="flex items-center px-2 text-[11.5px] text-slate-400 sm:col-span-3">无需填写值</div>
              ) : (
                <input
                  className="input font-mono sm:col-span-3"
                  value={valueText(row.values)}
                  disabled={!canWrite}
                  onChange={(e) => patch(i, { values: splitValues(e.target.value) })}
                  placeholder={row.op === "BETWEEN" ? "下限,上限" : isMultiValueOp(row.op) ? "逗号分隔多个值" : "值"}
                  aria-label={`条件 ${i + 1} 的值`}
                />
              )}
            </div>

            {/* 右括号开关与删除 */}
            {canWrite && (
              <div className="flex shrink-0 flex-col justify-center gap-0.5">
                <button
                  type="button"
                  className={cn(
                    "rounded px-1 font-mono text-[13px] leading-none",
                    openCount > 0 ? "text-brand-800 hover:bg-brand-50" : "text-slate-300 hover:bg-slate-100",
                  )}
                  disabled={openCount === 0}
                  onClick={() => patch(i, { left: Math.max(0, openCount - 1) })}
                  title="左括号 −1"
                  aria-label={`第 ${i + 1} 行左括号减一`}
                >
                  )
                </button>
              </div>
            )}
          </div>
        );
      })}

      {canWrite && (
        <div className="flex flex-wrap items-center gap-2 pl-6">
          <button type="button" className="btn-secondary btn-sm" onClick={add}>
            <Plus className="h-3.5 w-3.5" />
            {addLabel}
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            onClick={addGroup}
            title="把后续条件括在一起：先加一对「( ]」，再选择它们之间的连接符"
          >
            <Brackets className="h-3.5 w-3.5" />
            括起一组
          </button>
          <span className="text-[11px] text-slate-400">
            行首的「(」个数表示嵌套层级，点行尾的「)」可关闭
          </span>
        </div>
      )}
    </div>
  );
}
