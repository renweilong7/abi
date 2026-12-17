/**
 * ABI Pi worker 的 ask_user 扩展
 *
 * Pi 默认没有 ask_user 工具。这里用 Pi 的扩展 UI（RPC 模式下是
 * extension_ui_request/response）实现 ABI 的问题卡能力，使模型可以停下来问用户，
 * 然后继续同一轮对话。
 *
 * 标题前会带一段 ABI 私有 metadata（base64url JSON），用于把 ABI 的
 * context / kind / allowCustom 传给 app 侧的问题卡。app 会剥掉 metadata 再展示。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const META_PREFIX = "ABI_ASK_V1 ";

const AskUserParams = Type.Object({
  question: Type.String({ description: "要问用户的问题。一句话说清缺什么信息。" }),
  options: Type.Optional(
    Type.Array(Type.String(), {
      description: "可选项。只在答案确实是有限几个之一时给；开放性问题留空，让用户自由回答。",
    }),
  ),
  allowCustom: Type.Optional(
    Type.Boolean({ description: "给了 options 时用户是否还能自己输入；默认 true。" }),
  ),
  kind: Type.Optional(
    Type.Union([Type.Literal("clarify"), Type.Literal("confirm")], {
      description: "clarify=补充信息；confirm=执行前的确认。",
    }),
  ),
  context: Type.Optional(Type.String({ description: "简短背景：为什么需要问。" })),
});

function withMeta(title: string, meta: Record<string, unknown>): string {
  const payload = Buffer.from(JSON.stringify(meta), "utf8").toString("base64url");
  return `${META_PREFIX}${payload}\n${title}`;
}

function answered(question: string, options: string[] | undefined, answer: string) {
  return {
    content: [{ type: "text" as const, text: `用户回答：${answer}` }],
    details: {
      question,
      options: options ?? [],
      answer,
      wasCustom: options ? !options.includes(answer) : true,
    },
  };
}

function unanswered(question: string, options: string[] | undefined) {
  return {
    content: [
      {
        type: "text" as const,
        text: "用户没有回答（取消或超时）。请按最合理的假设继续，并在结论里说明你采用的假设。",
      },
    ],
    details: { question, options: options ?? [], answer: null, wasCustom: false },
  };
}

export default function askUserExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "ask_user",
    label: "Ask User",
    description:
      "向用户提问并等待回答。需要用户补充业务信息、选择范围、或执行高风险操作前确认时使用。" +
      "能通过平台工具查到的不要问；用户明确说不用问时不要问。",
    parameters: AskUserParams,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const options = params.options?.length ? params.options : undefined;
      const kind = params.kind ?? "clarify";
      const allowCustom = params.allowCustom ?? true;
      const meta = {
        kind,
        allowCustom,
        context: params.context ?? null,
      };

      if (options) {
        const choice = await ctx.ui.select(withMeta(params.question, meta), options, {
          timeout: 10 * 60 * 1000,
          ...(signal ? { signal } : {}),
        });
        return choice === undefined
          ? unanswered(params.question, options)
          : answered(params.question, options, choice);
      }

      if (kind === "confirm") {
        const ok = await ctx.ui.confirm(withMeta(params.question, meta), params.context ?? "", {
          timeout: 10 * 60 * 1000,
          ...(signal ? { signal } : {}),
        });
        return answered(params.question, undefined, ok ? "确认" : "取消");
      }

      const value = await ctx.ui.input(withMeta(params.question, meta), params.context ?? "请输入回答", {
        timeout: 10 * 60 * 1000,
        ...(signal ? { signal } : {}),
      });
      return value === undefined ? unanswered(params.question, undefined) : answered(params.question, undefined, value);
    },
  });
}
