"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  BadgeCheck,
  BookMarked,
  CircleAlert,
  Pencil,
  Plus,
  Search,
  ScrollText,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { PageHeader, EmptyState } from "@/components/ui/primitives";
import { Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";
import { formatDate } from "@/lib/utils";
import { InputSummary } from "@/components/govern/input-bindings-editor";
import { DefinitionModal, type DefinitionInitial, type DefinitionTagOption } from "@/components/govern/definition-modal";
import {
  STATUS_BADGE,
  STATUS_LABEL,
  type DefinitionItem,
  type DefinitionStatus,
} from "@/components/govern/business-definition-ui";

/**
 * 业务口径治理页（路由沿用 `/metrics`）。
 *
 * 这里管理的**不是字段**：一条口径是一个独立的语义资产，由「业务定义文本 + 输入绑定」构成，
 * 平台不解析、不执行（docs/business-definitions-design.md §2.2）。所以页面上没有公式、类型、单位。
 *
 * 三处提示是这个页面的验收重点（§7.9 / 阶段 B 验收）：
 *   - 单条绑定失效：红色「已失效：原因」，引导去编辑重新选字段（**不自动改绑**）；
 *   - 整条口径不可用：`unavailableReason`（停用 / 废弃 / 未绑定 / 输入断链）；
 *   - 迁移遗留的「待复核」：人工保存一次即清除。
 */

type StatusFilter = "all" | DefinitionStatus | "broken" | "review";

export function MetricsPage({
  items,
  tagOptions,
  canWrite,
}: {
  items: DefinitionItem[];
  tagOptions: DefinitionTagOption[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  /** undefined = 弹窗关闭；null = 新建；对象 = 编辑 */
  const [modal, setModal] = useState<DefinitionInitial | null | undefined>(undefined);
  const [busyId, setBusyId] = useState<string | null>(null);

  const counts = useMemo(
    () => ({
      all: items.length,
      draft: items.filter((i) => i.status === "draft").length,
      certified: items.filter((i) => i.status === "certified").length,
      deprecated: items.filter((i) => i.status === "deprecated").length,
      broken: items.filter((i) => i.inputs.some((x) => !x.resolved)).length,
      review: items.filter((i) => i.reviewNeeded).length,
    }),
    [items],
  );

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return items.filter((i) => {
      if (statusFilter === "broken" && !i.inputs.some((x) => !x.resolved)) return false;
      if (statusFilter === "review" && !i.reviewNeeded) return false;
      if (statusFilter !== "all" && statusFilter !== "broken" && statusFilter !== "review" && i.status !== statusFilter) return false;
      if (!kw) return true;
      const hay = [
        i.name,
        i.key,
        i.definition,
        ...i.aliases,
        ...i.keywords,
        ...i.tags,
        ...i.inputs.flatMap((x) => [x.alias, x.path, x.label]),
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(kw);
    });
  }, [items, q, statusFilter]);

  const tagName = useMemo(() => new Map(tagOptions.map((t) => [t.key, t.name])), [tagOptions]);

  /* ---------------------------------------------------------------- 动作 */

  async function patch(i: DefinitionItem, body: Record<string, unknown>, okTitle: string) {
    setBusyId(i.id);
    try {
      await api("/api/business-definitions", { method: "PATCH", body: JSON.stringify({ id: i.id, ...body }) });
      toast.push({ kind: "success", title: okTitle });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "操作失败", description: (e as Error).message });
    } finally {
      setBusyId(null);
    }
  }

  function toggleEnabled(i: DefinitionItem, next: boolean) {
    void patch(i, { enabled: next }, next ? `已启用「${i.name}」` : `已停用「${i.name}」`);
  }

  function cycleStatus(i: DefinitionItem) {
    // 三态循环：草稿 → 已认证 → 已废弃 → 草稿。比下拉更快，且一次点击就能看到结果。
    const next: DefinitionStatus = i.status === "draft" ? "certified" : i.status === "certified" ? "deprecated" : "draft";
    const title =
      next === "certified" ? `「${i.name}」已认证` : next === "deprecated" ? `「${i.name}」已废弃（不再参与召回）` : `「${i.name}」已退回草稿`;
    void patch(i, { status: next }, title);
  }

  async function remove(i: DefinitionItem) {
    if (
      !confirm(
        `删除业务口径「${i.name}」？\n\n` +
          `它的业务定义与 ${i.inputs.length} 条输入绑定会一并删除，无法撤销。\n` +
          `如果不确定它还有没有人用，建议先「停用」而不是删除。`,
      )
    )
      return;
    setBusyId(i.id);
    try {
      await api(`/api/business-definitions?id=${encodeURIComponent(i.id)}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除", description: i.name });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    } finally {
      setBusyId(null);
    }
  }

  function toInitial(i: DefinitionItem): DefinitionInitial {
    return {
      id: i.id,
      key: i.key,
      name: i.name,
      definition: i.definition,
      aliases: i.aliases,
      keywords: i.keywords,
      tags: i.tags,
      enabled: i.enabled,
      status: i.status,
      version: i.version,
      effectiveFrom: i.effectiveFrom,
      owner: i.owner,
      inputs: i.inputs,
    };
  }

  const FILTERS: { value: StatusFilter; label: string; count: number }[] = [
    { value: "all", label: "全部", count: counts.all },
    { value: "certified", label: STATUS_LABEL.certified, count: counts.certified },
    { value: "draft", label: STATUS_LABEL.draft, count: counts.draft },
    { value: "deprecated", label: STATUS_LABEL.deprecated, count: counts.deprecated },
    { value: "broken", label: "绑定失效", count: counts.broken },
    { value: "review", label: "待复核", count: counts.review },
  ];

  const unavailableCount = items.filter((i) => !i.available).length;

  return (
    <div>
      <PageHeader
        title="业务口径"
        description="业务口径是「这个词在业务上怎么算」的权威说明：一段业务定义，加上它引用的原生字段。问数时按定义理解问题，数据仍按字段与关联关系现场生成查询。"
        actions={
          canWrite && (
            <button type="button" className="btn-primary" onClick={() => setModal(null)}>
              <Plus className="h-4 w-4" />
              新建口径
            </button>
          )
        }
      />

      {/* 全局健康度：不可用的口径不会作为可执行依据下发，这里先把数量摆出来 */}
      {items.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-[12px] text-slate-600">
          <span>
            共 <b className="num text-slate-900">{counts.all}</b> 条口径
          </span>
          <span className="text-emerald-700">
            可执行 <b className="num">{items.filter((i) => i.available).length}</b>
          </span>
          {unavailableCount > 0 && (
            <span className="text-amber-700">
              不可执行 <b className="num">{unavailableCount}</b>
            </span>
          )}
          {counts.broken > 0 && (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-red-700 hover:underline"
              onClick={() => setStatusFilter("broken")}
            >
              <CircleAlert className="h-3.5 w-3.5" />
              {counts.broken} 条绑定已失效
            </button>
          )}
          {counts.review > 0 && (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-amber-700 hover:underline"
              onClick={() => setStatusFilter("review")}
            >
              {counts.review} 条待人工复核
            </button>
          )}
          <span className="ml-auto text-[11.5px] text-slate-400">旧的派生字段已冻结，只能在元数据配置里查看</span>
        </div>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] max-w-md flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            className="input input-icon"
            placeholder="搜索名称、别名、关键词、定义或绑定字段"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="搜索业务口径"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {FILTERS.filter((f) => f.value === "all" || f.value === "broken" || f.value === "review" || f.count > 0 || statusFilter === f.value).map(
            (f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setStatusFilter(f.value)}
                aria-pressed={statusFilter === f.value}
                className={cn(
                  "inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-[12px] ring-1 transition-colors",
                  statusFilter === f.value
                    ? "bg-brand-800 text-white ring-brand-800"
                    : "bg-white text-slate-600 ring-slate-300 hover:bg-slate-50",
                )}
              >
                {f.label}
                <span className={cn("num text-[11px]", statusFilter === f.value ? "text-brand-100" : "text-slate-400")}>{f.count}</span>
              </button>
            ),
          )}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<BookMarked className="h-5 w-5" />}
            title="还没有业务口径"
            description="业务口径是一段「怎么做/怎么算」的业务说明，并绑定它引用的原生字段。写好之后，问数会按这份定义理解问题。"
            action={
              canWrite && (
                <button type="button" className="btn-primary" onClick={() => setModal(null)}>
                  新建第一条口径
                </button>
              )
            }
          />
        </div>
      ) : filtered.length === 0 ? (
        <div className="card">
          <EmptyState icon={<Search className="h-5 w-5" />} title="没有匹配的口径" description="换个关键词，或把状态筛选切回「全部」。" />
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((i) => {
            const broken = i.inputs.filter((x) => !x.resolved);
            return (
              <section key={i.id} className={cn("card", broken.length > 0 && "ring-1 ring-red-200")}>
                {/* 头部：名称 / 徽标 / 操作 */}
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-4 py-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className={cn("text-[14px] font-semibold text-slate-900", !i.enabled && "text-slate-400 line-through decoration-slate-300")}>
                        {i.name}
                      </h2>
                      <button
                        type="button"
                        disabled={!canWrite || busyId === i.id}
                        onClick={() => cycleStatus(i)}
                        title={canWrite ? "点击切换状态：草稿 → 已认证 → 已废弃" : undefined}
                        className={cn("disabled:cursor-default", canWrite && "hover:opacity-80")}
                      >
                        <span className={STATUS_BADGE[i.status]}>
                          {i.status === "certified" && <BadgeCheck className="h-3 w-3" />}
                          {STATUS_LABEL[i.status]}
                        </span>
                      </button>
                      {!i.enabled && <span className="badge-slate">已停用</span>}
                      {i.reviewNeeded && (
                        <span className="badge-violet" title="从旧指标迁移而来，需要人工确认定义与绑定">
                          <TriangleAlert className="h-3 w-3" />
                          待复核
                        </span>
                      )}
                      {!i.available && (
                        <span className="badge-red" title={i.unavailableReason}>
                          <CircleAlert className="h-3 w-3" />
                          不可执行
                        </span>
                      )}
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-slate-400">
                      <span className="font-mono text-slate-500">{i.key}</span>
                      {i.version && <span>版本 {i.version}</span>}
                      <span>生效 {i.effectiveFrom ? formatDate(i.effectiveFrom) : "未设置"}</span>
                      {i.owner && <span>维护人 {i.owner}</span>}
                    </p>
                    {(i.aliases.length > 0 || i.keywords.length > 0 || i.tags.length > 0) && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1">
                        {i.aliases.map((a) => (
                          <span key={`a${a}`} className="badge-blue" title="别名（等价叫法）">
                            别名 · {a}
                          </span>
                        ))}
                        {i.keywords.map((k) => (
                          <span key={`k${k}`} className="badge-slate" title="关键词（检索线索）">
                            {k}
                          </span>
                        ))}
                        {i.tags.map((t) => (
                          <span key={`t${t}`} className="badge-violet" title={`标签 ${t}`}>
                            {tagName.get(t) ?? t}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Switch
                      checked={i.enabled}
                      disabled={!canWrite || busyId === i.id}
                      onChange={(v) => toggleEnabled(i, v)}
                      size="sm"
                      ariaLabel={`${i.enabled ? "停用" : "启用"}「${i.name}」`}
                    />
                    {i.reviewNeeded && canWrite && (
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        disabled={busyId === i.id}
                        onClick={() => void patch(i, { reviewNeeded: false }, `「${i.name}」已标记为复核完成`)}
                        title="确认定义与绑定无误后，清除待复核标记"
                      >
                        复核通过
                      </button>
                    )}
                    {canWrite && (
                      <>
                        <button type="button" className="btn-secondary btn-sm" onClick={() => setModal(toInitial(i))} disabled={busyId === i.id}>
                          <Pencil className="h-3.5 w-3.5" />
                          编辑
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50"
                          onClick={() => void remove(i)}
                          disabled={busyId === i.id}
                          aria-label={`删除「${i.name}」`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* 主体：定义（左，占大头）+ 输入绑定（右） */}
                <div className="grid grid-cols-1 gap-0 md:grid-cols-5">
                  <div className="px-4 py-3 md:col-span-3">
                    <p className="mb-1 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-slate-400">
                      <ScrollText className="h-3 w-3" />
                      业务定义
                    </p>
                    <p className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-slate-700">
                      {i.definition || <span className="text-slate-400">（未填写）</span>}
                    </p>
                  </div>
                  <div className="border-t border-slate-100 px-4 py-3 md:col-span-2 md:border-l md:border-t-0">
                    <p className="mb-1 flex items-center justify-between text-[11px] font-medium uppercase tracking-wide text-slate-400">
                      <span>输入绑定</span>
                      <span className="num normal-case tracking-normal text-slate-400">{i.inputs.length}</span>
                    </p>
                    <InputSummary inputs={i.inputs} emptyText="未绑定输入：无法确定数据来源" />
                    {broken.length > 0 && canWrite && (
                      <button
                        type="button"
                        className="btn-secondary btn-sm mt-2 border-red-200 text-red-700 hover:bg-red-50"
                        onClick={() => setModal(toInitial(i))}
                      >
                        <TriangleAlert className="h-3.5 w-3.5" />
                        重新选择字段
                      </button>
                    )}
                  </div>
                </div>

                {/* 不可执行提示：服务端给的人话原因 */}
                {!i.available && i.unavailableReason && (
                  <div className="flex items-start gap-2 border-t border-red-100 bg-red-50/70 px-4 py-2 text-[12px] text-red-800">
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      不可作为可执行依据：{i.unavailableReason}
                      {broken.length > 0 && canWrite && "。请编辑该口径，为失效的变量重新选择字段（系统不会自动改绑同名字段）。"}
                    </span>
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/*
        key 里编入「当前编辑的是哪条 / 是否新建」：每次打开都重新挂载，
        表单状态由 initial 初始化，不会残留上一次编辑到一半的内容（见 DefinitionModal 的说明）。
      */}
      <DefinitionModal
        key={modal === undefined ? "closed" : modal === null ? "new" : modal.id}
        open={modal !== undefined}
        initial={modal ?? null}
        tagOptions={tagOptions}
        onClose={() => setModal(undefined)}
        onSaved={() => {
          setModal(undefined);
          router.refresh();
        }}
      />
    </div>
  );
}

export type { DefinitionItem, DefinitionTagOption };
