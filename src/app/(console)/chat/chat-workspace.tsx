"use client";

/**
 * 会话式问数工作区
 *
 * 布局（**会话是最外层，不分组、不分项目**）：
 *
 *   ┌ 会话列表 ┐┌──────── 对话流 ────────┐┌ 资产 ┐
 *   │ 今天     ││ 提问                   ││ 第1轮 │
 *   │  · 会话1 ││ ▸ 3 个步骤 · 8.2s      ││ runId │
 *   │  · 会话2 ││ 结论…  [导出卡]         ││ 可用  │
 *   │ 昨天     ││ 提问（追问）            ││ 第2轮 │
 *   └──────────┘└────────────────────────┘└──────┘
 *
 * 右栏只放**资产**（整个会话产出过哪些结果集、现在还活着吗）。
 * 结果本身在对话流里：结论、表格预览、SQL、导出链接都在回答里，
 * 不再用一个「结果」标签把同一件事拆到第二处。
 * 窄屏（< xl）时右栏收成抽屉，避免把对话挤没。
 *
 * **提问前不选库**：默认在当前用户全部可问范围内提问，由 Agent 按业务域和问题内容定位数据。
 * 顶栏只留一个**可选的范围筛选**（知道要查哪个库 / 哪个域时收窄），
 * 以及一行只读的当前范围摘要；「这一轮实际查了哪个库」由每轮结束时的事实给出，见对话流。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Sparkles,
  Send,
  Square,
  MessageSquarePlus,
  MessageSquare,
  Trash2,
  RefreshCw,
  PanelRightClose,
  PanelRightOpen,
  X,
  ListTree,
  Filter,
  ShieldCheck,
  BarChart3,
} from "lucide-react";
import Link from "next/link";
import { cn } from "@/components/ui/cn";
import { MultiSelect } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { formatRelative } from "@/lib/utils";
import { ConversationAssets } from "./conversation-assets";
import { TracePanel } from "./trace-panel";
import { ConversationStream, EmptyState } from "./conversation-stream";
import { useConversationStream } from "./use-conversation-stream";
import type { Conversation, ConversationMode, ProposalView, TaskScope, TurnQuestion, TurnRecord } from "./chat-types";

/** 可选的范围来源：能问的表数量已经按授权算好（没有可问表的库不出现在筛选里） */
type ScopeSource = { id: string; name: string; type: string; tables: number };
type ScopeDomain = { key: string; name: string; tables: number };

export function ChatWorkspace({
  scopeSources,
  scopeDomains,
  askableTables,
  hasModel,
  canManageModel,
  samples,
  initialQuestion,
  initialScope,
  initialConversationId,
  /** 用户是否具备 `catalog:write`：决定「资产治理」模式是否可见（验收标准 1） */
  canGovern,
  /** URL 带入的初始模式（`?mode=govern`，从 /domains、/metadata 跳进来时用） */
  initialMode,
  /** 治理模式的示例问题（与问数的示例不同：它示范的是治理任务的写法） */
  governSamples,
}: {
  /** 范围筛选里可选的库（只含有可问表的库） */
  scopeSources: ScopeSource[];
  /** 范围筛选里可选的业务域 */
  scopeDomains: ScopeDomain[];
  /** 当前用户可问的表总数：0 表示问不出去，输入框直接禁用并说明原因 */
  askableTables: number;
  hasModel: boolean;
  canManageModel: boolean;
  samples: { q: string; tag: string }[];
  initialQuestion: string;
  /** URL 带入的初始范围（`?ds=` / `?domain=`，从数据源页「就这个库提问」进来时用） */
  initialScope: TaskScope;
  initialConversationId?: string;
  canGovern: boolean;
  initialMode?: ConversationMode;
  governSamples: { q: string; tag: string }[];
}) {
  const toast = useToast();
  const { turns, conversationId, running, pendingQuestion, ask, answer, attach, loadConversation, reset, stop, replaceProposal } =
    useConversationStream();

  /**
   * 范围（可选）。空 = 全部可问范围。
   *
   * 这里只决定**检索默认在哪里**，不决定执行：执行落在哪个库由 Agent 每次调
   * `execute_sql` 时自己指定，用户不需要在提问前先想清楚「查哪个库」。
   */
  const [scope, setScope] = useState<TaskScope>(initialScope);
  /**
   * 会话模式（决策 1「显式模式隔离」）。
   *
   * 切到治理模式时**清空当前会话**（`newConversation`）：模式决定工具集与提示词，
   * 也决定历史里是什么内容 —— 把问数的历史喂给治理模型，它会把「查出来的数字」
   * 当成「配置事实」。服务端同样拒绝在同一会话里混跑两种模式（409）。
   */
  const [mode, setMode] = useState<ConversationMode>(canGovern && initialMode === "govern" ? "govern" : "ask");
  const [scopeOpen, setScopeOpen] = useState(false);
  /**
   * 本会话创建时用的范围。
   *
   * 用户中途改了范围就**不能**继续在当前会话里追问：历史里的表可能已经不在新范围里，
   * 模型会照着上一轮的表写 SQL 而范围又说「只看这个库」——两者打架，结论说不清依据。
   * 与旧的「换库立刻清空会话」的区别：这里不丢上下文，只是下一条提问开新会话。
   */
  const [convScope, setConvScope] = useState<TaskScope>(initialScope);
  const [input, setInput] = useState("");
  const [list, setList] = useState<Conversation[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  /**
   * 右栏**只放资产**：整个会话产出过哪些结果集、它们现在还活着吗。
   *
   * 「结果」标签已经去掉：它的内容（结论、表格、SQL、依据）在对话流里本来就有，
   * 拆成两个标签意味着用户要看同一件事得在两处之间来回切。资产是**另一种视角**
   * （回顾整个会话的产出），才值得单独占一块空间。
   */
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

  /**
   * 资产清单的刷新信号：**已完成轮次数**。
   *
   * 用它而不是 `turns.length`：流式过程中轮次一直在变，按轮次刷新会在执行途中反复打接口；
   * 而资产只在一轮**结束后**才可能新增，用「结束轮次数」做 key 恰好卡在这个时机。
   */
  const turnRefreshKey = turns.filter((t) => t.status !== "running").length;
  /** 右栏「资产」标签上的数量：只数有 runId 的（= 真正产出了结果集的轮次） */
  const assetCount = turns.filter((t) => Boolean(t.outcome?.dataset?.runId)).length;

  const hasScope = Boolean(scope.datasourceId || scope.domain);
  const scopeChanged =
    (scope.datasourceId ?? "") !== (convScope.datasourceId ?? "") || (scope.domain ?? "") !== (convScope.domain ?? "");
  /** 范围摘要：没有范围时说清「全部可问范围」——用户要能一眼看出自己在问多大的盘子 */
  const scopeSummary = hasScope
    ? [scope.datasourceName || scopeSources.find((s) => s.id === scope.datasourceId)?.name, scope.domain]
        .filter(Boolean)
        .join(" · ")
    : null;

  /* ---------------------------------------------------------------- 数据 */

  /** 会话列表**按模式取**：两种模式的历史互不混在一起（决策 1） */
  const refreshList = useCallback(() => {
    api<Conversation[]>(`/api/conversations?mode=${mode}`)
      .then(setList)
      .catch(() => {});
  }, [mode]);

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
        const detail = await api<{
          id: string;
          title: string;
          mode?: ConversationMode;
          scope: TaskScope;
          turns: TurnRecord[];
          proposals?: ProposalView[];
        }>(`/api/conversations?id=${id}`);
        loadConversation(detail);
        // 模式以服务端为准：打开一个历史治理会话时，界面要跟着切到治理模式
        if (detail.mode && detail.mode !== mode) setMode(detail.mode);
        // 回放时顶栏显示这个会话当时的范围（不是「用过哪个库」）
        setScope(detail.scope ?? {});
        setConvScope(detail.scope ?? {});
        // 默认展示最后一轮的结果
        const last = detail.turns[detail.turns.length - 1];
        setActiveTurnId(last?.id ?? null);
        setDrawerOpen(false);
        /**
         * 接上「还在跑 / 正等用户回答」的那一轮（典型场景：等答案时刷新了页面）。
         * 不 await：attach 会一直挂着监听流，打开会话不该被它阻塞。
         */
        void attach(id);
      } catch (e) {
        toast.push({ kind: "error", title: "加载会话失败", description: (e as Error).message });
      }
    },
    [attach, loadConversation, mode, running, toast],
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
      if (pendingQuestion) {
        // 正等着回答模型的问题：这时再发一个「新问题」会和正在跑的那一轮抢会话
        toast.push({ kind: "info", title: "请先回答上面的问题", description: "模型正在等你的回答，答完会自动继续" });
        return;
      }
      if (mode === "ask" && askableTables === 0) {
        toast.push({
          kind: "warning",
          title: "当前账号没有任何可问的表",
          description: "需要管理员先接入数据源并给你表授权，见「数据源」与「用户与权限」。",
        });
        return;
      }
      setInput("");
      const res = await ask({
        question: text,
        ...(hasScope ? { scope } : {}),
        mode,
        // 范围变了就不续用旧会话：历史里的表可能已经不在新范围里（见范围筛选里的提示）
        conversationId: scopeChanged ? null : conversationId,
      });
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
    [ask, askableTables, conversationId, hasScope, mode, pendingQuestion, refreshList, running, scope, toast],
  );

  /**
   * 回答模型的提问（`ask_user`）。
   *
   * 走的是「继续执行同一轮」：不新建轮次、不刷新会话列表的问题——
   * turns 表里那条记录本来就是 running，跑完后由服务端落库。
   */
  const reply = useCallback(
    async (q: TurnQuestion, text: string) => {
      const status = await answer(q, text);
      if (status === "error") {
        toast.push({ kind: "error", title: "回答未被接受", description: "可在对话流里查看原因" });
      }
      setTimeout(refreshList, 300);
    },
    [answer, refreshList, toast],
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
    if (!initialQuestion || autoRan.current) return;
    autoRan.current = true;
    /**
     * URL 带入的问题**自动发送一次**（示例题 / 快捷入口），但有三种情况不跑：
     *   - 治理模式开了、可问表为 0：那多半是走 `/domains` 的入口，问题里没有库名，
     *     模型无从下手；让用户看到示例后自己改一句，比让 Agent 空转更有用。
     *   - 没有模型 / 执行中：发了也是失败。
     */
    if (mode === "govern" && askableTables === 0) return;
    void submit(initialQuestion);
    // 只在首次挂载时自动执行 URL 带入的问题
  }, []);

  const newConversation = () => {
    reset();
    setActiveTurnId(null);
    setConvScope(scope);
    setInput("");
    inputRef.current?.focus();
  };

  /**
   * 切换模式。
   *
   * 有内容时**开新会话**而不是就地切换：服务端不允许同一会话混跑两种模式，
   * 就地切换要么被 409 打回，要么（更糟）把问数历史当成治理依据喂给模型。
   */
  const switchMode = (next: ConversationMode) => {
    if (next === mode || running) return;
    setMode(next);
    reset();
    setActiveTurnId(null);
    setInput("");
    setTraceTurnId(null);
    setMainView("chat");
    // 列表由 refreshList 的 mode 依赖自动重取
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

  /**
   * 能不能发。
   *
   * 治理模式**不要求可问表**：治理看的是平台元数据，一个表都没授权的库照样可以
   * 「为这个域写边界说明」。所以 `askableTables === 0` 只挡问数模式。
   */
  const askDisabled = running || !hasModel || (mode === "ask" && askableTables === 0);
  const activeSamples = mode === "govern" ? governSamples : samples;
  const activeTurn = turns.find((t) => t.turnId === activeTurnId) ?? turns[turns.length - 1] ?? null;
  /**
   * 是否有待审批的提案（本轮正等用户点确认）。
   *
   * 与 `pendingQuestion` 并列：都是「这一轮停下来等人」，但用户要做的动作不同 ——
   * 输入框的提示文案要跟着换，否则会催用户去回答一个并不存在的问题。
   */
  const pendingProposal = turns.some((t) => t.status === "waiting" && t.proposals?.some((p) => p.status === "pending"));
  /** 轨迹视图看的那一轮：显式选过就用它，否则跟随当前选中的轮次 */
  const traceTurn = turns.find((t) => t.turnId === traceTurnId) ?? activeTurn;
  const groups = useMemo(() => groupByDay(list), [list]);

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
              {" · "}
              <span className={cn(hasScope && "font-medium text-brand-800")}>{scopeSummary ?? "全部可问范围"}</span>
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {/*
            **模式切换器**（决策 1「显式模式隔离」）。

            只对有 catalog:write 的用户可见（验收标准 1：无权限用户看不到治理模式）。
            两种模式的服务端隔离是硬的（工具集、提示词、会话列表、提案权限），
            这里的切换器只是它的入口，不是唯一的防线。
          */}
          {canGovern && (
            <div
              role="tablist"
              aria-label="会话模式"
              className="flex items-center rounded-lg border border-slate-300 bg-slate-50 p-0.5"
            >
              {(
                [
                  { key: "ask", label: "智能问数", icon: BarChart3, title: "用自然语言查数据" },
                  { key: "govern", label: "资产治理", icon: ShieldCheck, title: "对话式配置治理资产：改动以提案形式交你确认" },
                ] as const
              ).map((m) => {
                const Icon = m.icon;
                const active = mode === m.key;
                return (
                  <button
                    key={m.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    disabled={running}
                    title={running ? "执行中不能切换模式" : m.title}
                    onClick={() => switchMode(m.key)}
                    className={cn(
                      "flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium transition-colors disabled:opacity-50",
                      active ? "bg-white text-brand-900 shadow-sm ring-1 ring-slate-200" : "text-slate-500 hover:text-slate-800",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {m.label}
                  </button>
                );
              })}
            </div>
          )}
          {/* 范围筛选是问数概念：治理模式看的是平台元数据，不按「可问表」收窄 */}
          <div className={cn("relative", mode === "govern" && "hidden")}>
            <button
              type="button"
              onClick={() => setScopeOpen((v) => !v)}
              aria-expanded={scopeOpen}
              aria-label="范围筛选"
              title={hasScope ? `当前范围：${scopeSummary}（点击调整）` : "默认在全部可问范围内提问，点击可收窄"}
              className={cn("btn-secondary btn-sm", hasScope && "border-brand-300 bg-brand-50/60 text-brand-900")}
            >
              <Filter className="h-3.5 w-3.5" />
              {hasScope ? "已收窄范围" : "全部可问范围"}
            </button>
            {scopeOpen && (
              <div className="absolute right-0 z-40 mt-1.5 w-[300px] rounded-xl border border-slate-200 bg-white p-3 shadow-pop animate-fade-in">
                <p className="mb-2 text-[11.5px] leading-relaxed text-slate-500">
                  默认在全部可问范围内提问，Agent 按业务域和问题内容自己定位数据。
                  只有明确知道要查哪个库 / 哪个域时才收窄。
                </p>
                <label className="mb-1 block text-[11.5px] font-medium text-slate-600">数据源</label>
                <MultiSelect
                  value={scope.datasourceId ? [scope.datasourceId] : []}
                  onChange={(v) => {
                    const id = v[v.length - 1] ?? "";
                    const src = scopeSources.find((x) => x.id === id);
                    setScope((prev) => ({ ...prev, datasourceId: src?.id, datasourceName: src?.name }));
                  }}
                  options={scopeSources.map((s) => ({
                    value: s.id,
                    label: s.name,
                    hint: `${s.type.toUpperCase()} · ${s.tables} 张可问表`,
                  }))}
                  placeholder="不限（全部可问的数据源）"
                  ariaLabel="范围筛选：数据源"
                />
                <label className="mb-1 mt-2.5 block text-[11.5px] font-medium text-slate-600">业务域</label>
                <MultiSelect
                  value={scope.domain ? [scope.domain] : []}
                  onChange={(v) => {
                    const key = v[v.length - 1] ?? "";
                    setScope((prev) => ({ ...prev, domain: key || undefined }));
                  }}
                  options={scopeDomains.map((d) => ({ value: d.key, label: d.name, hint: `${d.tables} 张可问表` }))}
                  placeholder="不限（全部业务域）"
                  ariaLabel="范围筛选：业务域"
                />
                <div className="mt-3 flex items-center justify-between">
                  <button
                    type="button"
                    className="text-[12px] text-slate-500 hover:text-slate-800 disabled:opacity-40"
                    onClick={() => setScope({})}
                    disabled={!hasScope}
                  >
                    清空（回到全部）
                  </button>
                  <button type="button" className="btn-primary btn-sm" onClick={() => setScopeOpen(false)}>
                    完成
                  </button>
                </div>
                {/*
                  范围换了、而当前会话已经跑过：提示下一条会开新会话。
                  与旧的「换库立刻清空会话」不同：这里不会在用户没心理准备时丢掉上下文，
                  但也不假装追问能跨范围（历史里用的表可能已经不在新范围里）。
                */}
                {turns.length > 0 && (
                  <p className="mt-2 text-[11px] leading-relaxed text-amber-800">
                    改动范围后，下一条提问会在新会话里开始（旧会话保留）。
                  </p>
                )}
              </div>
            )}
          </div>
          <button type="button" className="btn-secondary btn-sm" onClick={newConversation}>
            <MessageSquarePlus className="h-3.5 w-3.5" />
            新会话
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm xl:inline-flex"
            onClick={() => (narrow ? setDrawerOpen(true) : setPanelOpen((v) => !v))}
            aria-label={narrow ? "打开资产面板" : panelOpen ? "收起资产面板" : "展开资产面板"}
            title={narrow ? "打开资产面板" : panelOpen ? "收起资产面板" : "展开资产面板"}
          >
            {panelOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* 治理模式说明条：用户必须清楚「这个模式的产出是提案，不是直接改」 */}
      {mode === "govern" && (
        <div className="flex items-start gap-2 border-b border-brand-200 bg-brand-50/60 px-4 py-2 text-[12.5px] leading-relaxed text-brand-900 sm:px-6 lg:px-7">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            <strong className="font-semibold">资产治理模式</strong>：Agent 只读平台元数据，
            <strong className="font-semibold">任何改动都会先以提案卡形式给你确认</strong>，确认前不会触碰任何配置。
            提案确认后可在卡片上「撤销此次变更」。
          </span>
        </div>
      )}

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
                samples={activeSamples}
                onPick={(q) => {
                  if (askDisabled) return;
                  void submit(q);
                }}
              />
            ) : (
              <ConversationStream
                turns={turns}
                running={running}
                pendingQuestion={pendingQuestion}
                onAnswer={(q, text) => void reply(q, text)}
                onProposalChange={replaceProposal}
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
                if (pendingQuestion) {
                  const text = input.trim();
                  if (!text) return;
                  setInput("");
                  void reply(pendingQuestion, text);
                  return;
                }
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
                      if (pendingQuestion) {
                        const text = input.trim();
                        if (!text) return;
                        setInput("");
                        void reply(pendingQuestion, text);
                      } else {
                        void submit(input);
                      }
                    }
                  }}
                  rows={1}
                  placeholder={
                    pendingQuestion
                      ? "回答上面的问题后按 Enter 发送"
                      : pendingProposal
                        ? "请先在上方的提案卡上确认或取消（也可以在这里补充要求）"
                        : mode === "govern"
                        ? turns.length > 0
                          ? "接着说治理需求，例如：把这个业务域的说明补上边界"
                          : "描述要治理什么，例如：帮我完善「公有数据」业务域的描述和核心实体"
                        : askableTables === 0
                          ? "当前账号没有可问的表，需要先由管理员接入数据源并授权"
                          : turns.length > 0
                            ? "接着追问，例如：那上个月呢"
                            : "描述想查什么，例如：上月各品类退货率是多少"
                  }
                  className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[13.5px] leading-relaxed outline-none placeholder:text-slate-400"
                  aria-label="输入问题"
                />
                {pendingQuestion ? null : running ? (
                  <button type="button" className="btn-secondary h-9 shrink-0 px-3" onClick={stop}>
                    <Square className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">停止</span>
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={pendingQuestion ? !input.trim() : askDisabled || !input.trim()}
                    className="btn-primary h-9 shrink-0 px-3"
                  >
                    <Send className="h-4 w-4" />
                    <span className="hidden sm:inline">{pendingQuestion ? "回答" : "发送"}</span>
                  </button>
                )}
              </div>
              <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-slate-400">
                <span>
                  <span className="kbd">Enter</span> 发送 · <span className="kbd">Shift</span>+<span className="kbd">Enter</span> 换行
                </span>
                <span className="hidden sm:inline">
                  {mode === "govern" ? "治理模式下 Agent 只读平台元数据，改动一律以提案形式让你确认" : "同一会话内自动带上历史，追问不必重复描述"}
                </span>
              </div>
            </form>
          </div>
        </div>

        {/* 右：资产（整个会话的产出台账） */}
        {/*
          面板出现条件：**有资产才出现**。
          结果标签已经去掉，所以「这一轮有没有结果」不再决定右栏在不在 ——
          没产出过结果集的会话开一块空栏只是占地方。
        */}
        {panelOpen && !narrow && assetCount > 0 && (
          <aside className="hidden w-[400px] shrink-0 flex-col overflow-y-auto border-l border-slate-200 bg-slate-50/60 xl:flex">
            <div className="sticky top-0 z-10 border-b border-slate-200 bg-white px-3.5">
              <div className="flex items-center justify-between gap-2 py-2">
                <h2 className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-slate-500">
                  资产
                  {assetCount > 0 && <span className="num text-[10.5px] font-normal text-slate-400">{assetCount}</span>}
                </h2>
                <button type="button" onClick={() => setPanelOpen(false)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600" aria-label="关闭资产面板">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <div className="p-3">
              <ConversationAssets
                conversationId={conversationId}
                refreshKey={turnRefreshKey}
                currentTurnId={activeTurnId}
              />
            </div>
          </aside>
        )}
      </div>

      {/* 窄屏抽屉：同样只放资产 */}
      {narrow && drawerOpen && (
        <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/30 xl:hidden" onClick={() => setDrawerOpen(false)}>
          <div
            className="flex h-full w-[min(440px,92vw)] flex-col overflow-y-auto bg-white shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sticky top-0 z-10 border-b border-slate-200 bg-white px-3.5">
              <div className="flex items-center justify-between gap-2 py-2">
                <h2 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">资产</h2>
                <button type="button" onClick={() => setDrawerOpen(false)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600" aria-label="关闭资产面板">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <div className="p-3">
              <ConversationAssets conversationId={conversationId} refreshKey={turnRefreshKey} currentTurnId={activeTurnId} />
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
