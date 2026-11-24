/**
 * 轨迹采集器：在问数主流程里逐步打点，产出真实的执行轨迹。
 *
 * 用法：
 *   const trace = createTrace(Date.now());
 *   const span = trace.start("recall", "召回治理上下文");
 *   ...干活...
 *   span.end("命中 3 张表", [{ label: "表", value: "a, b, c" }]);
 *
 * 关键在于每次调用都记录**真实的**耗时与产物，而不是前端定时器假装进度。
 */
import type { Trace, TraceKind, TraceSpan, TraceStatus } from "@/app/(console)/ask/trace-types";

export type SpanHandle = {
  end: (summary?: string, detail?: TraceSpan["detail"], status?: TraceStatus) => void;
  /** 记录 token 消耗（模型调用用） */
  tokens: (n: number) => void;
  /** 打一个额外的键值明细 */
  note: (label: string, value: string, mono?: boolean) => void;
  /** 已经过去的毫秒数（span 内部用） */
  elapsed: () => number;
};

export type Tracer = {
  start: (kind: TraceKind, title: string) => SpanHandle;
  /** 直接记一条不占时长的说明（如回退原因） */
  note: (kind: TraceKind, title: string, summary: string, status?: TraceStatus) => void;
  /** 标记本次是否走了两阶段 */
  setTwoStage: (v: boolean) => void;
  /** 结束并取快照 */
  finish: () => Trace;
};

export function createTrace(baseTime = Date.now()): Tracer {
  const spans: TraceSpan[] = [];
  const details = new Map<string, NonNullable<TraceSpan["detail"]>>();
  let seq = 0;
  let twoStage = false;

  return {
    start(kind, title) {
      const startedAt = Date.now();
      const id = `s${++seq}`;
      const span: TraceSpan = {
        id,
        kind,
        title,
        status: "ok",
        startMs: startedAt - baseTime,
        durationMs: 0,
      };
      spans.push(span);

      return {
        end(summary, detail, status) {
          span.durationMs = Date.now() - startedAt;
          if (summary !== undefined) span.summary = summary;
          if (detail !== undefined) span.detail = detail;
          if (status !== undefined) span.status = status;
        },
        tokens(n) {
          span.tokens = n;
        },
        note(label, value, mono) {
          const cur = details.get(id) ?? [];
          cur.push({ label, value, mono });
          details.set(id, cur);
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
      // 合并中途累积的明细
      for (const s of spans) {
        const extra = details.get(s.id);
        if (extra?.length) s.detail = [...(s.detail ?? []), ...extra];
      }
      return {
        totalMs: Date.now() - baseTime,
        twoStage,
        spans: spans.sort((a, b) => a.startMs - b.startMs),
      };
    },
  };
}
