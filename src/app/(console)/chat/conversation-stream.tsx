"use client";

/**
 * 对话流
 *
 * 参照 Claude Code / DeepSeek Harness 的形态：**会话内一条时间线，提问与回答依次往下排**。
 *
 * 每条回答的结构（与「任务卡」最大的不同）：
 *   ┌ 用户提问（右对齐气泡）
 *   ├ ▸ 5 个步骤 · 8.2s · 8 张候选表        ← 一行摘要，默认收起
 *   ├ 结论（正文）
 *   └ [查看结果]                          ← 打开右侧面板看表格 / SQL / 依据
 *
 * 为什么执行过程默认收起：对话的阅读节奏是「问题 → 答案」，
 * 过程只在需要核对时展开；把时间线全摊开会把答案挤出视野（这正是上一版的问题之一）。
 */
import { useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  Sparkles,
  CheckCircle2,
  XCircle,
  CircleSlash,
  Loader2,
  Table2,
  AlertTriangle,
  Database,
  ListTree,
  HelpCircle,
} from "lucide-react";
import { cn } from "@/components/ui/cn";
import { Markdown } from "@/components/ui/markdown";
import { finalAnswerMarkdown } from "@/lib/answer-text";
import { StepTimeline, formatMs } from "./step-timeline";
import { LiveActivity } from "./live-activity";
import { ExportCard } from "./export-card";
import { ArtifactCard } from "./artifact-card";
import { QuestionCard } from "./question-card";
import { GovernanceProposalCard } from "./proposal-card";
import type { ProposalView, TurnItem, TurnQuestion } from "./chat-types";

export function ConversationStream({
  turns,
  running,
  pendingQuestion,
  onAnswer,
  onProposalChange,
  onOpenTrace,
  containerRef,
}: {
  turns: TurnItem[];
  running: boolean;
  /** 正在等用户回答的问题（对应的那一轮会渲染一张高亮的提问卡） */
  pendingQuestion?: TurnQuestion | null;
  onAnswer?: (q: TurnQuestion, text: string) => void;
  /** 治理提案审批完成：把最新视图交回工作区（它持有全部轮次的状态） */
  onProposalChange?: (view: ProposalView) => void;
  onOpenTrace: (turnId: string) => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const bottomRef = useRef<HTMLDivElement>(null);

  // 新消息或流式增长时贴底（用户往上翻时不打扰：只在接近底部时滚动）
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom || running) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [turns.length, turns[turns.length - 1]?.streamText.length, running, containerRef]);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-8 px-4 py-6 sm:px-6">
      {turns.map((turn, i) => {
        const isLive = turn.status === "running";
        const isWaiting = turn.status === "waiting";
        const open = expanded[turn.turnId] ?? false;
        const hasProcess = turn.steps.length > 0;
        const summaryLine = processSummary(turn);
        const answer = finalAnswerMarkdown(turn.outcome);

        return (
          <div key={turn.turnId} className="space-y-3">
            {/* 提问 */}
            <div className="flex justify-end">
              <div className="max-w-[88%] rounded-2xl rounded-tr-md bg-brand-800 px-3.5 py-2 text-[13.5px] leading-relaxed text-white">
                {turn.question}
              </div>
            </div>

            {/* 回答 */}
            <div className="flex gap-2.5">
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-amber-500 to-amber-600 text-white shadow-sm">
                <Sparkles className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                {/*
                  治理提案卡：放在提问卡之后、过程摘要之前。
                  提案是本轮最需要用户操作的东西，不该埋在「执行过程」折叠区里。

                  提案被审批后（applied / rejected）仍留在原位：用户需要一个能回溯
                  「上一轮我到底改了什么、还能不能撤销」的地方。
                */}
                {(turn.proposals ?? []).map((p) => (
                  <GovernanceProposalCard key={p.id} proposal={p} onChange={(v) => onProposalChange?.(v)} />
                ))}

                {/* Agent 的提问（ask_user）：本轮还没结束，只是停下来等人 */}
                {(turn.questions ?? []).map((q) => (
                  <QuestionCard
                    key={q.id}
                    question={q}
                    active={pendingQuestion?.id === q.id}
                    onAnswer={(qq, text) => onAnswer?.(qq, text)}
                  />
                ))}

                {/* 执行过程：一行摘要，点开是完整时间线 */}
                {(hasProcess || isLive) && (
                  <div
                    className={cn(
                      "rounded-lg border",
                      isLive ? "border-brand-200 bg-brand-50/40" : isWaiting ? "border-amber-200 bg-amber-50/30" : "border-slate-200 bg-white",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setExpanded((e) => ({ ...e, [turn.turnId]: !open }))}
                      aria-expanded={open}
                      className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left"
                    >
                      <ProcessStatus status={turn.status} running={isLive} />
                      <span className="min-w-0 flex-1 truncate text-[12px] text-slate-600">{summaryLine}</span>
                      {hasProcess && (
                        <ChevronRight
                          className={cn("h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform", open && "rotate-90")}
                        />
                      )}
                    </button>
                    {open && hasProcess && (
                      <div className="border-t border-slate-100 px-2.5 py-2.5">
                        <StepTimeline
                          phases={turn.phases}
                          steps={turn.steps}
                          running={isLive}
                          elapsedMs={turn.durationMs}
                        />
                      </div>
                    )}
                  </div>
                )}

                {/*
                  结论：整段 Markdown 直接渲染。
                  新数据在 outcome.answer；旧数据（summary/explanation、甚至被 300 字切开的 JSON）
                  由 finalAnswerMarkdown 归一成一份可读正文，不再拆成两段 <p>。
                */}
                {answer && <Markdown>{answer}</Markdown>}

                {/*
                  生成的图表 / 报表 / 文件：放在结论之后。
                  与 ExportCard 同一条交互原则 —— 用户读完回答就能看到并下载。
                */}
                {turn.outcome.artifacts && turn.outcome.artifacts.length > 0 && (
                  <ArtifactCard artifacts={turn.outcome.artifacts} />
                )}

                {/*
                  来源：**只在需要时显示**。
                  默认全部可问范围时，用户会想知道「这次到底查了哪个库」——出现两个及以上库才说，
                  一个库时代理会把它写进解释里，不必在界面上重复一行；一个都没查（纯聊天）也不显示。
                */}
                {(turn.outcome.evidence?.datasources?.length ?? 0) > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-slate-500">
                    <Database className="h-3 w-3 shrink-0 text-slate-400" />
                    <span>来源</span>
                    {turn.outcome.evidence!.datasources!.map((d) => (
                      <span key={d.id} className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">
                        {d.name || d.id}
                      </span>
                    ))}
                  </div>
                )}

                {/* 执行中的实时反馈：当前动作 + 秒表 + 最近轨迹 */}
                {isLive && (
                  <LiveActivity
                    turn={{ startedAt: turn.startedAt, steps: turn.steps, trace: turn.trace }}
                    running={isLive}
                  />
                )}

                {/*
                  已交付的文件：紧跟结论之后。
                  用户读完「文件已就绪」的下一件事就是点下载，链接要在同一个视线落点里；
                  执行中也可以通过 `outcome` 事件实时出现 —— export_data 一成功就该能点。
                */}
                {turn.outcome.exports && turn.outcome.exports.length > 0 && (
                  <ExportCard exports={turn.outcome.exports} />
                )}

                {/* 已成形但还没结论时的流式正文 */}
                {isLive && !answer && turn.streamText && (
                  <Markdown className="text-slate-600">{trimJson(turn.streamText)}</Markdown>
                )}

                {/* 失败 */}
                {turn.status === "error" && turn.error && (
                  <div className="rounded-xl border border-red-200 bg-red-50/60 px-3 py-2.5">
                    <p className="text-[12.5px] font-medium text-red-800">本轮失败</p>
                    <p className="mt-0.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-slate-700">{turn.error}</p>
                  </div>
                )}

                {turn.status === "aborted" && (
                  <p className="text-[12.5px] text-slate-500">已停止。</p>
                )}

                {/* 提醒 */}
                {turn.outcome.warnings && turn.outcome.warnings.length > 0 && (
                  <ul className="space-y-1 rounded-lg bg-amber-50/70 px-2.5 py-2 text-[12px] leading-relaxed text-amber-900">
                    {turn.outcome.warnings.slice(0, 3).map((w) => (
                      <li key={w} className="flex gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-600" />
                        <span>{w}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {/* 入口：轨迹（执行中也能看）。结果在回答里、资产在右栏，这里不再重复给入口 */}
                <div className="flex flex-wrap items-center gap-2">
                  {turn.trace.length > 0 && (
                    <button
                      type="button"
                      onClick={() => onOpenTrace(turn.turnId)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[12px] font-medium text-slate-700 transition-colors hover:border-brand-300 hover:bg-brand-50/50"
                    >
                      <ListTree className="h-3.5 w-3.5" />
                      轨迹 · {turn.trace.length}
                    </button>
                  )}
                </div>
              </div>
            </div>
            {i < turns.length - 1 && <div className="pt-1" />}
          </div>
        );
      })}
      <div ref={bottomRef} />
    </div>
  );
}

/* ------------------------------------------------------------------ 摘要行 */

/**
 * `waiting` 的两种成因：待答的问题、待审批的提案。
 *
 * 轮次状态只有一个 `waiting`，但用户要做的动作完全不同，所以文案按事实判断。
 * 两者同时存在时（先提问、后提案，或反过来）说「回答提问并确认提案」——
 * 顺序不重要，重要的是别让用户以为只有一件事要做。
 */
export function awaitingLabel(turn: TurnItem): string {
  const q = turn.questions?.some((x) => !x.answer && !x.closedReason) ?? false;
  const p = turn.proposals?.some((x) => x.status === "pending") ?? false;
  if (q && p) return "待你回答与确认";
  if (p) return "等你确认提案";
  return "等你回答";
}

/** 「5 个步骤 · 8.2s · 3 张候选表 · 导出 1 个文件」——过程的状态压缩成一行 */
function processSummary(turn: TurnItem): string {
  const parts: string[] = [];
  if (turn.status === "waiting") {
    // 「等你回答」/「等你审批」都是「等你」，但**等你做什么**不同：不区分的话，
    // 用户看到「等你回答」会去找输入框，而实际上他要做的是点下面那张提案卡的确认按钮。
    parts.push(awaitingLabel(turn));
  } else if (turn.status === "running") {
    parts.push("执行中");
  } else {
    parts.push(turn.steps.length > 0 ? `${turn.steps.length} 个步骤` : "未调用工具");
    if (turn.durationMs > 0) parts.push(formatMs(turn.durationMs));
  }
  const search = turn.steps.find((s) => s.tool === "search_assets");
  if (search?.summary) parts.push(search.summary.split("：")[0]);
  const evidence = turn.outcome.evidence;
  if (evidence?.tables?.length) parts.push(`${evidence.tables.length} 张表`);
  // 跨库是这个平台才有的能力，摘要行里要能看见：单库时不占位，免得每个轮次都挂一句废话
  const dsCount = evidence?.datasources?.length ?? 0;
  if (dsCount > 1) parts.push(`${dsCount} 个数据源`);
  // 导出是「数据离开平台」的动作：收起状态下也必须能看见发生过几次
  const exported = turn.outcome.exports?.length ?? 0;
  if (exported > 0) parts.push(`导出 ${exported} 个文件`);
  const generated = turn.outcome.artifacts?.length ?? 0;
  if (generated > 0) parts.push(`生成 ${generated} 个文件`);
  return parts.join(" · ");
}

function ProcessStatus({ status, running }: { status: TurnItem["status"]; running: boolean }) {
  if (status === "waiting") return <HelpCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" />;
  if (running) return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-brand-700" />;
  if (status === "error") return <XCircle className="h-3.5 w-3.5 shrink-0 text-red-600" />;
  if (status === "aborted") return <CircleSlash className="h-3.5 w-3.5 shrink-0 text-slate-400" />;
  return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />;
}

/**
 * 去掉流式输出里正在生成中的 JSON 外壳，只留可读的文字。
 *
 * Agent 的最终回答是 JSON（`{"summary": "...", ...}`），流式阶段会看到 `{"summary": "本月` 这种半截。
 * 不处理的话用户会先看到一堆引号和字段名。
 */
function trimJson(text: string): string {
  const m = /"(?:summary|explanation)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text);
  if (m) return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"');
  // 还没到 summary 字段：正在输出 JSON 的骨架，不展示噪音
  if (text.trimStart().startsWith("{")) return "";
  return text;
}

/* ------------------------------------------------------------------ 空态 */

export function EmptyState({ samples, onPick }: { samples: { q: string; tag: string }[]; onPick: (q: string) => void }) {
  return (
    <div className="mx-auto flex h-full max-w-2xl flex-col justify-center px-6 py-10">
      <div className="text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-brand-700 to-brand-500 text-white shadow-sm">
          <Sparkles className="h-6 w-6" />
        </div>
        <h2 className="mt-3 text-[17px] font-semibold text-slate-900">开始一个新的会话</h2>
        <p className="mx-auto mt-1.5 max-w-md text-[13px] leading-relaxed text-slate-500">
          不需要先选库：Agent 会在你的全部可问范围里，按业务域和问题内容定位表与业务口径、
          核对关联路径，并在权限范围内执行查询。同一个会话里可以接着追问。
        </p>
      </div>
      <div className="mt-6 space-y-2">
        {samples.map((s) => (
          <button
            key={s.q}
            type="button"
            onClick={() => onPick(s.q)}
            className="flex w-full items-center gap-3 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-left transition-colors hover:border-brand-300 hover:bg-brand-50/40"
          >
            <span className="badge-slate shrink-0">{s.tag}</span>
            <span className="min-w-0 flex-1 truncate text-[13px] text-slate-700">{s.q}</span>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-300" />
          </button>
        ))}
      </div>
      <div className="mt-6 flex items-center justify-center gap-4 text-[11.5px] text-slate-400">
        <span className="inline-flex items-center gap-1">
          <Database className="h-3 w-3" /> 自动代入数据权限
        </span>
        <span className="inline-flex items-center gap-1">
          <CheckCircle2 className="h-3 w-3" /> 结论可复核
        </span>
        <span className="inline-flex items-center gap-1">
          <Table2 className="h-3 w-3" /> 过程可追溯
        </span>
      </div>
    </div>
  );
}
