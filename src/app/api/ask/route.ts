import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { askInput } from "@/server/validation";
import { ask, explainPolicy, persistUserMessage } from "@/server/semantic/ask";
import { db } from "@/server/db";
import { conversations, messages } from "@/server/db/schema";
import { and, asc, desc, eq } from "drizzle-orm";
import { nowSeconds, parseJson } from "@/lib/utils";
import { resolveLlm } from "@/server/llm/client";

export const maxDuration = 300;

/** 问数：一次性返回完整结果（含上下文、SQL、数据、权限说明） */
export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("ask:use");
    const input = askInput.parse(await json(req));
    // 把用户消息先落库，保证会话时间线完整
    if (input.conversationId) {
      const [conv] = await db.select().from(conversations).where(eq(conversations.id, input.conversationId)).limit(1);
      if (conv && conv.userId === user.id) await persistUserMessage(input.conversationId, input.question);
    }
    const result = await ask({
      user,
      question: input.question,
      conversationId: input.conversationId,
      datasourceId: input.datasourceId,
    });
    if (!input.conversationId && result.conversationId) {
      await persistUserMessage(result.conversationId, input.question);
    }
    return Response.json(result);
  });
}

/** 问数相关查询：权限面板 / 历史会话 / 会话消息 / 健康检查 */
export async function GET(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("ask:use");
    const sp = new URL(req.url).searchParams;
    const what = sp.get("what");

    if (what === "health") {
      // 用于排查：模型、数据库是否可用
      const llm = await resolveLlm();
      let usersCount = -1;
      let dbError = "";
      try {
        usersCount = (await db.select().from(conversations).limit(1)).length;
      } catch (e) {
        dbError = (e as Error).message;
      }
      return Response.json({
        model: llm ? { id: llm.id, name: llm.name, model: llm.model } : null,
        db: dbError || "ok",
        conversationsReadable: usersCount >= 0,
      });
    }

    if (what === "policy") {
      const dsId = sp.get("datasourceId");
      if (!dsId) return fail(400, "缺少 datasourceId");
      return Response.json(await explainPolicy(user, dsId));
    }

    if (what === "conversations") {
      const rows = await db
        .select()
        .from(conversations)
        .where(eq(conversations.userId, user.id))
        .orderBy(desc(conversations.pinned), desc(conversations.updatedAt))
        .limit(50);
      return Response.json(rows.map((c) => ({ id: c.id, title: c.title, datasourceId: c.datasourceId, updatedAt: c.updatedAt, pinned: c.pinned === 1 })));
    }

    if (what === "messages") {
      const id = sp.get("conversationId");
      if (!id) return fail(400, "缺少 conversationId");
      const [conv] = await db
        .select()
        .from(conversations)
        .where(and(eq(conversations.id, id), eq(conversations.userId, user.id)))
        .limit(1);
      if (!conv) return fail(404, "会话不存在");
      const ms = await db.select().from(messages).where(eq(messages.conversationId, id)).orderBy(asc(messages.createdAt));
      return Response.json(
        ms.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          payload: parseJson<Record<string, unknown>>(m.payload, {}),
          createdAt: m.createdAt,
        })),
      );
    }

    return fail(400, "未知请求");
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("ask:use");
    const body = await json<{ id: string; title?: string; pinned?: boolean }>(req);
    if (!body.id) return fail(400, "缺少 id");
    await db
      .update(conversations)
      .set({
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.pinned !== undefined ? { pinned: body.pinned ? 1 : 0 } : {}),
        updatedAt: nowSeconds(),
      })
      .where(and(eq(conversations.id, body.id), eq(conversations.userId, user.id)));
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("ask:use");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    await db.delete(messages).where(eq(messages.conversationId, id));
    await db.delete(conversations).where(and(eq(conversations.id, id), eq(conversations.userId, user.id)));
    return Response.json({ ok: true });
  });
}
