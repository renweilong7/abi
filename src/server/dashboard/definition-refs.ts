/**
 * 业务口径引用：建图时按当时内容做快照与语义指纹；加载时比对出 stale。
 *
 * 语义指纹只看会影响口径含义的字段：定义文本、规则版本、生效时间、输入绑定。
 * 名称/别名/标签/owner 等展示或召回字段变化不算口径变更。
 */
import { createHash } from "node:crypto";
import { db } from "@/server/db";
import { businessDefinitionInputs, businessDefinitions } from "@/server/db/schema";
import { inArray } from "drizzle-orm";
import type { DefinitionChange, DefinitionRef } from "@/types/dashboard";
import { ChartError } from "./errors";

type DefinitionRow = typeof businessDefinitions.$inferSelect;
type InputRow = typeof businessDefinitionInputs.$inferSelect;

function semanticHash(def: DefinitionRow, inputs: InputRow[]): string {
  const canonical = {
    definition: def.definition,
    version: def.version,
    effectiveFrom: def.effectiveFrom,
    inputs: [...inputs]
      .map((i) => ({ alias: i.alias, fieldId: i.fieldId }))
      .sort((a, b) => a.alias.localeCompare(b.alias) || a.fieldId.localeCompare(b.fieldId)),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function toRef(def: DefinitionRow, inputs: InputRow[]): DefinitionRef {
  return {
    definitionId: def.id,
    key: def.key,
    name: def.name,
    version: def.version,
    semanticHash: semanticHash(def, inputs),
    statusAtBuild: def.status,
    enabledAtBuild: def.enabled === 1,
    snapshot: {
      definition: def.definition,
      effectiveFrom: def.effectiveFrom,
      inputs: [...inputs]
        .sort((a, b) => a.position - b.position || a.alias.localeCompare(b.alias))
        .map((i) => ({ alias: i.alias, fieldId: i.fieldId })),
    },
  };
}

async function loadInputs(ids: string[]): Promise<Map<string, InputRow[]>> {
  const map = new Map<string, InputRow[]>();
  if (ids.length === 0) return map;
  const rows = await db.select().from(businessDefinitionInputs).where(inArray(businessDefinitionInputs.definitionId, ids));
  for (const row of rows) {
    const arr = map.get(row.definitionId) ?? [];
    arr.push(row);
    map.set(row.definitionId, arr);
  }
  return map;
}

/** 创建/更新图表时把 Agent 声明的口径 id 变成快照；不存在的 id 直接拒绝 */
export async function buildDefinitionRefs(ids: string[] | undefined): Promise<DefinitionRef[]> {
  const unique = [...new Set(ids ?? [])].filter(Boolean);
  if (unique.length === 0) return [];
  const defs = await db.select().from(businessDefinitions).where(inArray(businessDefinitions.id, unique));
  if (defs.length !== unique.length) {
    const got = new Set(defs.map((d) => d.id));
    const missing = unique.filter((id) => !got.has(id));
    throw new ChartError(`引用了不存在的业务口径：${missing.join("、")}`, "invalid_definition", [
      "definitionRefs 必须使用 search_assets / get_table_detail 返回的业务口径 id",
    ]);
  }
  const inputs = await loadInputs(unique);
  const byId = new Map(defs.map((d) => [d.id, d]));
  // 保持 Agent 传入的顺序
  return unique.map((id) => toRef(byId.get(id)!, inputs.get(id) ?? []));
}

/**
 * 与当前口径比较：返回每条的 ok/changed/disabled/deprecated/deleted。
 * 调用方决定如何使用（数据接口会在 meta.definitionChecks 里返回）。
 */
export async function checkDefinitionRefs(refs: DefinitionRef[]): Promise<DefinitionChange[]> {
  if (refs.length === 0) return [];
  const ids = [...new Set(refs.map((r) => r.definitionId))];
  const defs = await db.select().from(businessDefinitions).where(inArray(businessDefinitions.id, ids));
  const inputs = await loadInputs(ids);
  const byId = new Map(defs.map((d) => [d.id, d]));

  return refs.map((ref): DefinitionChange => {
    const def = byId.get(ref.definitionId);
    if (!def) {
      return {
        definitionId: ref.definitionId,
        key: ref.key,
        name: ref.name,
        version: ref.version,
        status: "deleted",
        message: "所依据的业务口径已不存在",
      };
    }
    const current = {
      currentDefinition: def.definition,
      currentVersion: def.version,
      currentEffectiveFrom: def.effectiveFrom,
      currentInputs: [...(inputs.get(def.id) ?? [])]
        .sort((a, b) => a.position - b.position || a.alias.localeCompare(b.alias))
        .map((i) => ({ alias: i.alias, fieldId: i.fieldId })),
    };
    if (def.enabled === 0) {
      return {
        definitionId: ref.definitionId,
        key: def.key,
        name: def.name,
        version: def.version,
        status: "disabled",
        message: "所依据的业务口径已停用",
        ...current,
      };
    }
    if (def.status === "deprecated") {
      return {
        definitionId: ref.definitionId,
        key: def.key,
        name: def.name,
        version: def.version,
        status: "deprecated",
        message: "所依据的业务口径已废弃",
        ...current,
      };
    }
    const now = semanticHash(def, inputs.get(def.id) ?? []);
    if (now !== ref.semanticHash) {
      return {
        definitionId: ref.definitionId,
        key: def.key,
        name: def.name,
        version: def.version,
        status: "changed",
        message: `建图时口径版本为 ${ref.version || "未标注"}，当前为 ${def.version || "未标注"}`,
        ...current,
      };
    }
    return {
      definitionId: ref.definitionId,
      key: def.key,
      name: def.name,
      version: ref.version,
      status: "ok",
    };
  });
}
