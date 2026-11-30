/**
 * ABI 工具 → Pi SDK 自定义工具 的适配
 *
 * 设计原则：**工具的唯一定义仍在 `server/tools/`**，这里只做三件事：
 *   1. Zod schema → Pi 需要的 TypeBox schema（JSON Schema 的 TypeBox 表述）
 *   2. handler 的入参与返回值包装成 Pi 的 `{ content, details }` 形态
 *   3. 工具级错误（无权限 / 闸门拦截 / 参数错）转成 `isError` 结果，让模型能读到原因并自我修正
 *
 * 这样 MCP 与 Pi SDK 两条链路共享同一套工具实现，不会出现「MCP 能用的工具 Agent 用不了」。
 */
import { Type, type TSchema } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { ALL_TOOLS, runTool, type ToolDef } from "@/server/tools/registry";
import type { ToolContext } from "@/server/tools/context";

/**
 * Zod → TypeBox（JSON Schema）转换。
 *
 * 先转 JSON Schema 再转 TypeBox：Zod 4 的 `toJSONSchema()` 已经处理了嵌套、可选、枚举、
 * 默认值等细节，自己再写一遍映射只会制造两套不一致的规则。
 */
export function zodToTypeBox(schema: z.ZodType<unknown>): TSchema {
  const json = zodToJsonSchemaSafe(schema);
  return jsonSchemaToTypeBox(json) as TSchema;
}

function zodToJsonSchemaSafe(schema: z.ZodType<unknown>): Record<string, unknown> {
  const fn = (schema as unknown as { toJSONSchema?: () => Record<string, unknown> }).toJSONSchema;
  if (typeof fn !== "function") return { type: "object", additionalProperties: true };
  const json = fn.call(schema);
  delete json.$schema;
  return json;
}

/**
 * JSON Schema → TypeBox。
 *
 * 只处理工具入参里会出现的子集（object / string / number / integer / boolean / array / enum / anyOf），
 * 遇到不认识的结构退化成 `Type.Any()`：**宁可放宽 schema，也不能让工具在 Pi 侧直接不可用**。
 * 真正的参数校验仍在 Zod 那一层（runTool 里 parse），所以放宽 schema 不会降低安全性。
 */
export function jsonSchemaToTypeBox(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return Type.Any();
  const s = schema as Record<string, unknown>;

  if (Array.isArray(s.anyOf)) return Type.Union((s.anyOf as unknown[]).map(jsonSchemaToTypeBox) as TSchema[]);
  if (Array.isArray(s.oneOf)) return Type.Union((s.oneOf as unknown[]).map(jsonSchemaToTypeBox) as TSchema[]);

  const description = typeof s.description === "string" ? { description: s.description } : {};

  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return Type.Unsafe<string>({ type: typeof s.enum[0] === "number" ? "number" : "string", enum: s.enum as (string | number)[], ...description });
  }

  switch (s.type) {
    case "object": {
      const props = (s.properties ?? {}) as Record<string, unknown>;
      const required = new Set<string>(Array.isArray(s.required) ? (s.required as string[]) : []);
      const fields: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(props)) {
        const box = jsonSchemaToTypeBox(value);
        fields[key] = required.has(key) ? box : Type.Optional(box as TSchema);
      }
      return Type.Object(fields as Record<string, TSchema>, { ...description });
    }
    case "array":
      return Type.Array(jsonSchemaToTypeBox(s.items) as TSchema, description);
    case "string":
      return Type.String(description);
    case "integer":
      return Type.Integer(description);
    case "number":
      return Type.Number(description);
    case "boolean":
      return Type.Boolean(description);
    case "null":
      return Type.Null();
    default:
      return Type.Any(description);
  }
}

/**
 * 工具返回给模型的文本要不要缩进？**不要。**
 *
 * 此前用 `JSON.stringify(data, null, 2)`，缩进在工具返回这种结构化数据上：
 *   - 一个 6.2KB 的结果被撑到 10.7KB（+72%），这些空白是模型**真实付费**的 token；
 *   - 对结构化 JSON 的理解没有帮助（实测两种格式的模型回答完全一致）。
 *
 * 实测（search_assets 返回 10 张候选表）：
 *   缩进  prompt 3213 tokens，答案正确
 *   紧凑  prompt 2141 tokens（-33%），答案同样正确
 *
 * 注意：这里的紧凑只影响**发给模型的文本**；工具返回值（`details.data`）、
 * 轨迹落库、UI 展示都基于原始对象，不受影响。
 */
function toolResultText(data: unknown): string {
  return JSON.stringify(data);
}

/** 把一条工具结果包装成 Pi 的工具返回 */
function toPiResult(data: unknown) {
  return {
    // 文本给模型读（Pi 会把它放进上下文），details 给宿主程序渲染
    content: [{ type: "text" as const, text: toolResultText(data) }],
    details: { data },
  };
}

function toPiError(message: string, code?: string) {
  return {
    content: [{ type: "text" as const, text: toolResultText({ error: { code: code ?? "internal", message } }) }],
    details: { error: message, code },
    isError: true,
  };
}

/**
 * 把一个 ABI 工具包装成 Pi 的自定义工具描述。
 *
 * 参数形如 `{ toolCallId, params, signal, onUpdate, ctx }`，这里只用到 params。
 */
export function adaptTool(def: ToolDef<unknown, unknown>, ctx: ToolContext) {
  return {
    name: def.name,
    label: def.name,
    description: def.description,
    parameters: zodToTypeBox(def.input),
    execute: async (toolCallId: string, params: unknown) => {
      void toolCallId;
      const { result } = await runTool(def, params, ctx);
      if (!result.ok) {
        return toPiError(
          `${result.error.message}${result.error.suggestions?.length ? `\n建议：${result.error.suggestions.join("；")}` : ""}`,
          result.error.code,
        );
      }
      return toPiResult(result.data);
    },
  };
}

/**
 * 生成一个 Pi 扩展工厂：把全部 ABI 工具注册进去。
 *
 * 用法：
 *   extensionFactories: [abiToolsExtension(toolCtx)]
 */
export function abiToolsExtension(ctx: ToolContext) {
  return (pi: ExtensionAPI) => {
    for (const def of ALL_TOOLS) {
      // Pi 的 ToolDefinition 类型比我们构造的对象宽（含渲染器等可选字段），这里断言成它接受的形状
      pi.registerTool(adaptTool(def, ctx) as never);
    }
  };
}
