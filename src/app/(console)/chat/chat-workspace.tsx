"use client";

/**
 * 会话式问数工作区
 *
 * 布局（**会话是最外层，不分组、不分项目**）：
 *
 *   ┌ 会话列表 ┐┌──────── 对话流 ────────┐┌ 结果面板 ┐
 *   │ 今天     ││ 提问                   ││ 数据表   │
 *   │  · 会话1 ││ ▸ 3 个步骤 · 8.2s      ││ 图表     │
 *   │  · 会话2 ││ 结论…  [查看结果]       ││ SQL/依据 │
 *   │ 昨天     ││ 提问（追问）            ││          │
 *   └──────────┘└────────────────────────┘└──────────┘
 *
 * 右栏是「伴随面板」：点哪一轮的「查看结果」就展示哪一轮，不打断对话流。
 * 窄屏（< xl）时右栏收成抽屉，避免把对话挤没。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Sparkles,
  Send,
  Square,
  Database,
  MessageSquarePlus,
  MessageSquare,
  Trash2,
  RefreshCw,
  PanelRightClose,
  PanelRightOpen,
  X,
  ListTree,
  Table2,
} from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ui/cn";
import { Select } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { formatRelative } from "@/lib/utils";
import { ResultPanel } from "./result-panel";
import { ConversationAssets } from "./conversation-assets";
import { TracePanel } from "./trace-panel";
import { ConversationStream, EmptyState } from "./conversation-stream";
import { useConversationStream } from "./use-conversation-stream";
import type { Conversation, TaskOutcome, TurnRecord } from "./chat-types";

type Source = { id: string; name: string; type: string; status: string; tables: number; accessible: boolean };

export function ChatWorkspace({
  sources,
  hasModel,
  canManageModel,
  samples,
  initialQuestion,
  initialDatasourceId,
  initialConversationId,
}: {
  sources: Source[];
  hasModel: boolean;
  canManageModel: boolean;
  samples: { q: string; tag: string }[];
  initialQuestion: string;
  initialDatasourceId: string;
  initialConversationId?: string;
}) {
  const toast = useToast();
  const { turns, conversationId, running, ask, loadConversation, reset, stop } = useConversationStream();

  const [dsId, setDsId] = useState(initialDatasourceId);
  const [input, setInput] = useState("");
  const [list, setList] = useState<Conversation[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  /**
   * 右栏标签：「结果」看当前这一轮，「资产」看整个会话产出过什么。
   * 两者是同一份数据的两种粒度，放同一个窄栏里切换，不额外抢一块屏幕。
   */
  const [panelTab, setPanelTab] = useState<"result" | "assets">("result");
  /**
   * 主区视图：对话 / 轨迹。
   *
   * 轨迹是「这一轮 Agent 到底调了什么」的详情，与对话是同一份内容的两个视角，
   * 所以放在**同一个区域**用标签页切换（参照 DSH），而不是塞到右侧窄栏里 ——
   * 轨迹列表 + 详情需要横向空间，440px 根本放不下。
   */
  const [mainView, setMainView] = useState<"chat" | "trace">("chat");
  /** 轨迹视图当前看的是哪一轮（默认跟随后面选中的轮次） */
  const [traceTurnId, setTraceTurnId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const autoRan = useRef(false);

  const activeSource = sources.find((s) => s.id === dsId);

  /**
   * 资产清单的刷新信号：**已完成轮次数**。
   *
   * 用它而不是 `turns.length`：流式过程中轮次一直在变，按轮次刷新会在执行途中反复打接口；
   * 而资产只在一轮**结束后**才可能新增，用「结束轮次数」做 key 恰好卡在这个时机。
   */
  const turnRefreshKey = turns.filter((t) => t.status !== "running").length;
  /** 右栏「资产」标签上的数量：只数有 runId 的（= 真正产出了结果集的轮次） */
  const assetCount = turns.filter((t) => Boolean(t.outcome?.dataset?.runId)).length;

  /* ---------------------------------------------------------------- 数据 */

  const refreshList = useCallback(() => {
    api<Conversation[]>("/api/conversations")
      .then(setList)
      .catch(() => {});
  }, []);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < 1280);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  /** 打开一个会话（回放） */
  const openConversation = useCallback(
    async (id: string) => {
      if (running) return;
      try {
        const detail = await api<{ id: string; title: string; datasourceId: string | null; turns: TurnRecord[] }>(
          `/api/conversations?id=${id}`,
        );
        loadConversation(detail);
        if (detail.datasourceId) setDsId(detail.datasourceId);
        // 默认展示最后一轮的结果
        const last = detail.turns[detail.turns.length - 1];
        setActiveTurnId(last?.id ?? null);
        setDrawerOpen(false);
      } catch (e) {
        toast.push({ kind: "error", title: "加载会话失败", description: (e as Error).message });
      }
    },
    [loadConversation, running, toast],
  );

  // URL 里带会话 id 时直接打开
  useEffect(() => {
    if (initialConversationId) void openConversation(initialConversationId);
    // 只在首次挂载时执行
  }, []);

  /* ---------------------------------------------------------------- 提交 */

  const submit = useCallback(
    async (question: string) => {
      const text = question.trim();
      if (!text || running) return;
      if (!dsId) {
        toast.push({ kind: "warning", title: "请先选择数据源" });
        return;
      }
      setInput("");
      const res = await ask({ question: text, datasourceId: dsId, conversationId });
      // 新一轮的结果默认在右栏展示
      setActiveTurnId((prev) => (res.conversationId ? (lastTurnIdRef.current ?? prev) : prev));
      /**
       * 刷新会话列表要**等一轮真正落库之后**。
       *
       * SSE 的 done 事件先于服务端 `finishTurn` 写完 turns 表到达前端，
       * 立刻刷新会读到「本轮还没落库」的快照 —— 列表里显示「0 轮」（实测）。
       * 稍等一拍再刷，代价可忽略。
       */
      setTimeout(refreshList, 300);
      if (res.status === "error") {
        toast.push({ kind: "error", title: "本轮失败", description: "可在对话流里查看原因" });
      }
    },
    [ask, conversationId, dsId, refreshList, running, toast],
  );

  // 让 submit 能读到「刚结束的那一轮 id」
  const lastTurnIdRef = useRef<string | null>(null);
  useEffect(() => {
    const last = turns[turns.length - 1];
    if (last) lastTurnIdRef.current = last.turnId;
  }, [turns]);

  // 每轮开始时把右栏切到这一轮
  useEffect(() => {
    const live = turns.find((t) => t.status === "running");
    if (live) {
      setActiveTurnId(live.turnId);
      if (narrow) setDrawerOpen(false);
    }
  }, [turns, narrow]);

  // 打开会话 / 新一轮开始时贴底：对话流默认应停在最新一轮
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [activeTurnId, turns.length]);

  useEffect(() => {
    if (initialQuestion && !autoRan.current) {
      autoRan.current = true;
      void submit(initialQuestion);
    }
    // 只在首次挂载时自动执行 URL 带入的问题
  }, []);

  const newConversation = () => {
    reset();
    setActiveTurnId(null);
    setInput("");
    inputRef.current?.focus();
  };

  const removeConversation = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await api(`/api/conversations?id=${id}`, { method: "DELETE" });
      setList((l) => l.filter((c) => c.id !== id));
      if (conversationId === id) newConversation();
    } catch (err) {
      toast.push({ kind: "error", title: "删除失败", description: (err as Error).message });
    }
  };

  /* ---------------------------------------------------------------- 派生 */

  const activeTurn = turns.find((t) => t.turnId === activeTurnId) ?? turns[turns.length - 1] ?? null;
  /** 轨迹视图看的那一轮：显式选过就用它，否则跟随当前选中的轮次 */
  const traceTurn = turns.find((t) => t.turnId === traceTurnId) ?? activeTurn;
  const activeOutcome: Partial<TaskOutcome> = activeTurn?.outcome ?? {};
  const activeRunning = activeTurn?.status === "running";
  /**
   * 右栏只在**这一轮结束后**才有意义：
   * 执行中成果是分批到达的（先依据、后数据、最后结论），中途打开会只看到半截依据，
   * 让用户以为结论丢了。执行中让对话流里的实时摘要承担进度展示。
   */
  const hasOutcome = !activeRunning && Boolean(
    activeOutcome.summary || activeOutcome.dataset || activeOutcome.query || activeOutcome.evidence,
  );
  const groups = useMemo(() => groupByDay(list), [list]);
  const askDisabled = running || !hasModel || !activeSource?.accessible;

  return (
    <div className="-mx-4 -my-5 flex h-[calc(100vh-2.5rem)] flex-col sm:-mx-6 lg:-mx-7">
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-2.5 sm:px-6 lg:px-7">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-brand-700 to-brand-500 text-white shadow-sm">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h1 className="truncate text-[15px] font-semibold leading-tight">
              {currentTitle(list, conversationId) ?? "智能问数"}
            </h1>
            <p className="truncate text-[11.5px] text-slate-500">
              {turns.length > 0 ? `${turns.length} 轮 · 追问会自动带上上文` : "描述想查什么，Agent 自主选表与校验口径"}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Database className="h-4 w-4 text-slate-400" />
            <Select
              width="w-[190px]"
              value={dsId}
              onChange={(v) => {
                setDsId(v);
                // 换数据源意味着上下文失效：新会话更安全
                if (turns.length > 0) newConversation();
              }}
              options={sources.map((s) => ({
                value: s.id,
                label: `${s.name}${s.accessible ? "" : "（无授权）"}`,
                hint: `${s.type.toUpperCase()} · ${s.tables} 张表`,
              }))}
              ariaLabel="选择数据源"
            />
          </div>
          <button type="button" className="btn-secondary btn-sm" onClick={newConversation}>
            <MessageSquarePlus className="h-3.5 w-3.5" />
            新会话
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm hidden xl:inline-flex"
            onClick={() => setPanelOpen((v) => !v)}
            aria-label={panelOpen ? "收起结果面板" : "展开结果面板"}
            title={panelOpen ? "收起结果面板" : "展开结果面板"}
          >
            {panelOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {!hasModel && (
        <div className="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-[12.5px] text-amber-900 sm:px-6 lg:px-7">
          <span>
            尚未配置可用的大模型。
            {canManageModel ? (
              <Link href="/admin/models" className="ml-1 font-medium underline">
                前往「模型管理」配置 →
              </Link>
            ) : (
              " 请联系管理员在「模型管理」中添加。"
            )}
          </span>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* 左：会话列表（按时间分组、不分项目） */}
        <aside className="hidden w-[236px] shrink-0 flex-col border-r border-slate-200 bg-white lg:flex">
          <div className="flex items-center justify-between px-3.5 py-2.5">
            <h2 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">会话</h2>
            <button
              type="button"
              onClick={refreshList}
              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              aria-label="刷新会话列表"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto px-2 pb-3">
            {list.length === 0 && <p className="px-2 py-6 text-center text-[12px] text-slate-400">还没有会话</p>}
            {groups.map((g) => (
              <div key={g.label} className="mb-2">
                <p className="px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400">{g.label}</p>
                <ul className="space-y-0.5">
                  {g.items.map((c) => {
                    const active = c.id === conversationId;
                    return (
                      <li key={c.id}>
                        <div
                          role="button"
                          tabIndex={0}
                          onClick={() => void openConversation(c.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") void openConversation(c.id);
                          }}
                          className={cn(
                            "group relative cursor-pointer rounded-lg px-2.5 py-2 transition-colors",
                            active ? "bg-brand-50/70 ring-1 ring-brand-200" : "hover:bg-slate-50",
                          )}
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[12.5px] font-medium text-slate-800">{c.title}</span>
                          </div>
                          <p className="mt-0.5 line-clamp-1 text-[11.5px] leading-snug text-slate-500">
                            {c.lastSummary || "尚未开始"}
                          </p>
                          <p className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-slate-400">
                            {c.turnCount} 轮
                            <span>·</span>
                            {formatRelative(c.updatedAt)}
                          </p>
                          <button
                            type="button"
                            onClick={(e) => void removeConversation(c.id, e)}
                            className="absolute right-1.5 top-1.5 hidden rounded p-1 text-slate-400 hover:bg-white hover:text-red-600 group-hover:block"
                            aria-label="删除会话"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </aside>

        {/* 中：对话 / 轨迹（标签页切换） */}
        <div className="flex min-w-0 flex-1 flex-col">
          {turns.length > 0 && (
            <div className="flex items-center gap-1 border-b border-slate-200 bg-white px-3 pt-1 sm:px-4">
              {(
                [
                  { key: "chat", label: "对话", icon: MessageSquare },
                  { key: "trace", label: "轨迹", icon: ListTree, count: traceTurn?.trace.length ?? 0 },
                ] as const
              ).map((t) => {
                const Icon = t.icon;
                const active = mainView === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setMainView(t.key)}
                    className={cn(
                      "-mb-px inline-flex h-9 items-center gap-1.5 border-b-2 px-3 text-[13px] font-medium transition-colors",
                      active ? "border-brand-800 text-brand-800" : "border-transparent text-slate-500 hover:text-slate-800",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {t.label}
                    {"count" in t && t.count > 0 && (
                      <span className="num rounded bg-slate-100 px-1 text-[10.5px] text-slate-500">{t.count}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {mainView === "trace" ? (
            <div className="min-h-0 flex-1 overflow-hidden">
              <TracePanel
                items={traceTurn?.trace ?? []}
                totalMs={traceTurn ? traceTurn.durationMs || elapsedOf(traceTurn) : 0}
                title={traceTurn?.question ?? ""}
                onClose={() => setMainView("chat")}
              />
            </div>
          ) : (
          <div ref={scrollRef} className="flex-1 overflow-y-auto">
            {turns.length === 0 ? (
              <EmptyState
                samples={samples}
                onPick={(q) => {
                  if (askDisabled) return;
                  void submit(q);
                }}
              />
            ) : (
              <ConversationStream
                turns={turns}
                running={running}
                activeTurnId={activeTurn?.turnId ?? null}
                onOpenResult={(id) => {
                  setActiveTurnId(id);
                  if (narrow) setDrawerOpen(true);
                  else setPanelOpen(true);
                }}
                onOpenTrace={(id) => {
                  setTraceTurnId(id);
                  setMainView("trace");
                }}
                containerRef={scrollRef}
              />
            )}
          </div>
          )}

          {/* 输入区 */}
          <div className="border-t border-slate-200 bg-white px-3 py-3 sm:px-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submit(input);
              }}
              className="mx-auto max-w-3xl"
            >
              <div className="flex items-end gap-2 rounded-xl border border-slate-300 bg-white p-1.5 transition-shadow focus-within:border-brand-700 focus-within:ring-[3px] focus-within:ring-brand-800/15">
                <textarea
                  ref={inputRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submit(input);
                    }
                  }}
                  rows={1}
                  placeholder={
                    activeSource?.accessible
                      ? turns.length > 0
                        ? "接着追问，例如：那上个月呢"
                        : "描述想查什么，例如：统计某张表近 30 天的记录数趋势"
                      : "当前账号在此数据源上没有可访问的表"
                  }
                  className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[13.5px] leading-relaxed outline-none placeholder:text-slate-400"
                  aria-label="输入问题"
                />
                {running ? (
                  <button type="button" className="btn-secondary h-9 shrink-0 px-3" onClick={stop}>
                    <Square className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">停止</span>
                  </button>
                ) : (
                  <button type="submit" disabled={askDisabled || !input.trim()} className="btn-primary h-9 shrink-0 px-3">
                    <Send className="h-4 w-4" />
                    <span className="hidden sm:inline">发送</span>
                  </button>
                )}
              </div>
              <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-slate-400">
                <span>
                  <span className="kbd">Enter</span> 发送 · <span className="kbd">Shift</span>+<span className="kbd">Enter</span> 换行
                </span>
                <span className="hidden sm:inline">同一会话内自动带上历史，追问不必重复描述</span>
              </div>
            </form>
          </div>
        </div>

                        {/* 右：结果面板（数据 / SQL / 依据） */}
        {/*
          面板出现条件放宽到「有结果 或 有资产」：只看资产（回顾历史产出）时，
          当前轮没有结果也不该让整个右栏消失。
        */}
        {panelOpen && !narrow && (hasOutcome || assetCount > 0) && (
          <aside className="hidden w-[400px] shrink-0 flex-col overflow-y-auto border-l border-slate-200 bg-slate-50/60 xl:flex">
            <div className="sticky top-0 z-10 border-b border-slate-200 bg-white px-3.5">
              <div className="flex items-center justify-between gap-2 pt-2">
                <div className="flex items-center gap-0.5" role="tablist" aria-label="结果面板视图">
                  <TabButton active={panelTab === "result"} onClick={() => setPanelTab("result")}>
                    结果
                  </TabButton>
                  <TabButton active={panelTab === "assets"} onClick={() => setPanelTab("assets")}>
                    资产
                    {assetCount > 0 && <span className="num ml-1 text-[10px] font-normal text-slate-400">{assetCount}</span>}
                  </TabButton>
                </div>
                <button type="button" onClick={() => setPanelOpen(false)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600" aria-label="关闭结果面板">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              {panelTab === "result" && activeTurn && (
                <p className="pb-2 pt-1 line-clamp-1 text-[12px] text-slate-600">{activeTurn.question}</p>
              )}
            </div>
            <div className="p-3">
              {panelTab === "result" ? (
                <ResultPanel outcome={activeOutcome} />
              ) : (
                <ConversationAssets
                  conversationId={conversationId}
                  refreshKey={turnRefreshKey}
                  currentTurnId={activeTurnId}
                  onOpenTurn={(turnId) => {
                    setActiveTurnId(turnId);
                    setPanelTab("result");
                  }}
                />
              )}
            </div>
          </aside>
        )}
      </div>

            {/* 窄屏抽屉：只放结果（轨迹在主区切换，不需要抽屉） */}
      {narrow && drawerOpen && (
        <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/30 xl:hidden" onClick={() => setDrawerOpen(false)}>
          <div
            className="flex h-full w-[min(440px,92vw)] flex-col overflow-y-auto bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <ResultPanelHeader
              turn={activeTurn}
              tab={panelTab}
              onTabChange={setPanelTab}
              assetCount={assetCount}
              onClose={() => setDrawerOpen(false)}
            />
            <div className="p-3">
              {panelTab === "result" ? (
                hasOutcome ? (
                  <ResultPanel outcome={activeOutcome} />
                ) : (
                  <p className="py-10 text-center text-[12px] text-slate-400">这一轮还没有结果</p>
                )
              ) : (
                <ConversationAssets
                  conversationId={conversationId}
                  refreshKey={turnRefreshKey}
                  currentTurnId={activeTurnId}
                  onOpenTurn={(turnId) => {
                    setActiveTurnId(turnId);
                    setPanelTab("result");
                  }}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 小组件 */

/** 这一轮已运行的毫秒数：运行中用本地时钟，结束后用服务端记录的耗时 */
function elapsedOf(turn: { startedAt: number; status: string; durationMs: number }): number {
  if (turn.status !== "running") return turn.durationMs;
  return Math.max(0, Date.now() - turn.startedAt);
}

function ResultPanelHeader({
  turn,
  tab,
  onTabChange,
  assetCount,
  onClose,
}: {
  turn: { question: string; status: string } | null;
  tab: "result" | "assets";
  onTabChange: (t: "result" | "assets") => void;
  assetCount: number;
  onClose: () => void;
}) {
  return (
    <div className="sticky top-0 z-10 border-b border-slate-200 bg-white px-3.5">
      <div className="flex items-center justify-between gap-2 pt-2">
        <div className="flex items-center gap-0.5" role="tablist" aria-label="结果面板视图">
          <TabButton active={tab === "result"} onClick={() => onTabChange("result")}>
            结果
          </TabButton>
          <TabButton active={tab === "assets"} onClick={() => onTabChange("assets")}>
            资产
            {assetCount > 0 && <span className="num ml-1 text-[10px] font-normal text-slate-400">{assetCount}</span>}
          </TabButton>
        </div>
        <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600" aria-label="关闭结果面板">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {tab === "result" && turn && <p className="pb-2 pt-1 line-clamp-1 text-[12px] text-slate-600">{turn.question}</p>}
    </div>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "rounded-t-md border-b-2 px-2 py-1.5 text-[12px] font-semibold transition-colors",
        active ? "border-brand-600 text-slate-800" : "border-transparent text-slate-400 hover:text-slate-600",
      )}
    >
      {children}
    </button>
  );
}

/** 当前会话标题（列表里找不到时回落到「智能问数」） */
function currentTitle(list: Conversation[], id: string | null): string | null {
  if (!id) return null;
  return list.find((c) => c.id === id)?.title ?? null;
}

/** 按「今天 / 昨天 / 过去 7 天 / 更早」分组 */
function groupByDay(list: Conversation[]): { label: string; items: Conversation[] }[] {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const buckets: Record<string, Conversation[]> = { 今天: [], 昨天: [], "过去 7 天": [], 更早: [] };
  for (const c of list) {
    const t = c.updatedAt;
    if (t >= startOfToday) buckets["今天"].push(c);
    else if (t >= startOfToday - 86400) buckets["昨天"].push(c);
    else if (t >= startOfToday - 86400 * 7) buckets["过去 7 天"].push(c);
    else buckets["更早"].push(c);
  }
  return Object.entries(buckets)
    .filter(([, items]) => items.length > 0)
    .map(([label, items]) => ({ label, items }));
}
