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
import { CHART_TOOLS } from "./chart-tools";
import { ToolError, type ToolContext } from "@/server/tools/context";
import { askUserTool } from "./ask-user";
import { governInspectTool } from "@/server/tools/govern-inspect";
import type { ProposalToolApi } from "./propose-governance";
import { availableGovernTools, type GovernTool } from "./govern-tools";
import type { ConversationMode } from "./turns";
import { sandboxLoadDataTool, sandboxPublishArtifactTool, sandboxRunPythonTool } from "./sandbox-tools";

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

  // Zod 的 z.literal() 会生成 { const: "..." }；不处理它，模型看到的分支就只剩一个没有取值的字符串
  if (typeof s.const === "string" || typeof s.const === "number" || typeof s.const === "boolean") {
    return Type.Literal(s.const as string | number | boolean, description);
  }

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

/**
 * Pi 内置的编码工具（文件 + shell）。
 *
 * `createAgentSession` 的 `excludeTools` 必须逐个点名排除它们：ABI 只用自己注册的数据治理工具，
 * 文件系统与任意命令执行都不该出现在问数 Agent 手里。
 */
export const PI_EXCLUDED_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"];

function toPiError(message: string, code?: string, suggestions?: string[]) {
  const text = suggestions?.length ? `${message}\n建议：${suggestions.join("；")}` : message;
  return {
    content: [{ type: "text" as const, text: toolResultText({ error: { code: code ?? "internal", message: text } }) }],
    details: { error: text, code },
    isError: true,
  };
}

/**
 * 把一个 ABI 工具包装成 Pi 的自定义工具描述。
 *
 * 参数形如 `{ toolCallId, params, signal, onUpdate, ctx }`。`execute` 会把 signal
 * 透传给 `runTool`：沙箱执行等长任务在用户点「停止」时会据此取消。
 */
export function adaptTool<I, O>(def: ToolDef<I, O>, ctx: ToolContext) {
  return {
    name: def.name,
    label: def.name,
    description: def.description,
    parameters: zodToTypeBox(def.input),
    execute: async (toolCallId: string, params: unknown, signal?: AbortSignal) => {
      void toolCallId;
      const { result } = await runTool(def, params, ctx, { signal });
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
 * `ask_user` 的 Pi 工具描述。
 *
 * 它**不在 `ALL_TOOLS` 里**：MCP 的 tools/list 不能出现它（外部 Agent 自带提问能力，
 * 重复暴露会冲突），所以这里单独注册，只给内置 Agent 用。
 */
export function adaptAskUserTool(ctx: ToolContext) {
  return {
    name: askUserTool.name,
    label: "向用户提问",
    description: askUserTool.description,
    parameters: zodToTypeBox(askUserTool.input),
    execute: async (toolCallId: string, params: unknown, signal?: AbortSignal) => {
      void toolCallId;
      // 没有提问通道（非内置 Agent 的上下文 / 评测）时，明确告诉模型「问不了」，
      // 而不是让它以为用户选了「不回答」
      if (!ctx.ask) {
        return toPiError("当前环境不支持向用户提问。请用现有信息继续，并在回答里说明你做的假设。", "unsupported");
      }
      const parsed = askUserTool.input.safeParse(params ?? {});
      if (!parsed.success) {
        return toPiError(`参数不合法：${parsed.error.issues[0]?.message ?? "缺少 question"}`, "invalid_input");
      }
      const out = await ctx.ask(parsed.data, signal);
      if (out.status === "answered") {
        return toPiResult({ status: out.status, answer: out.answer, selectedOption: out.index >= 0 ? out.index : undefined });
      }
      // 没答上：工具本身不算失败（模型要继续干活），但要让模型看到原因与该怎么办
      return {
        content: [{ type: "text" as const, text: out.message }],
        details: { data: out },
      };
    },
  };
}

/**
 * 治理模式的工具集。
 *
 * 刻意**不含** `execute_sql` / `export_data` / 问数检索工具（设计文档 §6）：
 *   - 治理只看平台元数据，不需要连业务库执行 SQL；
 *   - 让模型在治理会话里跑业务查数是纯风险（耗时、越权、把治理上下文搅乱）。
 *
 * 这两个工具**不在 `ALL_TOOLS` 里**，所以 MCP 的 `tools/list` 永远看不到它们，
 * `/api/mcp` 保持全只读。
 */
export function adaptGovernInspectTool(ctx: ToolContext) {
  const def: ToolDef<unknown, unknown> = {
    name: governInspectTool.name,
    description: governInspectTool.description,
    input: governInspectTool.input,
    handler: (input) => governInspectTool.handler(input as never, ctx),
  };
  return adaptTool(def, ctx);
}

/**
 * 资源族治理工具（govern_domain / table / column / tag / definition / submit）的适配。
 *
 * 与普通工具不同，它的 handler 要拿到「本轮 run 的提案会话」与「向前端推事件」两个能力，
 * 所以不走 `adaptTool`（那套只认 ctx）。
 */
export function adaptGovernTool(def: GovernTool, ctx: ToolContext, api: ProposalToolApi) {
  return {
    name: def.name,
    label: def.name,
    description: def.description,
    parameters: zodToTypeBox(def.input),
    execute: async (_toolCallId: string, params: unknown) => {
      const parsed = def.input.safeParse(params ?? {});
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        const path = first?.path?.join(".") ?? "";
        return toPiError(`参数不合法${path ? `（${path}）` : ""}：${first?.message ?? "未知错误"}`, "invalid_input");
      }
      try {
        const data = await def.handler(parsed.data, ctx, api);
        return toPiResult(data);
      } catch (e) {
        if (e instanceof ToolError) return toPiError(e.message, e.code, e.suggestions);
        return toPiError((e as Error).message ?? "治理工具执行失败", "internal");
      }
    },
  };
}

/**
 * 生成一个 Pi 扩展工厂：按**会话模式**注册工具。
 *
 *   ask（默认）：ALL_TOOLS + ask_user（与现状完全一致）
 *   govern      ：govern_inspect + 资源族治理工具 + govern_submit + ask_user
 *                 （不含任何问数 / 执行工具）
 *
 * 门控放在注册这一层而不是工具内部：模型看不到的工具它就不会去调，
 * 比「工具存在但一调就报错」少一轮无效往返，也更难被提示词绕过。
 */
export function abiToolsExtension(
  ctx: ToolContext,
  opts: { mode?: ConversationMode; proposals?: ProposalToolApi; sandbox?: boolean } = {},
) {
  const mode: ConversationMode = opts.mode ?? "ask";
  return (pi: ExtensionAPI) => {
    if (mode === "govern") {
      // 治理工具只给内置 Agent 且有提案通道的上下文（MCP 链路根本不会走到这里）
      if (opts.proposals) {
        pi.registerTool(adaptGovernInspectTool(ctx) as never);
        for (const tool of availableGovernTools(ctx)) {
          pi.registerTool(adaptGovernTool(tool, ctx, opts.proposals) as never);
        }
      }
      // 澄清范围歧义：与问数复用同一个 broker（设计文档 §6）
      if (ctx.ask) pi.registerTool(adaptAskUserTool(ctx) as never);
      return;
    }
    if (mode === "chart") {
      const chartReadTools = new Set([
        "list_datasources",
        "search_assets",
        "browse_catalog",
        "get_table_detail",
        "get_table_relations",
        "execute_sql",
      ]);
      for (const def of ALL_TOOLS) {
        if (!chartReadTools.has(def.name)) continue;
        pi.registerTool(adaptTool(def, ctx) as never);
      }
      for (const def of CHART_TOOLS) {
        pi.registerTool(adaptTool(def, ctx) as never);
      }
      if (ctx.ask) pi.registerTool(adaptAskUserTool(ctx) as never);
      return;
    }
    for (const def of ALL_TOOLS) {
      // Pi 的 ToolDefinition 类型比我们构造的对象宽（含渲染器等可选字段），这里断言成它接受的形状
      pi.registerTool(adaptTool(def, ctx) as never);
    }
    // 只在内置 Agent 的上下文里注册（ctx.ask 由 runAgent 注入）；MCP 链路根本不会走到这里
    if (ctx.ask) pi.registerTool(adaptAskUserTool(ctx) as never);
    /**
     * 代码沙箱：只在运行时已配置、且当前用户有 sandbox:use 时注册。
     * 把「能力是否存在」挡在注册层，模型看不到工具就不会尝试调用；
     * 工具 handler 里还会再校验一次权限（防绕过）。
     */
    if (opts.sandbox && ctx.ask) {
      pi.registerTool(adaptTool(sandboxLoadDataTool, ctx) as never);
      pi.registerTool(adaptTool(sandboxRunPythonTool, ctx) as never);
      pi.registerTool(adaptTool(sandboxPublishArtifactTool, ctx) as never);
    }
  };
}


