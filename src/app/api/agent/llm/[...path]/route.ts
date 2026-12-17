/**
 * 内部 LLM 代理（OpenAI Chat Completions 兼容）
 *
 * 沙箱里的 Pi worker 不能拿平台的模型 API Key；它把 ABI 配置的模型端点当作
 * 自己的 provider，请求经这里转发。入口只用会话级 agent token 鉴权，并要求
 * 当前会话有进行中的轮次。
 */
import { NextRequest } from "next/server";
import { authenticateAgent } from "@/server/mcp/agent-auth";
import { normalizeBaseUrl, resolveLlm } from "@/server/llm/client";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

function fail(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const auth = await authenticateAgent(req);
  if (!auth.ok) return fail(auth.status, auth.message);

  const { path } = await ctx.params;
  // Pi 的 OpenAI-completions provider 只会请求 /chat/completions；其它路径不开放
  if (path.slice(-2).join("/") !== "chat/completions") {
    return fail(404, "内部 LLM 代理只支持 /chat/completions");
  }

  const llm = await resolveLlm();
  if (!llm) return fail(503, "平台尚未配置模型");

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return fail(400, "请求体不是合法 JSON");
  }

  // 模型由平台配置决定，沙箱里的 Pi provider 不能自行切换模型。
  const forwarded = { ...body, model: llm.model };

  let upstream: Response;
  try {
    upstream = await fetch(`${normalizeBaseUrl(llm.baseUrl)}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${llm.apiKey}`,
        ...(req.headers.get("accept") ? { Accept: req.headers.get("accept") as string } : {}),
      },
      body: JSON.stringify(forwarded),
      signal: req.signal,
    });
  } catch (e) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    console.error("[agent/llm] upstream failed", (e as Error).message);
    return fail(502, `模型接口调用失败：${(e as Error).message}`);
  }

  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    "Content-Type": upstream.headers.get("content-type") ?? "application/json",
  };
  return new Response(upstream.body, { status: upstream.status, headers });
}
