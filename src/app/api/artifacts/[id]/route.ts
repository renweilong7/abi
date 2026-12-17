/**
 * Agent 产物下载 / 预览
 *
 *   GET /api/artifacts/<id>              → 附件下载
 *   GET /api/artifacts/<id>?inline=1     → 浏览器内联预览（仅图片 / PDF / HTML / 文本）
 *
 * 鉴权与查询结果一致：必须登录、有 ask:use，且产物属于当前用户。
 * 产物没有「过期时间」：它属于会话历史的一部分，随会话删除一起删除。
 */
import { NextRequest } from "next/server";
import { HttpError, can, requireUser } from "@/server/auth";
import { fail, handle } from "@/server/http";
import { getArtifact } from "@/server/artifacts/store";
import { isHtmlMime, isPreviewableMime } from "@/server/artifacts/mime";
import { logAudit } from "@/server/audit";

export const dynamic = "force-dynamic";

function contentType(mime: string): string {
  if (mime.startsWith("text/") || mime === "application/json") return `${mime}; charset=utf-8`;
  return mime;
}

function disposition(filename: string, inline: boolean): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    let user;
    try {
      user = await requireUser();
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      throw e;
    }
    if (!can(user, "ask:use")) return fail(403, "没有使用智能问数的权限");

    const { id } = await ctx.params;
    const artifact = await getArtifact(id, user.id);
    if (!artifact) return fail(404, "找不到对应的产物（可能不存在或不属于当前用户）");

    const wantsInline = new URL(req.url).searchParams.get("inline") === "1";
    const inline = wantsInline && isPreviewableMime(artifact.mime);

    const headers: Record<string, string> = {
      "Content-Type": contentType(artifact.mime),
      "Content-Disposition": disposition(artifact.filename, inline),
      "Content-Length": String(artifact.content.byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };

    /**
     * 内联打开 HTML / SVG 时一定要带 CSP sandbox：
     *   - 不授予 same-origin，页面拿不到平台 Cookie / DOM；
     *   - 默认禁止一切外部资源（图片只允许 data URI），避免报表把数据带到外部；
     *   - 仍允许内联 stylesheet / script（很多图表/报表库会内联 JS），但不允许联网。
     */
    if (inline) {
      if (isHtmlMime(artifact.mime) || artifact.mime === "image/svg+xml") {
        headers["Content-Security-Policy"] =
          "sandbox allow-scripts; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; script-src 'unsafe-inline'";
      }
    }

    void logAudit({
      userId: user.id,
      actorName: user.name,
      action: "artifact_download",
      targetType: "artifact",
      targetId: artifact.id,
      detail: JSON.stringify({
        filename: artifact.filename,
        mime: artifact.mime,
        size: artifact.size,
        inline,
        conversationId: artifact.conversationId,
        turnId: artifact.turnId,
      }),
    }).catch(() => undefined);

    return new Response(new Uint8Array(artifact.content), { status: 200, headers });
  });
}
