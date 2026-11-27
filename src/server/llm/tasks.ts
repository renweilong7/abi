/**
 * 模型任务层（Task Layer）
 *
 * 位置：在 `client.ts`（传输层）之上，在业务模块（ask.ts / intent.ts / 后续的 judge 等）之下。
 *
 *   ┌──────────────────────────────┐
 *   │ 业务模块 ask() / classify()  │  关心「用什么历史、要不要截断」这类**策略**
 *   ├──────────────────────────────┤
 *   │ 任务层 tasks.ts（本文件）     │  关心「system prompt、messages 组装、参数、JSON 解析、计量」
 *   ├──────────────────────────────┤
 *   │ 传输层 client.ts             │  只发 HTTP、超时、错误
 *   └──────────────────────────────┘
 *
 * 为什么要这一层：
 *   之前 6 个调用点各自手拼 messages、各选参数、各自记 token —— 同一件事写了 6 遍，
 *   而且 token 有两套并行计数（span.tokens() 与 tokensUsed +=），容易对不上。
 *   抽出来之后：
 *     - 每个任务是一个「输入 → 结构化输出」的纯函数，并行化时可以直接 Promise.all
 *     - 计量统一在 runTask 里做，调用方只读 result.usage
 *     - 重试语义也能共用同一套骨架（见 TaskSpec.retry）
 *
 * 注意：本层**不读取历史**。历史带多少条、要不要截断，是调用方的策略，
 * 由调用方处理后作为 `history` 传入（见 design doc §关于 message list 的分层）。
 */
import { chat, type ChatMessage, type ChatResult, type LlmConfig } from "./client";
import { extractJson } from "./client";

/* ---------------------------------------------------------------- 核心类型 */

/** 任务定义：一个模型任务的全部静态描述 */
export type TaskSpec<I, O> = {
  /** 任务名，用于错误信息与轨迹 */
  name: string;
  /** system prompt */
  system: (input: I) => string;
  /** 由业务数据组装 messages（不含 system） */
  messages: (input: I) => ChatMessage[];
  /** 调用参数；不填则用 DEFAULT_OPTS */
  options?: TaskOptions;
  /** 把模型原始文本解析成结构化结果；默认按 JSON 解析 */
  parse?: (raw: ChatResult) => O;
};

/** 调用参数：统一默认值，避免各调用点各写一套 */
export type TaskOptions = {
  /** 是否要求模型输出 JSON（response_format: json_object） */
  json?: boolean;
  /** 超时毫秒 */
  timeoutMs?: number;
  /** 覆盖模型配置里的 maxTokens */
  maxTokens?: number;
};

/** 任务的执行结果：结构化产物 + 计量信息 */
export type TaskResult<O> = {
  /** 解析后的结构化结果 */
  data: O;
  /** 模型名（用于轨迹展示；模型可能返回实际使用的版本） */
  model: string;
  /** 本次调用消耗的 token */
  usage: ChatResult["usage"];
  /** 原始文本（排查用） */
  raw: string;
};

/** 默认参数：与抽取前各调用点的主流取值保持一致 */
const DEFAULT_OPTS: TaskOptions = { json: false, timeoutMs: 90_000 };

/**
 * 执行一个任务。
 *
 * 这里是**唯一**记账的地方：调用方拿 TaskResult 自己决定怎么用 usage
 * （进 span 还是累加到 totals），不再各自 +=。
 */
export async function runTask<I, O>(
  spec: TaskSpec<I, O>,
  input: I,
  llm: Pick<LlmConfig, "baseUrl" | "model" | "apiKey" | "temperature" | "maxTokens">,
): Promise<TaskResult<O>> {
  const opts = { ...DEFAULT_OPTS, ...spec.options };
  const raw = await chat(
    llm,
    [{ role: "system", content: spec.system(input) }, ...spec.messages(input)],
    { json: opts.json, timeoutMs: opts.timeoutMs, maxTokens: opts.maxTokens },
  );
  const data = spec.parse ? spec.parse(raw) : (extractJson<O>(raw.content) as O);
  return { data, model: raw.model, usage: raw.usage, raw: raw.content };
}

/**
 * 把已渲染好的消息历史与本轮问题拼成最终 messages。
 *
 * 与 `semantic/prompt.ts` 的 `buildMessageList` 的分工：
 *   - `buildMessageList`：TurnMessage（含查询产物）→ 文本，是**业务渲染**，需要 TurnRecord 知识
 *   - `toMessages`（本函数）：已是 ChatMessage 的历史 + 本轮问题 → 最终列表，是**纯拼装**
 *
 * 业务模块继续用 `buildMessageList` 渲染，渲染结果可直接交给本函数；
 * 两者没有互相替代关系。
 */
export function toMessages(
  question: string,
  history: ChatMessage[],
): ChatMessage[] {
  return [...history, { role: "user", content: question }];
}
