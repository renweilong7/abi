/**
 * ABI 内置 Agent 端点
 *
 *   POST /api/agent
 *   { message, datasourceId?, conversationId?, structuredOutput? }
 *
 * 与旧的 `/api/ask` 的区别（设计文档 §5.3）：
 *   - 不再走固定的 intent → recall → plan → guard 管线
 *   - 由 Agent（Pi SDK）自主决定调哪些工具、调几次
 *   - 工具与 MCP 完全同一套实现
 *
 * 返回分两类：
 *   - 非流式（默认）：一次性返回最终回答 + 工具轨迹
 *   - 流式（`Accept: text/event-stream`）：SSE，实时推送 text_delta / tool_start / tool_end
 */
import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { handle } from "@/server/http";
import { db } from "@/server/db";
import { datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { AgentUnavailableError, runAgent, type AgentEvent, type AgentToolTrace } from "@/server/agent/sdk";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

type AgentInput = {
  message?: string;
  datasourceId?: string | null;
  conversationId?: string | null;
  structuredOutput?: boolean;
};

export async function POST(req: NextRequest) {
  const user = await requirePermission("ask:use");
  const body = (await req.json().catch(() => ({}))) as AgentInput;
  const message = (body.message ?? "").trim();
  if (!message) {
    return Response.json({ error: "message 不能为空" }, { status: 400 });
  }

  const dsName = await datasourceName(body.datasourceId ?? null);
  const wantStream = (req.headers.get("accept") ?? "").includes("text/event-stream");

  if (!wantStream) {
    return handle(async () => {
      try {
        const result = await runAgent({
          user,
          message,
          datasourceId: body.datasourceId ?? null,
          datasourceName: dsName,
          conversationId: body.conversationId ?? null,
          structuredOutput: body.structuredOutput,
        });
        return Response.json({
          text: result.text,
          model: result.model,
          toolTrace: result.toolTrace,
          aborted: result.aborted,
        });
      } catch (e) {
        // 模型未配置是「可预期」的运维状态，给出可操作的提示而不是 500
        if (e instanceof AgentUnavailableError) return Response.json({ error: e.message }, { status: 503 });
        throw e;
      }
    });
  }

  // ---- 流式：SSE
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      try {
        const result = await runAgent({
          user,
          message,
          datasourceId: body.datasourceId ?? null,
          datasourceName: dsName,
          conversationId: body.conversationId ?? null,
          structuredOutput: body.structuredOutput,
          onEvent: (e: AgentEvent) => send(e.type, e),
          signal: req.signal,
        });
        send("done", {
          text: result.text,
          model: result.model,
          aborted: result.aborted,
          toolTrace: result.toolTrace satisfies AgentToolTrace[],
        });
      } catch (e) {
        const msg = e instanceof AgentUnavailableError ? e.message : ((e as Error).message ?? "Agent 运行失败");
        send("error", { message: msg });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

async function datasourceName(id: string | null): Promise<string | null> {
  if (!id) return null;
  const [row] = await db.select({ name: datasources.name }).from(datasources).where(eq(datasources.id, id)).limit(1);
  return row?.name ?? null;
}
