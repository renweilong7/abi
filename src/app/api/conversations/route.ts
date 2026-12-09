/**
 * 会话接口（不分项目，会话是最外层）
 *
 *   GET    /api/conversations              会话列表（带轮次数与最近摘要）
 *   POST   /api/conversations              新建会话
 *   PATCH  /api/conversations?id=…         重命名
 *   DELETE /api/conversations?id=…         删除会话及其轮次
 *   GET    /api/conversations?id=…         单个会话的完整轮次（回放）
 */
import { NextRequest } from "next/server";
import { requirePermission, HttpError } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { z } from "zod";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  listTurns,
  renameConversation,
} from "@/server/agent/turns";

export const dynamic = "force-dynamic";

const createInput = z.object({
  title: z.string().max(120).optional(),
  /** 可选范围：省略 = 全部可问范围（与提问接口同口径） */
  scope: z
    .object({ datasourceId: z.string().trim().optional(), domain: z.string().trim().optional() })
    .nullish(),
});

export async function GET(req: NextRequest) {
  const user = await requirePermission("ask:use");
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return Response.json(await listConversations(user.id));
    const conv = await getConversation(id, user.id);
    if (!conv) return fail(404, "会话不存在");
    const items = await listTurns(id, user.id);
    return Response.json({
      id: conv.id,
      title: conv.title,
      scope: conv.scope,
      turns: items,
    });
  });
}

export async function POST(req: NextRequest) {
  const user = await requirePermission("ask:use");
  return handle(async () => {
    const parsed = createInput.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      throw new HttpError(400, parsed.error.issues[0]?.message ?? "参数不合法");
    }
    const conv = await createConversation({
      userId: user.id,
      title: parsed.data.title?.trim() || "新的会话",
      scope: { datasourceId: parsed.data.scope?.datasourceId, domain: parsed.data.scope?.domain },
    });
    return Response.json(conv, { status: 201 });
  });
}

export async function PATCH(req: NextRequest) {
  const user = await requirePermission("ask:use");
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    const body = (await req.json().catch(() => ({}))) as { title?: string };
    if (!body.title?.trim()) return fail(400, "标题不能为空");
    await renameConversation(id, user.id, body.title.trim());
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  const user = await requirePermission("ask:use");
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    await deleteConversation(id, user.id);
    return Response.json({ ok: true });
  });
}
