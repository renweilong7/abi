import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { modelConfigs } from "@/server/db/schema";
import { can, getSessionUser } from "@/server/auth";
import { decrypt, maskSecret } from "@/server/crypto";
import { ModelsPage } from "./models-client";

export const dynamic = "force-dynamic";

export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "model:write")) redirect("/");

  const rows = await db.select().from(modelConfigs);
  const envBase = process.env.ABI_LLM_BASE_URL || process.env.OPENAI_BASE_URL;
  const envKey = process.env.ABI_LLM_API_KEY || process.env.OPENAI_API_KEY;
  const envModel = process.env.ABI_LLM_MODEL || process.env.OPENAI_MODEL;

  return (
    <ModelsPage
      items={rows.map((m) => ({
        id: m.id,
        name: m.name,
        baseUrl: m.baseUrl,
        model: m.model,
        apiKeyMasked: maskSecret(decrypt(m.apiKey)),
        hasKey: Boolean(m.apiKey),
        temperature: m.temperature,
        maxTokens: m.maxTokens,
        isDefault: m.isDefault === 1,
        status: m.status,
        statusMessage: m.statusMessage,
        lastTestedAt: m.lastTestedAt,
      }))}
      env={envBase && envKey && envModel ? { baseUrl: envBase, model: envModel } : null}
    />
  );
}
