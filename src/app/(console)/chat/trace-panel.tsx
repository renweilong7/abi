"use client";

/**
 * 轨迹面板（参考 DSH 轨迹页）
 *
 * 结构：
 *   ┌ 概览（时长 / 轮次 / 调用数 · 泳道时间轴）┐
 *   ├ 列表（模型调用、工具调用、助手消息逐条）  ┬ 详情（选中项的参数 / 结果 / 计时）
 *
 * 与「执行步骤」的区别：
 *   - 步骤是给用户看的主线（辅助工具折叠、按阶段分组）
 *   - 轨迹是给排查用的**全量记录**：一次调用不落，模型的每次回复、工具的每个入参与返回都在
 * 两者数据同源（`TraceItem[]`），但服务于不同的使用场景，所以分成两个视图而不是合并。
 */
import { useMemo, useState } from "react";
import {
  X,
  Brain,
  Wrench,
  MessageSquare,
  Info,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Loader2,
  ChevronRight,
  Copy,
  Check,
} from "lucide-react";
import { cn } from "@/components/ui/cn";
import type { TraceItem } from "./chat-types";
import { formatMs } from "./step-timeline";

export function TracePanel({
  items,
  totalMs,
  title,
  onClose,
}: {
  items: TraceItem[];
  totalMs: number;
  title: string;
  onClose: () => void;
}) {
  /**
   * 默认选中**最后一条**：打开轨迹时用户通常想看「刚才到底发生了什么」，
   * 空着右侧详情区等于让用户多点一次。
   */
  const [selectedId, setSelectedId] = useState<string | null>(() => items[items.length - 1]?.id ?? null);
  const [kindFilter, setKindFilter] = useState<"all" | "model" | "tool">("all");

  const counts = useMemo(() => {
    const model = items.filter((i) => i.kind === "model").length;
    const tool = items.filter((i) => i.kind === "tool").length;
    return { model, tool, total: model + tool };
  }, [items]);

  const visible = useMemo(
    () => (kindFilter === "all" ? items : items.filter((i) => i.kind === kindFilter)),
    [items, kindFilter],
  );

  const selected = items.find((i) => i.id === selectedId) ?? null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 头部 */}
      <div className="flex items-center justify-between border-b border-slate-200 px-3.5 py-2.5">
        <div className="min-w-0">
          <h2 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">轨迹</h2>
          <p className="mt-0.5 line-clamp-1 text-[12px] text-slate-600">{title}</p>
        </div>
        <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600" aria-label="关闭轨迹面板">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 概览：不用泳道时间轴，只保留可核对的计数与总耗时 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-200 px-3.5 py-2 text-[11.5px] text-slate-500">
        <span className="inline-flex items-center gap-1">
          <Brain className="h-3 w-3 text-violet-600" />
          模型 {counts.model}
        </span>
        <span className="inline-flex items-center gap-1">
          <Wrench className="h-3 w-3 text-amber-600" />
          工具 {counts.tool}
        </span>
        <span className="num">耗时 {formatMs(totalMs)}</span>
      </div>

      {/* 列表 + 详情 */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 w-[46%] shrink-0 flex-col border-r border-slate-200">
          <div className="flex items-center gap-1 border-b border-slate-100 px-2 py-1.5">
            {(
              [
                { key: "all", label: `全部 ${items.length}` },
                { key: "model", label: `模型 ${counts.model}` },
                { key: "tool", label: `工具 ${counts.tool}` },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setKindFilter(f.key)}
                className={cn(
                  "rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
                  kindFilter === f.key ? "bg-brand-50 text-brand-800" : "text-slate-500 hover:bg-slate-100",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto py-1">
            {visible.length === 0 && <li className="px-2 py-4 text-center text-[11.5px] text-slate-400">暂无记录</li>}
            {visible.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(item.id)}
                  className={cn(
                    "flex w-full items-start gap-1.5 px-2 py-1.5 text-left transition-colors",
                    selectedId === item.id ? "bg-brand-50/70" : "hover:bg-slate-50",
                  )}
                >
                  <ItemIcon item={item} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5">
                      <span className="truncate text-[12px] font-medium text-slate-800">{item.title}</span>
                      {item.durationMs !== undefined && (
                        <span className="num shrink-0 text-[10.5px] text-slate-400">{formatMs(item.durationMs)}</span>
                      )}
                    </span>
                    {item.summary && <span className="mt-0.5 line-clamp-2 block text-[11px] leading-snug text-slate-500">{item.summary}</span>}
                  </span>
                  <ChevronRight className="mt-1 h-3 w-3 shrink-0 text-slate-300" />
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {selected ? <TraceDetail item={selected} /> : (
            <p className="px-3 py-6 text-center text-[11.5px] text-slate-400">选择左侧任一条查看详情</p>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 详情 */

function TraceDetail({ item }: { item: TraceItem }) {
  return (
    <div className="space-y-3 p-3">
      <div>
        <div className="flex items-center gap-1.5">
          <ItemIcon item={item} />
          <h3 className="text-[13px] font-semibold text-slate-900">{item.title}</h3>
        </div>
        <dl className="mt-1.5 space-y-1 text-[11.5px]">
          <Row label="状态" value={statusText(item.status)} />
          <Row label="开始" value={formatMs(item.startMs)} />
          {item.durationMs !== undefined && <Row label="耗时" value={formatMs(item.durationMs)} />}
          {item.meta?.model && <Row label="模型" value={item.meta.model} />}
          {item.meta?.tokens && (
            <Row
              label="token"
              value={[item.meta.tokens.input !== undefined ? `入 ${item.meta.tokens.input}` : "", item.meta.tokens.output !== undefined ? `出 ${item.meta.tokens.output}` : ""]
                .filter(Boolean)
                .join(" · ") || "—"}
            />
          )}
        </dl>
      </div>

      {item.summary && (
        <div>
          <p className="mb-1 text-[11px] font-medium text-slate-500">摘要</p>
          <p className="whitespace-pre-wrap rounded-lg bg-slate-50 p-2 text-[11.5px] leading-relaxed text-slate-700">{item.summary}</p>
        </div>
      )}

      {item.input !== undefined && item.input !== null && (
        <JsonBlock label="参数" value={item.input} />
      )}
      {item.output !== undefined && item.output !== null && (
        <JsonBlock label="结果" value={unwrapOutput(item.output)} />
      )}
    </div>
  );
}

/**
 * 渲染一段结构化数据。
 *
 * 常见坑：`{ text: "{\"summary\": ...}" }` —— 值本身是**被序列化过的字符串**，
 * 直接 JSON.stringify 会得到满屏转义的 \" 与 \n，可读性为零。
 * 这里遇到「看起来是 JSON 的字符串」就解开再展示。
 */
/** 详情区单块的最大展示字符数（只影响**显示**，不影响数据与模型） */
const DISPLAY_LIMIT = 8000;

/**
 * 展示一段结构化数据。
 *
 * 关于「截断」：这里的限制**只影响浏览器里的展示**。
 *   工具发给模型的文本、落库的轨迹、以及原始返回值都是完整的；
 *   超长时给出「复制完整内容」，让需要核对的人能拿到全文。
 * 措辞上刻意区分「显示不完整」与「数据被截断」——后者在结果集里另有含义（LIMIT 截断）。
 */
function JsonBlock({ label, value }: { label: string; value: unknown }) {
  const text = stringifyReadable(value);
  const overLimit = text.length > DISPLAY_LIMIT;
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用（非 https / 无权限）时静默失败 */
    }
  };

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="text-[11px] font-medium text-slate-500">{label}</p>
        <div className="flex items-center gap-1.5">
          {overLimit && (
            <span className="text-[10.5px] text-amber-700" title="仅为界面展示限制：数据本身与模型看到的都是完整内容">
              界面仅显示前 {DISPLAY_LIMIT.toLocaleString()} 字符（共 {text.length.toLocaleString()}）
            </span>
          )}
          <button
            type="button"
            onClick={copy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            title={overLimit ? "复制完整内容（含未显示的部分）" : "复制内容"}
          >
            {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
            {copied ? "已复制" : overLimit ? "复制完整内容" : "复制"}
          </button>
        </div>
      </div>
      <pre className="num max-h-[340px] overflow-auto rounded-lg bg-slate-50 p-2 text-[11px] leading-relaxed text-slate-700">
        {overLimit ? `${text.slice(0, DISPLAY_LIMIT)}\n\n…［界面省略了后面 ${(text.length - DISPLAY_LIMIT).toLocaleString()} 个字符，点「复制完整内容」可取全文］` : text}
      </pre>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <dt className="w-10 shrink-0 text-slate-400">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-slate-700">{value}</dd>
    </div>
  );
}

/* ------------------------------------------------------------------ 小组件 */

function ItemIcon({ item }: { item: TraceItem }) {
  if (item.status === "running") return <Loader2 className="mt-0.5 h-3 w-3 shrink-0 animate-spin text-brand-700" />;
  if (item.status === "error") return <XCircle className="mt-0.5 h-3 w-3 shrink-0 text-red-600" />;
  if (item.kind === "model") return <Brain className="mt-0.5 h-3 w-3 shrink-0 text-violet-600" />;
  if (item.kind === "tool") return <Wrench className="mt-0.5 h-3 w-3 shrink-0 text-amber-600" />;
  if (item.kind === "assistant") return <MessageSquare className="mt-0.5 h-3 w-3 shrink-0 text-slate-500" />;
  if (item.kind === "error") return <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-red-600" />;
  if (item.kind === "thought") return <Info className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />;
  return <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />;
}

function statusText(status: TraceItem["status"]): string {
  return status === "running" ? "进行中" : status === "error" ? "失败" : "已完成";
}

/** 把值转成可读文本：嵌套的 JSON 字符串会被展开 */
function stringifyReadable(value: unknown): string {
  if (typeof value === "string") {
    const t = value.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(t), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (value && typeof value === "object") {
    // 对象里的字符串字段若是 JSON，同样展开（保留字段名，阅读时能分清是哪个字段）
    const unwrapped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string") {
        const t = v.trim();
        if (t.startsWith("{") || t.startsWith("[")) {
          try {
            unwrapped[k] = JSON.parse(t);
            continue;
          } catch {
            /* 保留原值 */
          }
        }
      }
      unwrapped[k] = v;
    }
    return JSON.stringify(unwrapped, null, 2);
  }
  return String(value ?? "");
}

/**
 * 助手消息的 output 形如 `{ text: "{\"summary\": ...}", toolCalls: ["execute_sql"] }`。
 *
 * 外层这层包装没有信息量，但直接扔掉会丢 toolCalls。这里把 text 解开后**平铺**到同一层：
 *   { summary, explanation, sql, ... , toolCalls: [...] }
 * 比「嵌套两层的转义 JSON」好读得多，也不丢信息。
 */
function unwrapOutput(output: unknown): unknown {
  if (!output || typeof output !== "object" || Array.isArray(output)) return output;
  const o = output as Record<string, unknown>;
  const keys = Object.keys(o);
  // 只处理 { text, toolCalls } 这种已知包装；其它结构原样展示
  if (keys.some((k) => k !== "text" && k !== "toolCalls")) return output;
  const text = typeof o.text === "string" ? o.text.trim() : "";
  let parsed: unknown = null;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const calls = Array.isArray(o.toolCalls) ? o.toolCalls : [];
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return calls.length > 0 ? { ...(parsed as Record<string, unknown>), toolCalls: calls } : parsed;
  }
  // 纯文本回复：直接展示文本，工具调用单独带上
  if (typeof o.text === "string") return calls.length > 0 ? { text: o.text, toolCalls: calls } : o.text;
  return output;
}
