import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { glossary } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { requirePermission, can, requireUser } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { glossaryInput } from "@/server/validation";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import { logAudit } from "@/server/audit";

export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "glossary:read") && !can(user, "ask:use")) return fail(403, "没有权限");
    const rows = await db.select().from(glossary);
    return Response.json(
      rows
        .map((g) => ({
          id: g.id,
          term: g.term,
          synonyms: parseJson<string[]>(g.synonyms, []),
          definition: g.definition,
          domain: g.domain,
          owner: g.owner,
          status: g.status,
          bindings: parseJson<unknown[]>(g.bindings, []),
          createdAt: g.createdAt,
        }))
        .sort((a, b) => a.term.localeCompare(b.term, "zh")),
    );
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("glossary:write");
    const input = glossaryInput.parse(await json(req));
    const id = newId("glo");
    try {
      await db.insert(glossary).values({
        id,
        term: input.term,
        synonyms: toJson(input.synonyms),
        definition: input.definition,
        domain: input.domain,
        owner: input.owner || user.name,
        status: input.status,
        bindings: toJson(input.bindings),
        createdAt: nowSeconds(),
      });
    } catch {
      return fail(409, `术语「${input.term}」已存在`);
    }
    await logAudit({ userId: user.id, actorName: user.name, action: "glossary.create", targetType: "glossary", targetId: id, detail: input.term });
    return Response.json({ id }, { status: 201 });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("glossary:write");
    const body = await json<{ id: string } & Record<string, unknown>>(req);
    if (!body.id) return fail(400, "缺少 id");
    const input = glossaryInput.partial().parse(body);
    await db
      .update(glossary)
      .set({
        ...(input.term !== undefined ? { term: input.term } : {}),
        ...(input.synonyms !== undefined ? { synonyms: toJson(input.synonyms) } : {}),
        ...(input.definition !== undefined ? { definition: input.definition } : {}),
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        ...(input.owner !== undefined ? { owner: input.owner } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.bindings !== undefined ? { bindings: toJson(input.bindings) } : {}),
      })
      .where(eq(glossary.id, body.id));
    await logAudit({ userId: user.id, actorName: user.name, action: "glossary.update", targetType: "glossary", targetId: body.id });
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("glossary:write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    await db.delete(glossary).where(eq(glossary.id, id));
    await logAudit({ userId: user.id, actorName: user.name, action: "glossary.delete", targetType: "glossary", targetId: id });
    return Response.json({ ok: true });
  });
}
