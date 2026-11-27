/**
 * 轨迹采集器：在问数主流程里逐步打点，产出真实的执行轨迹。
 *
 * 用法：
 *   const span = trace.start("recall", "召回治理上下文", describeInput(ctx));
 *   ...干活...
 *   span.end("命中 3 张表", { tables: [...], sections: [...] });
 *   span.note("说明", "…");   // 追加到输出的 sections
 *
 * 关键在于每次调用都记录**真实的**耗时与产物，而不是前端定时器假装进度。
 */
import type {
  Trace,
  TraceKind,
  TraceMessage,
  TraceOutput,
  TraceSection,
  TraceSpan,
  TraceStatus,
  TraceTable,
} from "@/app/(console)/ask/trace-types";

export type SpanHandle = {
  /** 结束本步：summary 显示在时间轴上，output 是展开后看到的产物 */
  end: (summary?: string, output?: TraceOutput, status?: TraceStatus) => void;
  /** 记录 token 消耗（模型调用用），多次调用累加（如 IR 重试） */
  tokens: (n: number) => void;
  /** 往输出的 sections 追加一条键值明细（可多次调用，顺序保留） */
  note: (label: string, value: string, mono?: boolean) => void;
  /** 追加一段说明文本（tone 区分提示 / 警告 / 成功） */
  section: (s: TraceSection) => void;
  /** 追加一张结构化表格 */
  table: (t: TraceTable) => void;
  /** 设置输入（start 时也可以直接传） */
  input: (input: TraceOutput) => void;
  /** 已经过去的毫秒数（span 内部用） */
  elapsed: () => number;
};

export type Tracer = {
  start: (kind: TraceKind, title: string, input?: TraceOutput) => SpanHandle;
  /** 记一条占位说明（如回退原因），带时间点但耗时为 0 */
  note: (kind: TraceKind, title: string, summary: string, status?: TraceStatus) => void;
  /** 标记本次是否走了两阶段 */
  setTwoStage: (v: boolean) => void;
  /** 结束并取快照 */
  finish: () => Trace;
};

export function createTrace(baseTime = Date.now()): Tracer {
  const spans: TraceSpan[] = [];
  let seq = 0;
  let twoStage = false;

  return {
    start(kind, title, input) {
      const startedAt = Date.now();
      const id = `s${++seq}`;
      const span: TraceSpan = {
        id,
        kind,
        title,
        status: "ok",
        startMs: startedAt - baseTime,
        durationMs: 0,
        ...(input ? { input } : {}),
      };
      spans.push(span);

      /** 中途 note / section / table 累积的产物：与 end() 传入的 output 合并，而不是被覆盖 */
      let pending: TraceOutput = {};

      /**
       * 合并规则：
       *   - summary 以 end() 传入的为准，其次中途 note 的
       *   - metrics / tables / sections 按「中途 → 结束时」的顺序拼接
       */
      const merge = (final?: TraceOutput, summary?: string): TraceOutput => {
        const merged: TraceOutput = {
          summary: final?.summary ?? summary ?? pending.summary,
          metrics: [...(pending.metrics ?? []), ...(final?.metrics ?? [])],
          tables: [...(pending.tables ?? []), ...(final?.tables ?? [])],
          sections: [...(pending.sections ?? []), ...(final?.sections ?? [])],
          messages: [...(pending.messages ?? []), ...(final?.messages ?? [])],
        };
        if (!merged.metrics?.length) delete merged.metrics;
        if (!merged.tables?.length) delete merged.tables;
        if (!merged.sections?.length) delete merged.sections;
        if (!merged.messages?.length) delete merged.messages;
        return merged;
      };

      const push = (patch: Partial<TraceOutput>) => {
        pending = {
          summary: pending.summary ?? patch.summary,
          metrics: [...(pending.metrics ?? []), ...(patch.metrics ?? [])],
          tables: [...(pending.tables ?? []), ...(patch.tables ?? [])],
          sections: [...(pending.sections ?? []), ...(patch.sections ?? [])],
          messages: [...(pending.messages ?? []), ...(patch.messages ?? [])],
        };
        span.output = merge();
        if (pending.summary) span.summary = pending.summary;
      };

      return {
        end(summary, output, status) {
          span.durationMs = Date.now() - startedAt;
          const merged = merge(output, summary);
          pending = {};
          if (merged.summary !== undefined) span.summary = merged.summary;
          if (merged.metrics || merged.tables || merged.sections || merged.messages) span.output = merged;
          if (status !== undefined) span.status = status;
        },
        tokens(n) {
          span.tokens = (span.tokens ?? 0) + n;
        },
        note(label, value, mono) {
          push({ sections: [{ label, value, mono }] });
        },
        section(s) {
          push({ sections: [s] });
        },
        table(t) {
          push({ tables: [t] });
        },
        input(i) {
          span.input = { ...(span.input ?? {}), ...i };
        },
        elapsed() {
          return Date.now() - startedAt;
        },
      };
    },

    note(kind, title, summary, status = "warn") {
      const now = Date.now();
      spans.push({
        id: `s${++seq}`,
        kind,
        title,
        status,
        startMs: now - baseTime,
        durationMs: 0,
        summary,
      });
    },

    setTwoStage(v) {
      twoStage = v;
    },

    finish() {
      return {
        totalMs: Date.now() - baseTime,
        twoStage,
        spans: spans.sort((a, b) => a.startMs - b.startMs),
      };
    },
  };
}

/* ------------------------------------------------------------------ 构造工具 */

/**
 * 一次模型调用实际发出的 messages，按条记录到轨迹的输入里。
 *
 * 与过去 formatPromptForTrace 的区别：不再把 system 与对话拼成一段
 * 「【系统提示词】…【对话】…」的文本 —— 那种写法看起来像「只发了一条拼接好的 prompt」，
 * 也看不出每条消息的角色与边界。这里保留 chat() 的原始入参，UI 一条一条渲染。
 *
 * 每条内容都会完整保存：超长只是折叠展示，不截断 —— 排查问题时需要看到原文。
 */
export function traceMessages(messages: TraceMessage[]): TraceOutput {
  // 拷贝一份：调用方会继续往 messages 数组里 push（如带失败原因的重试），
  // 直接引用会让「本次实际发送的内容」被后续轮次改动
  return { messages: messages.map((m) => ({ role: m.role, content: m.content })) };
}
