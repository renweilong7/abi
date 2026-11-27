/**
 * 提问分流：在进入问数链路之前，先判断这句话到底想干什么。
 *
 * 背景：问数入口原先对所有输入一视同仁——「你好」「你是谁」「这里能查什么」
 * 也会被塞进几张热度最高的表，要求模型产出一条 SQL。闲聊被当成口径不清，
 * 用户只会收到一句「请补充业务口径」，体验很差。
 *
 * 三类意图：
 *   chitchat  闲聊 / 打招呼 / 感谢 / 能力询问 → 由模型直接简短回复，不检索、不生成 SQL
 *   meta      问平台本身（有哪些表、指标、术语、权限范围、平台怎么用）→ 用治理元数据如实回答
 *   data      查数据 → 走原有问数主流程（检索 → Prompt → LLM → 闸门 → 执行）
 *
 * 兜底原则：**判不准就当 data**。误判成闲聊会让用户查不到数据，
 * 误判成数据最多是一次「需要澄清」，代价小得多。判定调用本身失败也一律按 data 走。
 */
import { db } from "@/server/db";
import { datasources, glossary, metrics, objects, semanticTables } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import type { ChatMessage, LlmConfig } from "@/server/llm/client";
import { runTask, type TaskSpec } from "@/server/llm/tasks";
import { buildMessageList, type TurnMessage } from "./prompt";
import { tableAllowed, type AccessPlan } from "@/server/policy/access";

export type Intent = "data" | "chitchat" | "meta";

export type Classified = {
  intent: Intent;
  /** 模型为什么这么判（进轨迹，便于排查误判） */
  reason: string;
  /** 判定方式：模型 / 纯规则（模型不可用时的兜底） */
  by: "model" | "rule";
  model?: string;
  tokens: number;
};

/**
 * 不依赖模型的强信号：纯寒暄词。
 * 只用来在模型不可用时兜底，以及日志里对照模型判定是否离谱。
 */
const GREETING =
  /^(你好|您好|hi|hello|hey|嗨|哈喽|在吗|在不在|早|早上好|下午好|晚上好|晚安|谢谢|多谢|感谢|辛苦了?|thx|thanks|ok|好的|收到|明白了?|再见|拜拜)([\s,，.。!！?？~～、]|$)*$/i;

export function looksLikePureGreeting(q: string): boolean {
  return GREETING.test(q.trim());
}

/* ------------------------------------------------------------------ 分类 */

const CLASSIFY_SYSTEM = `你是企业智能问数助手的意图分类器。用户会在一个「数据问数」工作台里输入一句话，
你要判断它属于哪一类，只输出 JSON，不要解释。

分类定义：
- "data"：想查询或分析数据库里的数据。例如「上月各区域销售额」「有多少客户」「按省份看订单量」。
  只要用户给出的是可以用 SQL 回答的业务问题，就属于 data。
- "chitchat"：与数据、与本平台都无关的闲聊。例如「你好」「你是谁」「讲个笑话」「谢谢」「你能做什么」
  「今天天气怎么样」。
- "meta"：问这个平台/数据源本身有什么、怎么用、自己的权限范围。例如「这里能查什么」
  「有哪些指标」「我的数据权限是什么」「这个平台怎么用」「有哪些表可以问」。

判断要点：
- 不确定时选 "data"。把闲聊判成 data 只是一次多余的查询，把数据问题判成闲聊会直接答不出。
- 「你是谁 / 你能做什么」选 chitchat；「你能查哪些数据 / 有哪些表」选 meta。
- 只是闲聊里顺带提到业务词（如「你好，今天真热」），仍然选 chitchat。

只输出 JSON：
{"intent":"data"|"chitchat"|"meta","reason":"≤30 字的中文判断依据"}`;

/** 分类任务的输入：事实清单 + 调用方已按策略截好的历史 */
type ClassifyInput = { facts: string; recent: ChatMessage[] };

const CLASSIFY_TASK: TaskSpec<ClassifyInput, { intent?: string; reason?: string }> = {
  name: "intent-classify",
  // 事实清单（可见表 / 指标）拼在 system 末尾，帮助模型区分「数据问题」和「闲聊」
  system: ({ facts }) => (facts ? `${CLASSIFY_SYSTEM}\n\n${facts}` : CLASSIFY_SYSTEM),
  messages: ({ recent }) => recent,
  options: { json: true, timeoutMs: 15_000, maxTokens: 200 },
};

export async function classifyQuestion(args: {
  question: string;
  history: TurnMessage[];
  /** 当前数据源可见的表名与指标名，帮助模型区分「数据问题」和「闲聊」 */
  hint: { tables: string[]; metrics: string[] };
  llm: LlmConfig | null;
}): Promise<Classified> {
  const { question, history, hint, llm } = args;

  if (!llm) {
    return {
      intent: looksLikePureGreeting(question) ? "chitchat" : "data",
      reason: "未配置模型，按寒暄词兜底",
      by: "rule",
      tokens: 0,
    };
  }

  /**
   * 历史策略属于**调用方**的决定：分类不需要长上下文，
   * 只带最近 4 条、每条截 120 字，避免闲聊拖着长解释把问题淹没。
   * 渲染（TurnMessage → 文本）仍复用 prompt.ts，格式转换交给任务层。
   */
  const recent = buildMessageList(
    question,
    history.slice(-4).map((h) => ({ ...h, content: h.content.slice(0, 120) })),
  );
  const facts = [
    hint.tables.length ? `本数据源可用表：${hint.tables.slice(0, 20).join("、")}` : "",
    hint.metrics.length ? `已认证指标：${hint.metrics.slice(0, 20).join("、")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const r = await runTask(CLASSIFY_TASK, { facts, recent }, llm);
    const intent = normalizeIntent(r.data.intent);
    // 模型给了无法识别的意图值 → 视同分类失败，走下方兜底
    if (!intent) throw new Error(`未知意图：${r.data.intent ?? ""}`);
    return {
      intent,
      reason: (r.data.reason ?? "").slice(0, 60),
      by: "model",
      model: r.model,
      tokens: r.usage.total,
    };
  } catch (e) {
    // 分类失败不能挡路：按寒暄词兜底，其余一律走问数
    return {
      intent: looksLikePureGreeting(question) ? "chitchat" : "data",
      reason: `分类失败（${(e as Error).message.slice(0, 40)}），按兜底规则处理`,
      by: "rule",
      tokens: 0,
    };
  }
}

export function normalizeIntent(v: string | undefined): Intent | null {
  const s = (v ?? "").trim().toLowerCase();
  if (s === "data" || s === "chitchat" || s === "meta") return s;
  // 容忍模型输出中文标签
  if (s === "闲聊" || s === "寒暄") return "chitchat";
  if (s === "平台" || s === "元数据" || s === "关于平台") return "meta";
  if (s === "数据" || s === "问数") return "data";
  return null;
}

/* ------------------------------------------------------------------ 闲聊回复 */

const CHITCHAT_SYSTEM = `你是企业数据治理与智能问数平台 ABI 里的助手。用户现在说的是与数据分析无关的话，
请用一两句自然、友好的中文简短回应，不要输出 SQL，不要渲染图表，也不要长篇大论。

回应原则：
- 先自然接话；如果合适，顺带把话题引回「你可以让我查数据」
- 不要编造数据：你在这里拿不到任何查询结果，绝不能声称查到了什么数、给了什么结论
- 不确定的事就说不确定
- 不要使用 Markdown 标题和列表，直接说话`;

/** 闲聊任务的输入：已按策略择取的最近对话文本 + 本轮问题 */
type ChitchatInput = { recent: string; question: string };

const CHITCHAT_TASK: TaskSpec<ChitchatInput, string> = {
  name: "reply-chitchat",
  system: () => CHITCHAT_SYSTEM,
  messages: ({ recent, question }) => [
    { role: "user", content: `${recent ? `最近对话：\n${recent}\n\n` : ""}${question}` },
  ],
  options: { timeoutMs: 30_000, maxTokens: 300 },
  // 去掉模型偶尔包上的 markdown 围栏；空回复视为失败，由调用方兜底
  parse: (raw) => {
    const text = raw.content.trim().replace(/^```[\s\S]*?```$/g, "").trim();
    if (!text) throw new Error("模型返回空内容");
    return text;
  },
};

export async function replyChitchat(args: {
  question: string;
  history: TurnMessage[];
  llm: LlmConfig;
  datasourceName: string;
}): Promise<{ text: string; model?: string; tokens: number }> {
  const { question, history, llm } = args;
  // 闲聊只需最近 6 条对话、每条截 200 字 —— 策略在调用方，格式在任务层
  const recent = history
    .slice(-6)
    .map((h) => `${h.role === "user" ? "用户" : "助手"}：${h.content.slice(0, 200)}`)
    .join("\n");
  const r = await runTask(CHITCHAT_TASK, { recent, question }, llm);
  return { text: r.data, model: r.model, tokens: r.usage.total };
}

/* ------------------------------------------------------------------ 平台问题 */

export type PlatformFacts = {
  datasourceName: string;
  visibleTables: number;
  totalTables: number;
  tables: { name: string; displayName: string; certified: boolean }[];
  metrics: { name: string; status: string }[];
  terms: number;
  scopes: string[];
  unrestricted: boolean;
};

/**
 * 平台事实：只取**当前账号有权访问**的元数据。
 * 这里不涉及任何行数据，回答「这里能查什么」时用它，避免模型凭空编表名。
 */
export async function collectPlatformFacts(datasourceId: string, plan: AccessPlan): Promise<PlatformFacts> {
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, datasourceId)).limit(1);
  if (!ds) throw new Error("数据源不存在");

  const allObjects = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, datasourceId), eq(objects.missing, 0)));
  const visible = allObjects.filter((o) => tableAllowed(plan, `${o.schemaName}.${o.name}`, o.name));

  // 与 retrieve.ts 的召回范围一致：只算「纳入问数」且可见的表
  const semTables = await db.select().from(semanticTables).where(eq(semanticTables.datasourceId, datasourceId));
  const recalledObjectIds = new Set(semTables.filter((s) => s.enabled === 1).map((s) => s.objectId));
  const visibleIds = new Set(visible.map((o) => o.id));
  const recallable = semTables.filter((s) => s.enabled === 1 && visibleIds.has(s.objectId));

  const metricRows = await db.select().from(metrics);
  const myMetrics = metricRows.filter((m) => recallable.some((s) => s.id === m.semanticTableId));
  const termRows = await db.select().from(glossary);

  return {
    datasourceName: ds.name,
    visibleTables: visible.length,
    totalTables: allObjects.length,
    tables: visible
      .filter((o) => recalledObjectIds.has(o.id))
      .sort((a, b) => Number(b.certified) - Number(a.certified) || b.popularity - a.popularity)
      .slice(0, 40)
      .map((o) => ({ name: o.name, displayName: o.displayName, certified: o.certified === 1 })),
    metrics: myMetrics
      .filter((m) => m.status !== "deprecated")
      .sort((a, b) => Number(b.status === "certified") - Number(a.status === "certified"))
      .slice(0, 40)
      .map((m) => ({ name: m.name, status: m.status })),
    terms: termRows.filter((g) => g.status !== "deprecated").length,
    scopes: plan.scope.scopes.map((s) => s.name),
    unrestricted: plan.unrestricted,
  };
}

const META_SYSTEM = `你是企业数据治理与智能问数平台 ABI 里的助手。用户问的是平台本身（有什么表、哪些指标、
自己的权限范围、平台怎么用）。请**只依据下面提供的平台事实**如实回答，用简洁自然的中文，不要输出 SQL。

规则：
- 只能提到事实清单里出现的表名、指标名、数据范围名，绝不能编造
- 如果事实清单里没有相关项，就直说「当前数据源里没有配置」或「你的权限范围内没有」
- 不要声称查到了任何数据值，也不要给出数字结论——用户想看数据时，提示他直接提问即可
- 平台能力说明：可以把业务问题转成 SQL 并生成图表；只读、只查你有权限的表；
  会按已认证的指标口径和业务术语理解你的问题；每次问数都会展示生成的 SQL 与权限说明
- 长度控制在 150 字以内，不用 Markdown 标题或列表`;

/** 平台问答任务的输入：已整理好的事实清单文本 + 本轮问题 */
type MetaInput = { factLines: string; question: string };

const META_TASK: TaskSpec<MetaInput, string> = {
  name: "reply-meta",
  system: () => META_SYSTEM,
  messages: ({ factLines, question }) => [
    { role: "user", content: `平台事实：\n${factLines}\n\n用户的问题：${question}` },
  ],
  options: { timeoutMs: 30_000, maxTokens: 500 },
  parse: (raw) => {
    const text = raw.content.trim();
    if (!text) throw new Error("模型返回空内容");
    return text;
  },
};

export async function replyMeta(args: {
  question: string;
  facts: PlatformFacts;
  llm: LlmConfig;
}): Promise<{ text: string; model?: string; tokens: number }> {
  const { question, facts, llm } = args;
  const factLines = [
    `数据源：${facts.datasourceName}`,
    `可见表：${facts.visibleTables} / ${facts.totalTables} 张（已纳入问数召回的表如下）`,
    facts.tables.length
      ? `纳入问数的表：${facts.tables.map((t) => `${t.displayName || t.name}(${t.name})${t.certified ? "·已认证" : ""}`).join("、")}`
      : "纳入问数的表：无",
    facts.metrics.length
      ? `指标：${facts.metrics.map((m) => `${m.name}${m.status === "certified" ? "·已认证" : "·草稿"}`).join("、")}`
      : "指标：无",
    `业务术语：${facts.terms} 条`,
    facts.unrestricted ? "数据范围：不限（管理员）" : `数据范围：${facts.scopes.join("、") || "无"}`,
  ];
  const r = await runTask(META_TASK, { factLines: factLines.join("\n"), question }, llm);
  return { text: r.data, model: r.model, tokens: r.usage.total };
}

/* ------------------------------------------------------------------ 纯代码兜底 */

/** 模型不可用时的平台回答，不依赖 LLM */
export function metaTextFromFacts(facts: PlatformFacts): string {
  const parts: string[] = [];
  parts.push(`当前数据源「${facts.datasourceName}」里，你可见 ${facts.visibleTables} / ${facts.totalTables} 张表。`);
  if (facts.tables.length) {
    parts.push(`其中纳入问数的表：${facts.tables.slice(0, 12).map((t) => t.displayName || t.name).join("、")}。`);
  } else {
    parts.push("目前没有纳入问数召回的表，需要管理员在表详情里打开「纳入问数」。");
  }
  if (facts.metrics.length) {
    parts.push(`可用指标：${facts.metrics.slice(0, 12).map((m) => m.name).join("、")}。`);
  } else {
    parts.push("还没有配置指标口径。");
  }
  parts.push(facts.unrestricted ? "你的数据范围不受限制。" : `你的数据范围：${facts.scopes.join("、") || "无"}。`);
  return parts.join("");
}
