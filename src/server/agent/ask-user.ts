/**
 * ask_user：内置 Agent 向用户提问（**只给 ABI 自己的 Agent 用，不进 MCP**）
 *
 * 为什么要单独一层：
 *   外部接入的 Agent（Codex / Claude Code / Cursor 等）自己也带 ask_user / AskUserQuestion
 *   这类能力，它们在自己的进程里就能问用户。如果我们再通过 MCP 暴露一个同名的
 *   ask_user，同一个客户端里会出现两个「问用户」的工具，模型会选错、语义也会打架。
 *   所以它**不在 `ALL_TOOLS` 里**（MCP 的 tools/list 看不到它），只由 Pi 扩展注入。
 *
 * 交互模型（问答期间本轮保持等待，不是另起一条消息）：
 *   1. 模型调 `ask_user` → 工具向 UI 推一条 `question` 事件，然后 await 用户的答复
 *   2. 用户在对话流里作答 → `POST /api/conversations/turn/answer` → 同一个进程里
 *      的 `AskUserBroker` 把答复交给等待中的工具调用
 *   3. 工具把答复作为结果返回给模型，模型接着原来那条思路往下走
 *
 * 会话按 **conversationId** 登记：一轮的浏览器连接断了（刷新、切页面）也还能从
 * `/api/conversations/turn` 拿到答案继续跑，答案不会因为 SSE 断开就丢。
 *
 * 所有等待都有上限（单次问题 10 分钟、连续提问最多 3 次）：
 * 等待期间该轮持续占用 SSE、会话锁和一根数据库连接，不能让一个没人看的页面
 * 把它永远挂住。
 */
import { z } from "zod";

/** 单次提问的最长等待（超过则按「未回答」返回给模型） */
export const ASK_TIMEOUT_MS = 10 * 60 * 1000;
/** 一段运行里最多连续提问几轮（防止模型用提问代替干活） */
export const MAX_ASKS_PER_RUN = 3;

export const askUserInput = z.object({
  question: z.string().min(1).max(500).describe("要问用户的问题。一句话说清缺什么信息，用户读完就知道该回什么"),
  options: z
    .array(z.string().min(1).max(120))
    .min(2)
    .max(6)
    .optional()
    .describe(
      "可选项（2~6 个）。只在答案确实是有限几个之一时给；开放性问题不要给，留空让用户自由回答。" +
        "选项要能让用户**脱离上下文直接看懂**：问「用哪个库」时写库名，别只写 datasourceId",
    ),
  allowCustom: z
    .boolean()
    .optional()
    .describe("给了 options 时用户是否还能自己输入。默认 true；只有业务上必须从固定项里选一个时才设 false"),
  kind: z
    .enum(["clarify", "confirm"])
    .optional()
    .describe("clarify=补充缺失信息（默认）；confirm=执行前的确认（有副作用或代价高的操作）"),
  context: z
    .string()
    .max(500)
    .optional()
    .describe("简短背景：为什么需要问。例如「销售域有 3 张订单表，口径不同」。不要复述问题本身"),
});

export type AskUserInput = z.infer<typeof askUserInput>;

export type AskUserOutput =
  | { status: "answered"; index: number; answer: string; byUser: true }
  /**
   * 用户没有回答：超时 / 本轮结束 / 用户停止 / 当前环境不支持提问。
   * `advice` 让模型知道该退化成什么行为（通常是「按最合理的假设继续，并在结论里说明假设」）。
   */
  | { status: "unanswered"; reason: "timeout" | "run_ended" | "aborted" | "unavailable"; message: string };

/** 推给 UI / 回给路由的一层形状（与 SSE 的 `question` 事件同构） */
export type QuestionEvent = {
  id: string;
  turnId: string | null;
  question: AskUserInput["question"];
  options?: string[];
  allowCustom: boolean;
  kind: "clarify" | "confirm";
  context?: string;
};

type PendingAsk = {
  id: string;
  turnId: string | null;
  question: QuestionEvent;
  settle: (outcome: AskOutcome) => void;
};

type AskOutcome = { answer: string } | { reason: "timeout" | "run_ended" | "aborted" | "unavailable" };

/**
 * 提问的「出口」与「状态」。
 *
 * `sink` 由调用方决定问题怎么出到 UI（内置 Agent 是 SSE 事件），
 * broker 自己只负责「等答复」这部分状态机。
 */
export type AskUserSession = {
  /** 一次运行内的提问计数（跨重连保留，防止刷新后无限提问） */
  askCount: number;
  pending?: PendingAsk;
  /** 该会话正在等待的那个问题的答复（重连时回放用） */
  last?: QuestionEvent & { answered?: { answer: string } };
  closed: boolean;
  sink?: AskSink;
  /**
   * 当前这一轮运行的身份。
   *
   * 只有身份**仍然匹配**时才把问题发出去：上一轮结束晚于下一轮开始（SSE 断开后
   * 才写出 done）时，旧运行不能把自己的问题塞进新一轮的界面里。
   */
  runId?: string;
};

/** 问题怎么送到用户面前 + 用户怎么拿到「正在等待」的状态 */
export type AskSink = {
  /** 出现了一个新问题 */
  onQuestion: (q: QuestionEvent) => void;
  /** 用户已回答（用于把卡片标成完成） */
  onAnswer: (id: string, answer: string) => void;
  /** 本轮不再等待该问题（超时 / 停止） */
  onClose: (id: string, reason: Exclude<AskOutcome, { answer: string }>["reason"]) => void;
};

const sessions = new Map<string, AskUserSession>();

function newSession(): AskUserSession {
  return { askCount: 0, closed: false };
}

/** 登记一段运行（`runTask` 开始时调用）；同一会话重复开始会先清掉上一段的等待 */
export function registerAskSession(
  conversationId: string | null | undefined,
  sink?: AskSink,
): AskUserSession {
  if (!conversationId) return { ...newSession(), sink };
  const existing = sessions.get(conversationId);
  // 上一轮还没释放的等待：直接结束它，避免旧调用一直挂着
  existing?.pending?.settle({ reason: "run_ended" });
  const session: AskUserSession = {
    askCount: existing?.askCount ?? 0,
    closed: false,
    sink,
    last: existing?.last,
  };
  sessions.set(conversationId, session);
  return session;
}

/** 一段运行结束（`runTask` 的 finally 调用）：把还在等的问题收掉 */
export function closeAskSession(session: AskUserSession | null | undefined): void {
  if (!session) return;
  session.closed = true;
  const p = session.pending;
  session.pending = undefined;
  p?.settle({ reason: "run_ended" });
}

/** 取某会话的提问会话对象（可能是别处登记的）；没有则 undefined */
export function getAskSession(conversationId: string): AskUserSession | undefined {
  return sessions.get(conversationId);
}

/** 找到某会话正在等待的问题（重连接口用） */
export function getPendingQuestion(conversationId: string): QuestionEvent | undefined {
  const s = sessions.get(conversationId);
  return s?.pending && !s.closed ? s.pending.question : undefined;
}

/** 已结束的问题（重连时也要能回放「这一轮问过什么、答了什么」） */
export function getLastQuestion(conversationId: string): (QuestionEvent & { answered?: { answer: string } }) | undefined {
  return sessions.get(conversationId)?.last;
}

/**
 * 用户答复。返回 false 表示没有可答的问题（已超时 / 已被别的标签页答掉）。
 *
 * 先 `settle` 再清 `pending`：同一个问题只能被答一次，重复提交拿到的就是 false。
 */
export function submitAnswer(
  conversationId: string,
  questionId: string,
  answer: string,
  requireTurnId?: string | null,
): boolean {
  const s = sessions.get(conversationId);
  const p = s?.pending;
  if (!s || s.closed || !p || p.id !== questionId) return false;
  if (requireTurnId && s.last?.turnId && s.last.turnId !== requireTurnId) return false;
  s.pending = undefined;
  if (s.last?.id === questionId) s.last = { ...s.last, answered: { answer } };
  s.sink?.onAnswer(questionId, answer);
  p.settle({ answer });
  return true;
}

/** 提问失败的原因（给模型一段可执行的说明，而不是一句「失败了」） */
function reasonMessage(reason: Exclude<AskOutcome, { answer: string }>["reason"], sid: string | null): string {
  switch (reason) {
    case "timeout":
      return "等用户回答超时（10 分钟）。不要再尝试提问：按你认为最合理的假设继续，并在最终结论里写明这个假设。";
    case "run_ended":
      return "这一轮已经结束，用户不会再回答。请用现有信息给出最佳回答，并说明还缺什么。";
    case "aborted":
      return "用户中止了本轮。";
    default:
      return sid
        ? "当前环境不支持向用户提问。请用现有信息自行推进，必要时在回答里说明假设。"
        : "这段运行没有可交互的会话，无法向用户提问。请用现有信息自行推进，必要时在回答里说明假设。";
  }
}

/**
 * 发起一次提问并等待答复。
 *
 * `signal` 来自 Pi 的工具调用：用户点「停止」时它会被 abort，这里立即返回
 * `aborted`，模型不会再看到一个「凭空冒出来的答案」。
 */
export function askUser(
  session: AskUserSession | null,
  input: AskUserInput,
  opts: { sessionId: string | null; turnId: string | null; signal?: AbortSignal },
): Promise<AskUserOutput> {
  const sid = opts.sessionId;
  const give = (reason: Exclude<AskOutcome, { answer: string }>["reason"]): AskUserOutput => ({
    status: "unanswered",
    reason,
    message: reasonMessage(reason, sid),
  });

  if (!session || session.closed || !session.sink) return Promise.resolve(give("unavailable"));
  const runId = session.runId;
  if (opts.signal?.aborted) return Promise.resolve(give("aborted"));
  if (session.askCount >= MAX_ASKS_PER_RUN) {
    return Promise.resolve({
      status: "unanswered",
      reason: "unavailable",
      message: `本次对话已经问过 ${MAX_ASKS_PER_RUN} 次，不能再问了。请按当前信息给出最佳回答，并用一句话说明假设。`,
    });
  }
  // 同一个会话同一时刻只允许一个问题：并发提问会让 UI 出现两张卡片，也分不清答的是哪个
  if (session.pending) return Promise.resolve(give("unavailable"));

  session.askCount += 1;
  const id = `q_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const question: QuestionEvent = {
    id,
    turnId: opts.turnId,
    question: input.question,
    options: input.options,
    allowCustom: input.allowCustom !== false,
    kind: input.kind ?? "clarify",
    context: input.context,
  };
  session.last = question;
  session.sink.onQuestion(question);

  return new Promise<AskUserOutput>((resolve) => {
    let done = false;
    const timer = setTimeout(() => finish({ reason: "timeout" }), ASK_TIMEOUT_MS);
    const onAbort = () => finish({ reason: "aborted" });

    function finish(outcome: AskOutcome): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (session!.pending?.id === id) session!.pending = undefined;
      if ("answer" in outcome) {
        // 答的是第几个选项（模型据此判断用户选了什么；自由输入时为 -1）
        const idx = question.options?.indexOf(outcome.answer) ?? -1;
        resolve({ status: "answered", index: idx, answer: outcome.answer, byUser: true });
        return;
      }
      // 只有仍是这一轮运行时才通知 UI：换轮之后旧问题已经不在界面上
      if (!runId || session!.runId === runId) session!.sink?.onClose(id, outcome.reason);
      resolve(give(outcome.reason));
    }

    session!.pending = { id, turnId: opts.turnId, question, settle: finish };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 测试用：清空所有会话状态 */
export function resetAskSessions(): void {
  for (const s of sessions.values()) s.pending?.settle({ reason: "run_ended" });
  sessions.clear();
}

/**
 * 工具描述。
 *
 * 关键约束都写在描述里，因为模型**只**靠它决定什么时候调、怎么调：
 *   - 能用工具查到的不要问（平台里能查的东西去查，别把查得到的东西问用户）
 *   - 数据源 / 表名这类确定性选项让他参考环境信息，不要用开放问题打断
 *   - 一次只问一个点，问题要自足（用户面前只有这一张卡片，看不到上下文）
 */
export const askUserToolDescription =
  "向用户提问并等待答复，用于补齐**只有用户知道、且工具查不到**的信息：需求有歧义、口径有多种合理理解、" +
  "要执行的查询代价很高或有副作用需要确认、以及必须在几个业务方案里二选一。" +
  "提交问题后本轮会暂停，用户回答后你会在同一个位置拿到答复并继续。" +
  "**不要**用它问平台里能查到的东西（表结构、字段、指标口径、可用数据源——这些去调用工具），" +
  "也不要问用户已经在上文说过的信息。一次只问一个最关键的问题；" +
  "能从上下文推断出合理默认值时，先按默认继续，并把假设写进结论，而不是打断用户。" +
  "问题要能独立读懂：用户面前只有这张卡片。答案确实是有限几个之一时给 options，" +
  "否则不要给，让用户自由叙述。最多连续提问 3 次，用户不回答时要给出带假设的结论。";

export const askUserTool = {
  name: "ask_user",
  description: askUserToolDescription,
  input: askUserInput,
};
