import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { modelConfigs } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { requirePermission, requireUser, can } from "@/server/auth";
import { handle, json, fail } from "@/server/http";
import { modelInput } from "@/server/validation";
import { encrypt, decrypt, maskSecret } from "@/server/crypto";
import { testLlm, resolveLlm } from "@/server/llm/client";
import { newId, nowSeconds } from "@/lib/utils";
import { logAudit } from "@/server/audit";

export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!can(user, "model:write") && !can(user, "ask:use")) return fail(403, "没有权限");
    const rows = await db.select().from(modelConfigs);
    const env = await resolveLlm();
    return Response.json({
      items: rows.map((m) => ({
        id: m.id,
        name: m.name,
        baseUrl: m.baseUrl,
        model: m.model,
        apiKeyMasked: maskSecret(decrypt(m.apiKey)),
        temperature: m.temperature,
        maxTokens: m.maxTokens,
        isDefault: m.isDefault === 1,
        status: m.status,
        statusMessage: m.statusMessage,
        lastTestedAt: m.lastTestedAt,
      })),
      envFallback: env && env.id === "env" ? { name: env.name, model: env.model, baseUrl: env.baseUrl } : null,
      activeModel: env ? { name: env.name, model: env.model } : null,
      canWrite: can(user, "model:write"),
    });
  });
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("model:write");
    const body = await json<{ action?: string; id?: string } & Record<string, unknown>>(req);

    if (body.action === "test") {
      if (!body.id) return fail(400, "缺少 id");
      const [m] = await db.select().from(modelConfigs).where(eq(modelConfigs.id, body.id as string)).limit(1);
      if (!m) return fail(404, "模型不存在");
      const r = await testLlm({
        id: m.id,
        name: m.name,
        baseUrl: m.baseUrl,
        model: m.model,
        apiKey: decrypt(m.apiKey),
        temperature: m.temperature,
        maxTokens: m.maxTokens,
      });
      await db
        .update(modelConfigs)
        .set({ status: r.ok ? "ok" : "error", statusMessage: r.message, lastTestedAt: nowSeconds() })
        .where(eq(modelConfigs.id, m.id));
      return Response.json(r);
    }

    if (body.action === "default") {
      if (!body.id) return fail(400, "缺少 id");
      await db.update(modelConfigs).set({ isDefault: 0 });
      await db.update(modelConfigs).set({ isDefault: 1 }).where(eq(modelConfigs.id, body.id as string));
      return Response.json({ ok: true });
    }

    const input = modelInput.parse(body);
    const id = newId("model");
    if (input.isDefault) await db.update(modelConfigs).set({ isDefault: 0 });
    await db.insert(modelConfigs).values({
      id,
      name: input.name,
      baseUrl: input.baseUrl,
      model: input.model,
      apiKey: encrypt(input.apiKey),
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      isDefault: input.isDefault ? 1 : 0,
      createdAt: nowSeconds(),
    });
    await logAudit({ userId: user.id, actorName: user.name, action: "model.create", targetType: "model", targetId: id, detail: input.name });
    return Response.json({ id }, { status: 201 });
  });
}

export async function PATCH(req: NextRequest) {
  return handle(async () => {
    await requirePermission("model:write");
    const body = await json<{ id: string } & Record<string, unknown>>(req);
    if (!body.id) return fail(400, "缺少 id");
    const input = modelInput.partial().parse(body);
    if (input.isDefault) await db.update(modelConfigs).set({ isDefault: 0 });
    await db
      .update(modelConfigs)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.apiKey ? { apiKey: encrypt(input.apiKey) } : {}),
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault ? 1 : 0 } : {}),
        status: "unknown",
        statusMessage: "",
      })
      .where(eq(modelConfigs.id, body.id));
    return Response.json({ ok: true });
  });
}

export async function DELETE(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("model:write");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return fail(400, "缺少 id");
    await db.delete(modelConfigs).where(eq(modelConfigs.id, id));
    await logAudit({ userId: user.id, actorName: user.name, action: "model.delete", targetType: "model", targetId: id });
    return Response.json({ ok: true });
  });
}
