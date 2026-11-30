/**
 * 个人访问令牌管理
 *
 *   GET    /api/tokens              列出我的令牌（不含明文与哈希）
 *   POST   /api/tokens              生成令牌（**响应里只有这一次能看到明文**）
 *   DELETE /api/tokens?id=…         吊销
 *
 * 设计：用户自助管理自己的令牌，管理员不代发。
 * 这样「谁生成、谁负责」，审计里能追到人；也不会出现「管理员持有他人令牌」的越权面。
 */
import { NextRequest } from "next/server";
import { requirePermission, HttpError } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { z } from "zod";
import {
  DEFAULT_TTL_DAYS,
  MAX_TTL_DAYS,
  createPersonalToken,
  listPersonalTokens,
  revokePersonalToken,
} from "@/server/personal-tokens";
import { logAudit } from "@/server/audit";

export const dynamic = "force-dynamic";

const createInput = z.object({
  name: z.string().min(1, "请给令牌起个名字").max(60),
  note: z.string().max(200).optional(),
  /** 有效天数；0 表示永久 */
  ttlDays: z.number().int().min(0).max(MAX_TTL_DAYS).optional(),
});

export async function GET() {
  const user = await requirePermission("ask:use");
  return handle(async () => {
    const tokens = await listPersonalTokens(user.id);
    return Response.json({ tokens, defaultTtlDays: DEFAULT_TTL_DAYS });
  });
}

export async function POST(req: NextRequest) {
  const user = await requirePermission("ask:use");
  return handle(async () => {
    const parsed = createInput.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "参数不合法");

    const { plain, token } = await createPersonalToken({
      userId: user.id,
      name: parsed.data.name,
      note: parsed.data.note,
      ttlDays: parsed.data.ttlDays,
    });

    // 审计只记名称与末 4 位，绝不记明文
    await logAudit({
      userId: user.id,
      actorName: user.name,
      action: "token.create",
      targetType: "personal_token",
      targetId: token.id,
      detail: `${token.name} (…${token.last4})`,
    });

    return Response.json({ token, plain }, { status: 201 });
  });
}

export async function DELETE(req: NextRequest) {
  const user = await requirePermission("ask:use");
  return handle(async () => {
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    const ok = await revokePersonalToken(id, user.id);
    if (!ok) return fail(404, "令牌不存在或已吊销");
    await logAudit({
      userId: user.id,
      actorName: user.name,
      action: "token.revoke",
      targetType: "personal_token",
      targetId: id,
      detail: "",
    });
    return Response.json({ ok: true });
  });
}
