"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import {
  Sparkles,
  Send,
  Loader2,
  ChevronDown,
  ChevronRight,
  Code2,
  ShieldCheck,
  Database,
  Table2,
  BarChart3,
  AlertTriangle,
  Info,
  Clock,
  Copy,
  Check,
  MessageSquarePlus,
  Lock,
  Filter,
  EyeOff,
  Settings2,
  Lightbulb,
  RefreshCw,
  Download,
  ListTree,
  MessageSquare,
} from "lucide-react";
import Link from "next/link";
import {
  ResponsiveContainer,
  LineChart as RLineChart,
  Line,
  BarChart,
  Bar,
  PieChart as RPieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from "recharts";
import { api, useToast } from "@/components/ui/toast";
import { Select } from "@/components/ui/select";
import { cn } from "@/components/ui/cn";
import { formatNumber } from "@/lib/utils";
import { TracePanel } from "./trace-panel";
import { ClarifyCard } from "./clarify-card";
import { SessionTrace, type Turn } from "./session-trace";
import type { AskResult, SourceItem as Source, PolicyPanel, Conversation } from "./types";

type ChatItem =
  | { kind: "user"; id: string; text: string }
  | {
      kind: "assistant";
      id: string;
      result: AskResult;
      /** HITL：用户在这张澄清卡片上的作答（已回答则卡片只读） */
      clarifyAnswer?: { selected: string[]; text: string } | null;
      /** 历史回放：澄清卡片只读 */
      clarifyReadonly?: boolean;
    };

/* ------------------------------------------------------------------ 主组件 */

/**
 * 读序修复：一条回答（尤其是澄清卡片）必须挂在它对应的**提问下面**。
 *
 * 历史库里可能存在「回答先落库、提问后落库」的旧轮次 —— 澄清常在 1 秒内返回，
 * 而用户消息当时由 API 先行落库，于是 assistant 的 seq 反而更小。按 seq 读出来
 * 就是「澄清卡片 → 用户提问」，读起来像「还没问就先来问你用哪张表」。
 *
 * 旧数据不重写（无法准确判断归属），只在渲染前把这类回答下移一位，
 * 落到紧随其后的提问之后；没有对应提问的回答原样保留。
 */
function repairTimeline(items: ChatItem[]): ChatItem[] {
  const out = items.slice();
  for (let i = 0; i < out.length - 1; i++) {
    const cur = out[i];
    const next = out[i + 1];
    if (cur.kind !== "assistant" || next.kind !== "user") continue;
    const asksSame = Boolean(cur.result.question) && next.text.startsWith(cur.result.question.trim());
    if (asksSame) {
      out[i] = next;
      out[i + 1] = cur;
    }
  }
  return out;
}

/** 召回置信度文案：仅作提示，不代表结果对错 */
const CONFIDENCE_LABEL: Record<string, string> = { high: "高", medium: "中", low: "低" };

export function AskWorkspace({
  user,
  sources,
  hasModel,
  canManageModel,
  samples,
  initialQuestion,
  initialDatasourceId,
}: {
  user: { id: string; name: string; isAdmin: boolean };
  sources: Source[];
  hasModel: boolean;
  canManageModel: boolean;
  samples: { q: string; tag: string }[];
  initialQuestion: string;
  initialDatasourceId: string;
}) {
  const toast = useToast();
  const [dsId, setDsId] = useState(initialDatasourceId);
  const [input, setInput] = useState(initialQuestion);
  const [items, setItems] = useState<ChatItem[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(false);
  const [policy, setPolicy] = useState<PolicyPanel | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  /** 会话级视图：对话 / 轨迹 */
  const [view, setView] = useState<"chat" | "trace">("chat");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const autoRan = useRef(false);

  const loadConversations = () =>
    api<Conversation[]>("/api/ask?what=conversations")
      .then(setConversations)
      .catch(() => {});

  useEffect(() => {
    void loadConversations();
  }, []);

  useEffect(() => {
    if (!dsId) return;
    api<PolicyPanel>(`/api/ask?what=policy&datasourceId=${dsId}`)
      .then(setPolicy)
      .catch(() => setPolicy(null));
  }, [dsId]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [items.length, loading]);

  // 供“示例问题”与外部链接直接带参数触发
  useEffect(() => {
    if (initialQuestion && !autoRan.current) {
      autoRan.current = true;
      void submit(initialQuestion);
    }
    // 仅在首次挂载时自动执行 URL 中带入的问题
  }, []);


  /**
   * 提交问题。
   *
   * clarifyAnswer 非空 = 在澄清卡片上作答：原问题已在时间线上，默认不再追加提问气泡；
   * appendQuestion 可覆盖这个判断（卡片上方没有提问时要把问题补回去）。
   */
  async function submit(
    question: string,
    clarifyAnswer?: { selected: string[]; text: string } | null,
    opts?: { appendQuestion?: boolean },
  ) {
    const text = question.trim();
    if (!text || loading) return;
    if (!dsId) {
      toast.push({ kind: "warning", title: "请先选择数据源" });
      return;
    }
    setInput("");
    const userId = `u_${Date.now()}`;
    const appendQuestion = opts?.appendQuestion ?? !clarifyAnswer;
    /**
     * 提问与「分析中」在同一次更新里进时间线，回答到达时只 append 一条助手消息 ——
     * 中间不会出现「回答已经渲染、提问还没渲染」的瞬间。
     */
    if (appendQuestion) {
      setItems((prev) => [...prev, { kind: "user", id: userId, text }]);
    }
    setLoading(true);
    try {
      const res = await api<AskResult>("/api/ask", {
        method: "POST",
        body: JSON.stringify({
          question: text,
          conversationId,
          datasourceId: dsId,
          clarifyAnswer: clarifyAnswer ?? null,
        }),
      });
      setConversationId(res.conversationId);
      /**
       * 回答必须紧跟在提问之后。正常轮次的提问气泡在 setLoading 前就已 append；
       * 若没 append（例如在只读的历史澄清卡片上提交），就在这里补一条，
       * 否则回答会直接吊在上一轮上面，读起来像「还没问就先回答了」。
       */
      setItems((prev) => [
        ...prev,
        ...(appendQuestion ? [] : [{ kind: "user" as const, id: userId, text }]),
        { kind: "assistant", id: `a_${Date.now()}`, result: res },
      ]);
      void loadConversations();
      // status=reply 是闲聊 / 平台问题的直接回答，不是查询结果，不弹任何提示
      if (res.status === "error") {
        toast.push({ kind: "error", title: "问数失败", description: res.error });
      } else if (res.status === "blocked") {
        toast.push({ kind: "warning", title: "请求被权限或安全检查拦截", description: res.error });
      }
    } catch (e) {
      const msg = (e as Error).message;
      setItems((prev) => [
        ...prev,
        ...(appendQuestion ? [] : [{ kind: "user" as const, id: userId, text }]),
        {
          kind: "assistant",
          id: `a_${Date.now()}`,
          result: { status: "error", conversationId: conversationId ?? "", question: text, error: msg },
        },
      ]);
      toast.push({ kind: "error", title: "请求失败", description: msg });
    } finally {
      setLoading(false);
      inputRef.current?.focus();
    }
  }

  /**
   * HITL：用户在澄清卡片上作答。
   *
   * 原问题还在这张卡片**上面**，只是被补充了口径 —— 所以不新增重复的用户气泡。
   * 若卡片之上已经没有提问（历史还原的只读卡片、或数据被改过），提交时会把问题补回去，
   * 否则新回答会直接吊在卡片下面，看起来像「没问就答」。
   * 卡片转为只读（记录答案），随后追加一条新的助手结果。
   */
  async function answerClarify(
    itemId: string,
    result: AskResult,
    ans: { selected: string[]; text: string },
  ) {
    if (loading) return;
    // 先把卡片置为已回答，避免重复提交
    setItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, clarifyAnswer: ans } : it)));
    const idx = items.findIndex((it) => it.id === itemId);
    const precededByQuestion = idx > 0 && items[idx - 1]?.kind === "user";
    await submit(result.question, ans, { appendQuestion: !precededByQuestion });
  }

  async function openConversation(id: string) {
    try {
      const msgs = await api<{ id: string; role: string; content: string; payload: AskResult; createdAt: number }[]>(
        `/api/ask?what=messages&conversationId=${id}`,
      );
      const conv = conversations.find((c) => c.id === id);
      const chats: ChatItem[] = msgs
        .filter((m) => m.role === "user" || (m.role === "assistant" && m.payload && "status" in m.payload))
        .map((m) =>
          m.role === "user"
            ? ({ kind: "user", id: m.id, text: m.content } as ChatItem)
            : ({
                kind: "assistant",
                id: m.id,
                result: m.payload,
                // 历史里的澄清卡片一律只读：继续在同一张旧卡片上作答会和后续轮次错位，
                // 用户若要补充，直接在输入框里追问即可。
                clarifyReadonly: m.payload?.status === "clarify",
              } as ChatItem),
        );
      setItems(repairTimeline(chats));
      setConversationId(id);
      if (conv?.datasourceId) setDsId(conv.datasourceId);
    } catch (e) {
      toast.push({ kind: "error", title: "加载会话失败", description: (e as Error).message });
    }
  }

  function newConversation() {
    setConversationId(null);
    setItems([]);
    inputRef.current?.focus();
  }

  // 会话级轨迹：把「用户提问 + 紧随其后的助手结果」合成一个 turn
  const turns = useMemo<Turn[]>(() => {
    const out: Turn[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind !== "user") continue;
      const next = items[i + 1];
      const res = next?.kind === "assistant" ? next.result : undefined;
      out.push({
        id: it.id,
        question: it.text,
        status: res?.status,
        trace: res?.trace,
        createdAt: Math.floor(Date.now() / 1000),
      });
    }
    return out;
  }, [items]);

  const askDisabled = loading || !hasModel || !sources.some((s) => s.accessible);
  const activeSource = sources.find((s) => s.id === dsId);

  return (
    <div className="flex h-[calc(100vh-2.5rem)] flex-col lg:h-[calc(100vh-2.5rem)]">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-brand-700 to-brand-500 text-white shadow-sm">
            <Sparkles className="h-4.5 w-4.5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-[18px] font-semibold leading-tight">智能问数</h1>
            <p className="truncate text-[12px] text-slate-500">指标口径 · 业务术语 · 语义关联 · 数据权限，全部自动代入</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Database className="h-4 w-4 text-slate-400" />
            <Select
              width="w-[220px]"
              value={dsId}
              onChange={(v) => {
                setDsId(v);
                if (items.length > 0) newConversation();
              }}
              options={sources.map((s) => ({
                value: s.id,
                label: `${s.name}${s.accessible ? "" : "（无授权）"}`,
                hint: `${s.type.toUpperCase()} · 可问 ${s.tables} 张表`,
              }))}
              ariaLabel="选择数据源"
            />
          </div>
          <button type="button" className="btn-secondary" onClick={newConversation}>
            <MessageSquarePlus className="h-4 w-4" />
            新对话
          </button>
          <button
            type="button"
            className="btn-ghost px-2"
            onClick={() => setSidebarOpen((v) => !v)}
            aria-label={sidebarOpen ? "收起历史会话" : "展开历史会话"}
            title={sidebarOpen ? "收起历史" : "展开历史"}
          >
            <Clock className="h-4 w-4" />
          </button>
        </div>
      </div>

      {!hasModel && (
        <div className="mb-3 flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div className="text-[12.5px] leading-relaxed text-amber-900">
            <p className="font-medium">尚未配置可用的大模型，问数功能暂不可用。</p>
            <p className="mt-0.5 text-amber-800">
              平台支持任意 OpenAI 兼容接口（DeepSeek / Qwen / Moonshot / vLLM / Ollama 等）。
              {canManageModel ? (
                <Link href="/admin/models" className="ml-1 font-medium underline">
                  前往「模型管理」配置 →
                </Link>
              ) : (
                " 请联系管理员在「模型管理」中添加。"
              )}
            </p>
          </div>
        </div>
      )}

      {/* 会话级视图切换：对话 / 轨迹 */}
      <div className="mb-2 flex items-center gap-1 border-b border-slate-200">
        {([
          { key: "chat", label: "对话", icon: MessageSquare },
          { key: "trace", label: "轨迹", icon: ListTree, count: items.filter((i) => i.kind === "user").length },
        ] as const).map((t) => {
          const Icon = t.icon;
          const active = view === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setView(t.key)}
              className={cn(
                "-mb-px inline-flex h-10 items-center gap-1.5 border-b-2 px-3 text-[13px] font-medium transition-colors",
                active ? "border-brand-800 text-brand-800" : "border-transparent text-slate-500 hover:text-slate-800",
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {t.label}
              {"count" in t && t.count > 0 && (
                <span className="num rounded bg-slate-100 px-1 text-[11px] text-slate-500">{t.count}</span>
              )}
            </button>
          );
        })}
      </div>

      {view === "trace" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SessionTrace turns={turns} />
        </div>
      ) : (
      <div className="flex min-h-0 flex-1 gap-4">
        {/* 主体 */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
            {items.length === 0 ? (
              <Welcome
                sources={sources}
                dsId={dsId}
                samples={samples}
                onPick={(q) => submit(q)}
                policy={policy}
                disabled={askDisabled}
                hasModel={hasModel}
              />
            ) : (
              <div className="mx-auto max-w-4xl space-y-6">
                {items.map((it) =>
                  it.kind === "user" ? (
                    <div key={it.id} className="flex justify-end">
                      <div className="max-w-[85%] rounded-2xl rounded-tr-md bg-brand-800 px-3.5 py-2 text-[13.5px] leading-relaxed text-white">
                        {it.text}
                      </div>
                    </div>
                  ) : (
                    <AssistantCard
                      key={it.id}
                      result={it.result}
                      sources={sources}
                      onRetry={(q) => submit(q)}
                      clarifyAnswer={it.clarifyAnswer}
                      onClarify={(ans) => answerClarify(it.id, it.result, ans)}
                      clarifyReadonly={it.clarifyReadonly}
                    />
                  ),
                )}
                {loading && <ThinkingSteps />}
              </div>
            )}
          </div>

          {/* 输入区 */}
          <div className="border-t border-slate-200 bg-white px-3 py-3 sm:px-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submit(input);
              }}
              className="mx-auto max-w-4xl"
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
                      ? "用自然语言提问，例如：近 6 个月各大区的销售额趋势"
                      : "当前账号在此数据源上没有可访问的表"
                  }
                  className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-[13.5px] leading-relaxed outline-none placeholder:text-slate-400"
                  disabled={loading}
                  aria-label="输入问题"
                />
                <button type="submit" disabled={askDisabled || !input.trim()} className="btn-primary h-9 shrink-0 px-3">
                  {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  <span className="hidden sm:inline">{loading ? "分析中" : "提问"}</span>
                </button>
              </div>
              <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-slate-400">
                <span>
                  <span className="kbd">Enter</span> 发送 · <span className="kbd">Shift</span>+<span className="kbd">Enter</span> 换行
                </span>
                <span className="hidden sm:inline">结果会附带 SQL、口径与权限说明，便于复核</span>
              </div>
            </form>
          </div>
        </div>

        {/* 右侧：历史 + 权限 */}
        {sidebarOpen && (
          <aside className="hidden w-[260px] shrink-0 flex-col gap-3 overflow-y-auto xl:flex">
            <section className="card">
              <div className="card-header py-2.5">
                <h2 className="text-[13px] font-semibold text-slate-800">历史会话</h2>
                <button type="button" className="text-slate-400 hover:text-slate-600" onClick={newConversation} aria-label="新对话">
                  <MessageSquarePlus className="h-4 w-4" />
                </button>
              </div>
              <ul className="max-h-[38vh] overflow-y-auto py-1">
                {conversations.length === 0 && <li className="px-3 py-4 text-center text-[12px] text-slate-400">暂无历史</li>}
                {conversations.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => openConversation(c.id)}
                      className={cn(
                        "w-full px-3 py-2 text-left transition-colors hover:bg-slate-50",
                        c.id === conversationId && "bg-brand-50/60",
                      )}
                    >
                      <p className="truncate text-[12.5px] text-slate-800">{c.title}</p>
                      <p className="text-[11px] text-slate-400">最近 {new Date(c.updatedAt * 1000).toLocaleDateString("zh-CN")}</p>
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            <PolicyCard policy={policy} user={user} canManage={false} />
          </aside>
        )}
      </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 欢迎 / 示例 */

function Welcome({
  sources,
  dsId,
  samples,
  onPick,
  policy,
  disabled,
  hasModel,
}: {
  sources: Source[];
  dsId: string;
  samples: { q: string; tag: string }[];
  onPick: (q: string) => void;
  policy: PolicyPanel | null;
  disabled: boolean;
  hasModel: boolean;
}) {
  const src = sources.find((s) => s.id === dsId);
  const noAccess = src && !src.accessible;
  return (
    <div className="mx-auto max-w-2xl py-10">
      <div className="text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-brand-700 to-brand-500 text-white shadow-sm">
          <Sparkles className="h-6 w-6" />
        </div>
        <h2 className="mt-3 text-[19px] font-semibold text-slate-900">问一个业务问题</h2>
        <p className="mx-auto mt-1 max-w-md text-[13px] leading-relaxed text-slate-500">
          系统会先在你的数据授权范围内检索指标口径、业务术语和表结构，再生成并校验 SQL —— 你可以看到全过程。
        </p>
      </div>

      {noAccess && (
        <div className="mx-auto mt-4 flex max-w-md items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-[12.5px] text-amber-900">
          <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <span>当前账号在「{src.name}」上没有数据授权，请联系管理员在「用户与角色 → 数据授权」中授予。</span>
        </div>
      )}

      <div className="mt-6">
        <p className="mb-2 flex items-center gap-1.5 text-[12px] font-medium text-slate-500">
          <Lightbulb className="h-3.5 w-3.5" />
          试试这些问题（基于当前已认证的指标）
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {samples.map((s) => (
            <button
              key={s.q}
              type="button"
              disabled={disabled}
              onClick={() => onPick(s.q)}
              className="group flex items-start justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-left transition-all hover:border-brand-300 hover:bg-brand-50/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="text-[13px] leading-snug text-slate-700 group-hover:text-slate-900">{s.q}</span>
              <span className="badge-slate shrink-0">{s.tag}</span>
            </button>
          ))}
        </div>
      </div>

      {policy && (
        <div className="mt-6 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3">
          <div className="flex items-center justify-between text-[12px]">
            <span className="flex items-center gap-1.5 font-medium text-slate-600">
              <ShieldCheck className="h-3.5 w-3.5" />
              你的数据权限
            </span>
            <span className="num text-slate-500">
              可见 {policy.visibleTables} / {policy.totalTables} 张表
            </span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {policy.unrestricted && <span className="badge-green">全量可见</span>}
            {policy.scope.scopes.map((s) => (
              <span key={s.id} className="badge-blue">
                {s.name}
              </span>
            ))}
            {policy.scope.scopes.length === 0 && !policy.unrestricted && <span className="badge-slate">无数据范围</span>}
          </div>
        </div>
      )}
      {!hasModel && <p className="mt-4 text-center text-[12px] text-amber-700">配置模型后才可提问</p>}
    </div>
  );
}

/* ------------------------------------------------------------------ 思考步骤 */

/** 服务端真实执行的环节（顺序与 ask.ts 一致），前端只做说明，不假装进度 */
const STEPS = [
  { label: "检索治理上下文", desc: "授权过滤 → 指标 / 术语 / 表召回" },
  { label: "组装宽表", desc: "按关联关系确定性拉宽（多表问题时）" },
  { label: "生成 SQL", desc: "按方言与口径生成单条查询" },
  { label: "安全与权限校验", desc: "SQL 闸门 + 行级过滤 + 列级遮蔽" },
  { label: "执行并出图", desc: "只读执行，自动选择图表" },
];

/**
 * 等待态。
 *
 * 注意：这里**不显示确定的进度**——之前的实现用定时器每 2.6 秒推进一格，
 * 那是在猜进度，与实际执行无关，很容易在慢查询时停住或提前走完。
 * 现在只说明会经过哪些环节，真实耗时看结果卡片里的「轨迹」。
 */
function ThinkingSteps() {
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
      <div className="mb-2.5 flex items-center gap-2 text-[12.5px] font-medium text-slate-600">
        <Loader2 className="h-3.5 w-3.5 animate-spin text-brand-700" />
        正在分析…
        <span className="text-[11.5px] font-normal text-slate-400">完成后可在「轨迹」查看每一步实测耗时</span>
      </div>
      <ol className="space-y-1.5">
        {STEPS.map((s) => (
          <li key={s.label} className="flex items-center gap-2">
            <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-slate-300 bg-white" />
            <span className="text-[12px] text-slate-500">
              {s.label}
              <span className="ml-1.5 text-[11.5px] text-slate-400">{s.desc}</span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/* ------------------------------------------------------------------ 轨迹折叠 */

/** 失败/澄清态没有结果面板，用一个可展开的折叠区展示轨迹——排查问题主要靠它 */
function TraceToggle({ trace }: { trace: NonNullable<AskResult["trace"]> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-[12px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900"
      >
        <ChevronRight className={cn("h-3.5 w-3.5 text-slate-400 transition-transform", open && "rotate-90")} />
        本轮执行明细
        <span className="num text-[11.5px] font-normal text-slate-400">
          {trace.spans.length} 步 · {trace.totalMs < 1000 ? `${trace.totalMs}ms` : `${(trace.totalMs / 1000).toFixed(1)}s`}
        </span>
      </button>
      {open && (
        <div className="mt-1.5">
          <TracePanel trace={trace} layout="stack" />
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 直接对话 */

/**
 * 闲聊 / 平台问题的回答。
 *
 * 刻意做成与「查询结果卡片」完全不同的样式：没有图表、没有 SQL、没有治理上下文徽标，
 * 只有一段话。用户一眼就能看出这次没有查数据，不会把闲聊内容误当成数据结论。
 */
function ReplyBubble({ result }: { result: AskResult }) {
  const [showTrace, setShowTrace] = useState(false);
  const isMeta = result.intent === "meta";
  return (
    <div className="flex gap-2.5">
      <Avatar />
      <div className="min-w-0 flex-1">
        <div className="max-w-[92%] rounded-xl rounded-tl-md border border-slate-200 bg-slate-50/70 px-3.5 py-2.5">
          <p className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-slate-800">{result.reply}</p>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1 rounded bg-white px-1.5 py-0.5 ring-1 ring-inset ring-slate-200">
              {isMeta ? <Database className="h-3 w-3" /> : <MessageSquare className="h-3 w-3" />}
              {isMeta ? "按平台元数据回答 · 未查询数据" : "对话 · 未查询数据"}
            </span>
            {result.trace && (
              <button
                type="button"
                onClick={() => setShowTrace((v) => !v)}
                className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-700"
              >
                <ChevronRight className={cn("h-3 w-3 transition-transform", showTrace && "rotate-90")} />
                本轮执行明细
              </button>
            )}
          </p>
        </div>
        {showTrace && result.trace && (
          <div className="mt-1.5">
            <TracePanel trace={result.trace} />
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 回答卡片 */

function AssistantCard({
  result,
  sources,
  onRetry,
  clarifyAnswer,
  clarifyReadonly,
  onClarify,
}: {
  result: AskResult;
  sources: Source[];
  onRetry: (q: string) => void;
  clarifyAnswer?: { selected: string[]; text: string } | null;
  clarifyReadonly?: boolean;
  onClarify?: (ans: { selected: string[]; text: string }) => void;
}) {
  const [tab, setTab] = useState<"chart" | "table" | "sql">("chart");
  const [showContext, setShowContext] = useState(false);
  const src = sources.find((s) => s.id === result.context?.datasourceId);

  if (result.status === "reply") {
    return <ReplyBubble result={result} />;
  }

  if (result.status === "clarify") {
    return (
      <div className="flex flex-col">
        <ClarifyCard
          result={result}
          answered={clarifyAnswer ?? null}
          readonly={clarifyReadonly}
          onSubmit={(ans) => onClarify?.(ans)}
        />
        {result.trace && <TraceToggle trace={result.trace} />}
      </div>
    );
  }

  if (result.status === "blocked" || result.status === "error") {
    return (
      <div className="flex gap-2.5">
        <Avatar />
        <div className="min-w-0 flex-1">
          <div
            className={cn(
              "rounded-xl border px-3.5 py-3",
              result.status === "blocked" ? "border-amber-200 bg-amber-50/60" : "border-red-200 bg-red-50/50",
            )}
          >
            <p className={cn("flex items-center gap-1.5 text-[13px] font-medium", result.status === "blocked" ? "text-amber-900" : "text-red-800")}>
              {result.status === "blocked" ? <ShieldCheck className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
              {result.status === "blocked" ? "已拦截：不满足权限或安全策略" : "问数失败"}
            </p>
            <p className="mt-1 text-[12.5px] leading-relaxed text-slate-700">{result.error}</p>
            {result.sql && <SqlBlock sql={result.sql} />}
          </div>
          {result.trace && <TraceToggle trace={result.trace} />}
          <div className="mt-2 flex gap-2">
            <button type="button" className="btn-secondary btn-sm" onClick={() => onRetry(result.question)}>
              <RefreshCw className="h-3.5 w-3.5" />
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }

  const rows = result.rows ?? [];
  const chart = result.chart ?? "table";
  const context = result.context;
  const policy = result.policy;

  return (
    <div className="flex gap-2.5">
      <Avatar />
      <div className="min-w-0 flex-1 space-y-2.5">
        {/* 结论 */}
        <div>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <h3 className="text-[15px] font-semibold text-slate-900">{result.title || "查询结果"}</h3>
            <span className="num text-[11.5px] text-slate-400">
              {formatNumber(result.rowCount ?? 0)} 行 · {result.durationMs ?? 0} ms
              {result.tokens ? ` · ${result.tokens} tokens` : ""}
            </span>
          </div>
          {result.explanation && <p className="mt-1 text-[13px] leading-relaxed text-slate-600">{result.explanation}</p>}
        </div>

        {/* 治理上下文徽标 */}
        {context && (
          <div className="flex flex-wrap items-center gap-1.5">
            {context.confidence && (
              <span
                className={
                  context.confidence === "high" ? "badge-green" : context.confidence === "medium" ? "badge-amber" : "badge-red"
                }
                title="召回置信度：仅作提示，不代表结果对错"
              >
                置信度 {CONFIDENCE_LABEL[context.confidence] ?? context.confidence}
              </span>
            )}
            {context.tables.slice(0, 4).map((t) => (
              <span key={t.id} className={t.certified ? "badge-blue" : "badge-slate"} title={t.name}>
                <Table2 className="h-3 w-3" />
                {t.displayName || t.name}
              </span>
            ))}
            {src && <span className="badge-slate">{src.name}</span>}
            <button
              type="button"
              onClick={() => setShowContext((v) => !v)}
              className="inline-flex h-5 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-medium text-brand-700 hover:bg-brand-50"
            >
              {showContext ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              治理上下文
            </button>
          </div>
        )}

        {showContext && context && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-[12px] leading-relaxed text-slate-600 animate-fade-in">
            <p>
              <span className="font-medium text-slate-700">置信度：</span>
              {context.confidence ? (CONFIDENCE_LABEL[context.confidence] ?? context.confidence) : "—"}
              {context.confidence === "low" && <span className="text-amber-700">（候选表分数接近，必要时请向用户澄清）</span>}
            </p>
            <p className="mt-1">
              <span className="font-medium text-slate-700">召回表：</span>
              {context.tables.map((t) => `${t.name}${t.displayName && t.displayName !== t.name ? `(${t.displayName})` : ""}`).join("、")}
            </p>
            {context.notes.length > 0 && (
              <p className="mt-1 text-amber-700">
                <span className="font-medium">提示：</span>
                {context.notes.join("；")}
              </p>
            )}
            {result.thought && (
              <p className="mt-1 text-slate-500">
                <span className="font-medium text-slate-700">模型思路：</span>
                {result.thought}
              </p>
            )}
          </div>
        )}

        {/* 权限说明 */}
        {policy && (policy.filters.length > 0 || policy.masks.length > 0 || (policy.defaultFilters?.length ?? 0) > 0) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-blue-50/70 px-2.5 py-1.5 text-[11.5px] text-blue-900 ring-1 ring-inset ring-blue-600/10">
            <span className="flex items-center gap-1 font-medium">
              <ShieldCheck className="h-3.5 w-3.5" />
              数据权限已生效
            </span>
            {policy.filters.map((f, i) => (
              <span key={i} className="inline-flex items-center gap-1">
                <Filter className="h-3 w-3" />
                {f.column} {f.operator === "in" ? "∈" : f.operator === "not_in" ? "∉" : f.operator} [
                {f.values.join(",") || "按授权解析"}] · {f.scopeName}
              </span>
            ))}
            {(policy.defaultFilters ?? []).map((f, i) => (
              <span key={`d${i}`} className="inline-flex items-center gap-1" title={f.sql}>
                <Filter className="h-3 w-3" />
                默认筛选 · <span className="font-mono">{f.table}</span>
              </span>
            ))}
            {policy.masks.map((m, i) => (
              <span key={`m${i}`} className="inline-flex items-center gap-1">
                <EyeOff className="h-3 w-3" />
                {m.column} {m.action === "mask" ? "已遮蔽" : "禁止访问"} · {m.scopeName}
              </span>
            ))}
          </div>
        )}

        {/* 结果切换 */}
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-200 px-1.5">
            <div role="tablist" className="flex items-center">
              {[
                { key: "chart", label: "图表", icon: BarChart3, enabled: chart !== "table" && rows.length > 0 },
                { key: "table", label: "数据表", icon: Table2, enabled: rows.length > 0 },
                { key: "sql", label: "SQL", icon: Code2, enabled: true },
              ].map((t) => {
                const Icon = t.icon;
                const active = tab === t.key || (t.key === "chart" && tab === "chart" && !t.enabled);
                if (!t.enabled) return null;
                return (
                  <button
                    key={t.key}
                    role="tab"
                    aria-selected={active}
                    type="button"
                    onClick={() => setTab(t.key as typeof tab)}
                    className={cn(
                      "inline-flex h-9 items-center gap-1.5 border-b-2 px-2.5 text-[12.5px] font-medium transition-colors",
                      active ? "border-brand-800 text-brand-800" : "border-transparent text-slate-500 hover:text-slate-800",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {t.label}
                  </button>
                );
              })}
            </div>
            {tab !== "sql" && rows.length > 0 && <DownloadCsvButton rows={rows} title={result.title ?? "result"} />}
          </div>

          <div className="p-3">
            {tab === "chart" &&
              (chart === "table" || rows.length === 0 ? (
                <ResultTable result={result} />
              ) : (
                <ChartView result={result} chart={chart} />
              ))}
            {tab === "table" && <ResultTable result={result} />}
            {tab === "sql" && (
              <div className="space-y-2">
                <SqlBlock sql={result.sql ?? ""} label="模型生成 SQL" />
                {result.guardedSql && result.guardedSql.trim() !== (result.sql ?? "").trim() && (
                  <SqlBlock sql={result.guardedSql} label="实际执行 SQL（已应用权限改写与 LIMIT）" tone="emerald" />
                )}
                {result.warnings && result.warnings.length > 0 && (
                  <ul className="space-y-0.5 text-[11.5px] text-amber-700">
                    {result.warnings.map((w) => (
                      <li key={w}>· {w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function Avatar() {
  return (
    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-amber-500 to-amber-600 text-white shadow-sm">
      <Sparkles className="h-3.5 w-3.5" />
    </div>
  );
}

/* ------------------------------------------------------------------ 图表 */

const PALETTE = ["#1E40AF", "#D97706", "#059669", "#7C3AED", "#DC2626", "#0891B2", "#65A30D", "#DB2777"];

function toNumber(v: unknown): number {
  if (typeof v === "number") return v;
  const n = Number(String(v ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function ChartView({ result, chart }: { result: AskResult; chart: "line" | "bar" | "pie" | "kpi" }) {
  const rows = result.rows ?? [];
  const x = result.xField;
  const ys = (result.yFields ?? []).filter(Boolean);

  if (chart === "kpi" || ys.length === 0) {
    const key = ys[0] ?? Object.keys(rows[0] ?? {})[0];
    const val = rows[0]?.[key];
    return (
      <div className="flex flex-col items-center justify-center py-10">
        <span className="text-[12.5px] text-slate-500">{key}</span>
        <span className="num mt-1 text-[34px] font-semibold tracking-tight text-slate-900">{formatValue(val)}</span>
      </div>
    );
  }

  const data = rows.slice(0, 60).map((r) => {
    const o: Record<string, unknown> = { __x: String(r[x ?? ""] ?? "") };
    for (const y of ys) o[y] = toNumber(r[y]);
    return o;
  });

  if (chart === "pie") {
    const y = ys[0];
    const pieData = data.slice(0, 8).map((d) => ({ name: String(d.__x), value: Number(d[y]) }));
    return (
      <div className="flex flex-col items-center gap-3 sm:flex-row sm:justify-center">
        <div className="h-[260px] w-full sm:w-[320px]">
          <ResponsiveContainer width="100%" height="100%">
            <RPieChart>
              <Pie data={pieData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={92} innerRadius={46} paddingAngle={1} isAnimationActive={false}>
                {pieData.map((_, i) => (
                  <Cell key={i} fill={PALETTE[i % PALETTE.length]} stroke="#fff" strokeWidth={1.5} />
                ))}
              </Pie>
              <Tooltip formatter={(v) => formatValue(v as number)} contentStyle={TOOLTIP_STYLE} />
            </RPieChart>
          </ResponsiveContainer>
        </div>
        <ul className="w-full max-w-[240px] space-y-1.5">
          {pieData.map((d, i) => {
            const total = pieData.reduce((s, x) => s + x.value, 0) || 1;
            return (
              <li key={d.name} className="flex items-center gap-2 text-[12px]">
                <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: PALETTE[i % PALETTE.length] }} />
                <span className="min-w-0 flex-1 truncate text-slate-700">{d.name}</span>
                <span className="num text-slate-500">{((d.value / total) * 100).toFixed(1)}%</span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  const height = 280;
  return (
    <div style={{ width: "100%", height, minWidth: 0 }}>
      <ResponsiveContainer width="100%" height="100%">
        {chart === "line" ? (
          <RLineChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: 4 }}>
            <CartesianGrid stroke="#eef2f7" vertical={false} />
            <XAxis dataKey="__x" tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={{ stroke: "#e2e8f0" }} minTickGap={16} />
            <YAxis tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={false} width={64} tickFormatter={(v) => shortNum(v)} />
            <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v) => formatValue(v as number)} />
            {ys.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
            {ys.map((y, i) => (
              <Line
                key={y}
                type="monotone"
                dataKey={y}
                stroke={PALETTE[i % PALETTE.length]}
                strokeWidth={2}
                dot={data.length <= 20 ? { r: 2.5 } : false}
                activeDot={{ r: 4 }}
                name={y}
                isAnimationActive={false}
              />
            ))}
          </RLineChart>
        ) : (
          <BarChart data={data} margin={{ top: 8, right: 16, bottom: 4, left: 4 }}>
            <CartesianGrid stroke="#eef2f7" vertical={false} />
            <XAxis dataKey="__x" tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={{ stroke: "#e2e8f0" }} interval={0} angle={data.length > 10 ? -25 : 0} textAnchor={data.length > 10 ? "end" : "middle"} height={data.length > 10 ? 56 : 30} />
            <YAxis tick={{ fontSize: 11, fill: "#64748b" }} tickLine={false} axisLine={false} width={64} tickFormatter={(v) => shortNum(v)} />
            <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v) => formatValue(v as number)} cursor={{ fill: "rgba(30,64,175,0.05)" }} />
            {ys.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
            {ys.map((y, i) => (
              <Bar key={y} dataKey={y} fill={PALETTE[i % PALETTE.length]} radius={[3, 3, 0, 0]} maxBarSize={44} name={y} isAnimationActive={false} />
            ))}
          </BarChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}

const TOOLTIP_STYLE: React.CSSProperties = {
  borderRadius: 8,
  border: "1px solid #e2e8f0",
  fontSize: 12,
  boxShadow: "0 8px 24px -6px rgb(15 23 42 / 0.12)",
};

function shortNum(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e8) return `${(v / 1e8).toFixed(1)}亿`;
  if (abs >= 1e4) return `${(v / 1e4).toFixed(abs >= 1e6 ? 0 : 1)}万`;
  return String(Math.round(v * 100) / 100);
}

function formatValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "number" || (typeof v === "string" && v !== "" && !Number.isNaN(Number(v)) && /^-?\d+(\.\d+)?$/.test(v))) {
    return shortNum(Number(v));
  }
  return String(v);
}

/* ------------------------------------------------------------------ 表格 */

function ResultTable({ result }: { result: AskResult }) {
  /**
   * 多结果集：IR 里的表互相不连通时，引擎会拆成多组分别查询。
   * 按设计文档 §9.1 以「多张表并列」展示，各结果集之间不做合并。
   */
  const parts = result.parts ?? [];
  if (parts.length > 1) {
    return (
      <div className="space-y-5">
        {parts.map((p, i) => (
          <div key={i} className="rounded-lg border border-slate-200/70 bg-slate-50/40 p-3">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className="rounded bg-slate-700 px-1.5 py-0.5 text-[10.5px] font-medium text-white">结果集 {i + 1}</span>
              <span className="font-mono text-[11.5px] text-slate-600">{p.tables.join(" + ") || "—"}</span>
              <span className="text-[11px] text-slate-400">{p.rowCount} 行</span>
              {p.grain ? <span className="text-[11px] text-slate-400">· {p.grain}</span> : null}
            </div>
            <ResultTable result={{ ...result, rows: p.rows, columns: p.columns, parts: undefined }} />
          </div>
        ))}
        <p className="text-[11.5px] text-slate-400">
          这些表之间没有配置关联关系，无法合并成一张表，已按连通性分别查询。
        </p>
      </div>
    );
  }
  const rows = result.rows ?? [];
  const cols = result.columns?.length ? result.columns : rows.length ? Object.keys(rows[0]).map((name) => ({ name, type: "" })) : [];
  if (rows.length === 0) return <p className="py-8 text-center text-[12.5px] text-slate-400">查询没有返回数据</p>;
  return (
    <div className="max-h-[420px] overflow-auto rounded-lg border border-slate-100">
      <table className="data-table">
        <thead>
          <tr>
            <th className="w-10 text-right">#</th>
            {cols.map((c) => (
              <th key={c.name}>{c.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td className="num text-right text-slate-400">{i + 1}</td>
              {cols.map((c) => {
                const v = r[c.name];
                const isNum = typeof v === "number" || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v));
                return (
                  <td key={c.name} className={cn(isNum && "num text-right")}>
                    {v === null || v === undefined ? <span className="text-slate-300">NULL</span> : String(v)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DownloadCsvButton({ rows, title }: { rows: Record<string, unknown>[]; title: string }) {
  const [copied, setCopied] = useState(false);
  function download() {
    const cols = Object.keys(rows[0] ?? {});
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${title}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <button type="button" onClick={download} className="inline-flex h-7 items-center gap-1 rounded px-2 text-[11.5px] text-slate-500 hover:bg-slate-100 hover:text-slate-700">
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Download className="h-3.5 w-3.5" />}
      CSV
    </button>
  );
}

/* ------------------------------------------------------------------ SQL 块 */

function SqlBlock({ sql, label, tone }: { sql: string; label?: string; tone?: "emerald" }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="overflow-hidden rounded-lg border border-slate-200">
      <div className="flex items-center justify-between bg-slate-50 px-2.5 py-1">
        <span className={cn("text-[11px] font-medium", tone === "emerald" ? "text-emerald-700" : "text-slate-500")}>{label ?? "SQL"}</span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(sql);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-white hover:text-slate-700"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="max-h-64 overflow-auto bg-white px-3 py-2 font-mono text-[11.5px] leading-relaxed text-slate-800">{sql || "—"}</pre>
    </div>
  );
}

/* ------------------------------------------------------------------ 右侧权限卡 */

function PolicyCard({ policy, user, canManage }: { policy: PolicyPanel | null; user: { name: string; isAdmin: boolean }; canManage: boolean }) {
  return (
    <section className="card">
      <div className="card-header py-2.5">
        <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-slate-800">
          <ShieldCheck className="h-4 w-4 text-slate-400" />
          我的数据权限
        </h2>
        {canManage && (
          <Link href="/admin/users" className="inline-flex items-center gap-1 text-[11.5px] text-brand-700 hover:underline">
            <Settings2 className="h-3 w-3" />
            管理
          </Link>
        )}
      </div>
      <div className="px-3 py-2.5 text-[12px]">
        {!policy ? (
          <p className="text-slate-400">加载中…</p>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">可见表</span>
              <span className="num font-medium text-slate-800">
                {policy.visibleTables} / {policy.totalTables}
              </span>
            </div>
            <div className="mt-2 space-y-1.5">
              {policy.unrestricted && (
                <div className="flex items-center gap-1.5 rounded-md bg-emerald-50 px-2 py-1 text-emerald-800">
                  <Check className="h-3.5 w-3.5" />
                  管理员全量可见
                </div>
              )}
              {policy.scope.scopes.map((s) => (
                <div key={s.id} className="rounded-md bg-slate-50 px-2 py-1.5">
                  <p className="font-medium text-slate-700">{s.name}</p>
                  {s.rowRules.length > 0 && (
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      <Filter className="mr-0.5 inline h-3 w-3" />
                      行级：{s.rowRules.map((r) => `${r.column} ${r.operator}`).join("，")}
                    </p>
                  )}
                  {s.columnRules.length > 0 && (
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      <EyeOff className="mr-0.5 inline h-3 w-3" />
                      列级：{s.columnRules.map((r) => `${r.column}${r.action === "mask" ? "遮蔽" : "禁用"}`).join("，")}
                    </p>
                  )}
                </div>
              ))}
              {policy.scope.scopes.length === 0 && !policy.unrestricted && (
                <p className="rounded-md bg-amber-50 px-2 py-1.5 text-amber-800">
                  {user.name} 尚未被授予任何数据范围，请让管理员在「用户与角色」中配置。
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

