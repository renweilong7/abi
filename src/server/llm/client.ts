import { db } from "@/server/db";
import { modelConfigs } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { decrypt } from "@/server/crypto";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type LlmConfig = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  /**
   * 输出 token 上限。
   *
   * `null` = 不发送 max_tokens，由服务端决定上限（推荐）。
   * 注意：推理型模型会先消耗 token 做内部推理，再输出正文；设得太小会让预算
   * 在推理阶段就耗尽，返回 finish_reason=length 且 content 为空串。
   */
  maxTokens: number | null;
};

export type ChatResult = { content: string; usage: { prompt: number; completion: number; total: number }; model: string };

/** 环境变量兜底：未在平台里配置模型时，可用 ABI_LLM_* 直接启用 */
function envConfig(): LlmConfig | null {
  const baseUrl = process.env.ABI_LLM_BASE_URL || process.env.OPENAI_BASE_URL;
  const apiKey = process.env.ABI_LLM_API_KEY || process.env.OPENAI_API_KEY;
  const model = process.env.ABI_LLM_MODEL || process.env.OPENAI_MODEL;
  if (!baseUrl || !apiKey || !model) return null;
  return {
    id: "env",
    name: "环境变量模型",
    baseUrl,
    model,
    apiKey,
    temperature: 0,
    maxTokens: process.env.ABI_LLM_MAX_TOKENS ? Number(process.env.ABI_LLM_MAX_TOKENS) : null,
  };
}

function hydrate(row: typeof modelConfigs.$inferSelect): LlmConfig {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.baseUrl,
    model: row.model,
    apiKey: decrypt(row.apiKey),
    temperature: row.temperature,
    // 库里存 0 表示「不限制」；历史默认值 2048 保留为显式上限
    maxTokens: row.maxTokens > 0 ? row.maxTokens : null,
  };
}

const isReady = (c: LlmConfig) => Boolean(c.baseUrl && c.model && c.apiKey);

/**
 * 解析当前可用的模型：默认模型优先，其次任意可用模型，最后环境变量。
 * 注意 baseUrl 必须写在表达式最前面——Next 构建期会把 process.env.XXX 字面量替换为
 * 构建时的值（此时数据库不可用），若放在后面会吞掉真实配置。
 */
export async function resolveLlm(): Promise<LlmConfig | null> {
  const env = envConfig();
  let rows: (typeof modelConfigs.$inferSelect)[] = [];
  try {
    rows = await db.select().from(modelConfigs);
  } catch {
    rows = [];
  }
  const usable = rows.filter(isReady).sort((a, b) => b.isDefault - a.isDefault);
  return usable.length > 0 ? hydrate(usable[0]) : env;
}

/** 读取全部模型（含不可用的），供管理页使用 */
export async function listModels() {
  return db.select().from(modelConfigs);
}

export async function getModel(id: string): Promise<LlmConfig | null> {
  const [row] = await db.select().from(modelConfigs).where(eq(modelConfigs.id, id)).limit(1);
  return row ? hydrate(row) : null;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const url = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(url)) return url.slice(0, -"/chat/completions".length);
  return url;
}

export async function chat(
  cfg: Pick<LlmConfig, "baseUrl" | "model" | "apiKey" | "temperature" | "maxTokens">,
  messages: ChatMessage[],
  opts: { json?: boolean; timeoutMs?: number; maxTokens?: number } = {},
): Promise<ChatResult> {
  const url = `${normalizeBaseUrl(cfg.baseUrl)}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 90_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature: cfg.temperature,
        // 上限为空时**不带这个字段**，把输出长度交给服务端默认值决定。
        // 传一个小值会截断推理型模型的推理过程，导致 content 为空。
        ...(opts.maxTokens ?? cfg.maxTokens ? { max_tokens: opts.maxTokens ?? cfg.maxTokens } : {}),
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`模型接口返回 ${res.status}：${text.slice(0, 400)}`);
    }
    const data = JSON.parse(text) as {
      model?: string;
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      error?: { message?: string };
    };
    if (data.error) throw new Error(data.error.message ?? "模型接口返回错误");
    const content = data.choices?.[0]?.message?.content ?? "";
    /**
     * finish_reason=length 且正文为空：模型把预算全花在内部推理上，没输出任何内容。
     *
     * 不在这里报「模型未返回 JSON」——那个错误会把人引向解析器的方向，
     * 而真因是输出预算（或服务端生成被截断）。给出可操作的提示。
     */
    const finish = data.choices?.[0]?.finish_reason;
    if (!content.trim() && finish === "length") {
      throw new Error("模型输出被截断（推理过程耗尽了输出预算），请重试或调大模型的最大输出 token");
    }
    return {
      content,
      model: data.model ?? cfg.model,
      usage: {
        prompt: data.usage?.prompt_tokens ?? 0,
        completion: data.usage?.completion_tokens ?? 0,
        total: data.usage?.total_tokens ?? 0,
      },
    };
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error("模型响应超时，请稍后重试或调大超时时间");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function testLlm(cfg: LlmConfig): Promise<{ ok: boolean; message: string; latencyMs: number; model?: string }> {
  const start = Date.now();
  try {
    const r = await chat(cfg, [{ role: "user", content: "只回复 OK 两个字母。" }], { timeoutMs: 30_000, maxTokens: 16 });
    return {
      ok: true,
      message: `连接成功，回复：${r.content.trim().slice(0, 20) || "(空)"}`,
      latencyMs: Date.now() - start,
      model: r.model,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message, latencyMs: Date.now() - start };
  }
}

/** 从模型输出中提取 JSON（兼容 ```json 代码块、前后夹杂说明文字） */
export function extractJson<T>(raw: string): T {
  const text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1] : text;
  const start = candidate.search(/[[{]/);
  if (start < 0) throw new Error("模型未返回 JSON");
  for (let end = candidate.length; end > start; end--) {
    const slice = candidate.slice(start, end);
    try {
      return JSON.parse(slice) as T;
    } catch {
      /* 继续尝试 */
    }
  }
  throw new Error("模型返回的 JSON 无法解析");
}
