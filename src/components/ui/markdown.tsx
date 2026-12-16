"use client";

/**
 * Chat 回答用的 Markdown 渲染器。
 *
 * 为什么不用 `dangerouslySetInnerHTML` + marked.parse：模型输出是不可信文本，
 * 直接塞进 HTML 会把 `<img onerror>` 之类原样执行。这里用 marked 的 tokenizer
 * 解析（GFM 表格 / 列表 / 删除线都覆盖），再把 token 映射成 React 节点 ——
 * 不生成 HTML 字符串，也就没有注入面；链接与图片只允许白名单协议。
 *
 * CJK 友好扩展：CommonMark 的强调边界规则在「**「删除」**后」这种中文标点相邻的
 * 场景会整段不识别，表现为 `**` 原样露出来。marked-cjk-friendly 把中文标点按
 * 标点处理，中文回答里的加粗/删除线才能稳定渲染。
 */
import { useMemo, type ReactNode } from "react";
import { Marked, type Token, type Tokens } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { cn } from "./cn";

const parser = new Marked();
parser.use(markedCjkFriendly());
parser.setOptions({ gfm: true, breaks: true });

export function Markdown({ children, className }: { children: string; className?: string }) {
  const tokens = useMemo(() => {
    const source = children ?? "";
    if (!source.trim()) return [] as Token[];
    try {
      return parser.lexer(source);
    } catch {
      // 解析失败不能把整条回答变空白：退回纯文本段落
      return [
        {
          type: "paragraph",
          raw: source,
          text: source,
          tokens: [{ type: "text", raw: source, text: source }],
        },
      ] as Token[];
    }
  }, [children]);

  return (
    <div className={cn("chat-markdown break-words text-[13.5px] leading-relaxed text-slate-700", className)}>
      {tokens.map((token, i) => (
        <BlockToken key={i} token={token} />
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ 块级 */

function BlockToken({ token }: { token: Token }): ReactNode {
  switch (token.type) {
    case "space":
      return null;
    case "paragraph":
      return <p className="my-2 first:mt-0 last:mb-0 whitespace-pre-wrap">{renderInline(token.tokens)}</p>;
    case "heading": {
      const depth = Math.min(4, Math.max(1, token.depth));
      const cls =
        depth <= 2
          ? "mt-3 mb-1.5 text-[15px] font-semibold text-slate-900 first:mt-0"
          : "mt-3 mb-1 text-[13.5px] font-semibold text-slate-900 first:mt-0";
      const Tag = (`h${depth}` as "h1" | "h2" | "h3" | "h4");
      return <Tag className={cls}>{renderInline(token.tokens)}</Tag>;
    }
    case "code":
      return <CodeBlock token={token as Tokens.Code} />;
    case "blockquote": {
      const quote = token as Tokens.Blockquote;
      return (
        <blockquote className="my-2 rounded-r-lg border-l-2 border-brand-200 bg-brand-50/40 py-1 pl-3 pr-2 text-slate-600">
          {quote.tokens.map((child, i) => (
            <BlockToken key={i} token={child} />
          ))}
        </blockquote>
      );
    }
    case "list":
      return <ListToken token={token as Tokens.List} />;
    case "table":
      return <TableToken token={token as Tokens.Table} />;
    case "hr":
      return <hr className="my-3 border-slate-200" />;
    case "html":
      // 不执行模型输出的 HTML；按纯文本展示，至少不丢内容
      return <p className="my-1 whitespace-pre-wrap text-slate-600">{token.text}</p>;
    case "text":
      return token.tokens?.length ? <>{renderInline(token.tokens)}</> : <span>{decodeBasicEntities(token.text)}</span>;
    case "list_item":
      // 理论上由 ListToken 处理；兜底避免漏内容
      return <ListItem token={token as Tokens.ListItem} />;
    default: {
      const generic = token as Token & { tokens?: Token[]; text?: string };
      if (generic.tokens?.length) {
        return (
          <>
            {generic.tokens.map((child, i) => (
              <BlockToken key={i} token={child} />
            ))}
          </>
        );
      }
      return generic.text ? <span>{generic.text}</span> : null;
    }
  }
}

function CodeBlock({ token }: { token: Tokens.Code }) {
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-slate-800 bg-slate-900">
      {token.lang && (
        <div className="border-b border-slate-700 px-3 py-1 text-[10.5px] uppercase tracking-wide text-slate-400">
          {token.lang}
        </div>
      )}
      <pre className="overflow-x-auto p-3 text-[12px] leading-relaxed text-slate-100">
        <code className="font-mono">{token.text}</code>
      </pre>
    </div>
  );
}

function ListToken({ token }: { token: Tokens.List }) {
  const cls = token.ordered
    ? "my-2 list-decimal space-y-1 pl-5 marker:text-slate-400"
    : "my-2 list-disc space-y-1 pl-5 marker:text-slate-400";
  const items = token.items.map((item, i) => <ListItem key={i} token={item} />);
  if (token.ordered) {
    return (
      <ol className={cls} start={typeof token.start === "number" ? token.start : undefined}>
        {items}
      </ol>
    );
  }
  return <ul className={cls}>{items}</ul>;
}

function ListItem({ token }: { token: Tokens.ListItem }) {
  return (
    <li className="pl-0.5">
      {token.tokens.map((child, i) => {
        if (child.type === "checkbox") {
          return (
            <input
              key={i}
              type="checkbox"
              checked={Boolean((child as Tokens.Checkbox).checked)}
              disabled
              readOnly
              className="mr-1.5 inline-block h-3 w-3 align-[-1px] accent-brand-700"
              aria-label={(child as Tokens.Checkbox).checked ? "已完成" : "未完成"}
            />
          );
        }
        if (child.type === "text") {
          return <FragmentText key={i} token={child as Tokens.Text} />;
        }
        return <BlockToken key={i} token={child} />;
      })}
    </li>
  );
}

/** 列表项里的 text token 是行内内容，不能包成 <p>（那会多出块级间距） */
function FragmentText({ token }: { token: Tokens.Text }) {
  if (token.tokens?.length) return <>{renderInline(token.tokens)}</>;
  return <>{decodeBasicEntities(token.text)}</>;
}

function TableToken({ token }: { token: Tokens.Table }) {
  return (
    <div className="my-2 overflow-x-auto rounded-lg border border-slate-200">
      <table className="w-full border-collapse text-left text-[12.5px]">
        <thead className="bg-slate-50">
          <tr>
            {token.header.map((cell, i) => (
              <th
                key={i}
                style={cell.align ? { textAlign: cell.align } : undefined}
                className="whitespace-nowrap border-b border-slate-200 px-2.5 py-1.5 font-medium text-slate-700"
              >
                {renderInline(cell.tokens)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {token.rows.map((row, ri) => (
            <tr key={ri} className="odd:bg-white even:bg-slate-50/40">
              {row.map((cell, ci) => (
                <td
                  key={ci}
                  style={cell.align ? { textAlign: cell.align } : undefined}
                  className="border-t border-slate-100 px-2.5 py-1.5 align-top text-slate-700"
                >
                  {renderInline(cell.tokens)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ 行内 */

function renderInline(tokens: Token[] | undefined): ReactNode {
  if (!tokens?.length) return null;
  return tokens.map((token, i) => <InlineToken key={i} token={token} />);
}

function InlineToken({ token }: { token: Token }): ReactNode {
  switch (token.type) {
    case "text":
      return token.tokens?.length ? <>{renderInline(token.tokens)}</> : <>{decodeBasicEntities(token.text)}</>;
    case "escape":
      return <>{token.text}</>;
    case "strong":
      return <strong className="font-semibold text-slate-900">{renderInline(token.tokens)}</strong>;
    case "em":
      return <em>{renderInline(token.tokens)}</em>;
    case "del":
      return <del className="text-slate-500">{renderInline(token.tokens)}</del>;
    case "codespan":
      return (
        <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[12px] text-slate-800 ring-1 ring-slate-200">
          {token.text}
        </code>
      );
    case "br":
      return <br />;
    case "link": {
      const href = safeHref(token.href);
      const content = renderInline(token.tokens) ?? token.text;
      if (!href) return <>{content}</>;
      const external = /^https?:/i.test(href);
      return (
        <a
          href={href}
          title={token.title ?? undefined}
          target={external ? "_blank" : undefined}
          rel={external ? "noreferrer noopener" : undefined}
          className="font-medium text-brand-700 underline decoration-brand-300 underline-offset-2 hover:text-brand-800"
        >
          {content}
        </a>
      );
    }
    case "image": {
      const src = safeHref(token.href);
      if (!src) return <>{token.text || token.href}</>;
      return (
        // 模型输出里的图片地址无法预知，无法用 next/image 的固定域名 / 尺寸约束
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={token.text || ""}
          title={token.title ?? undefined}
          loading="lazy"
          className="my-1 max-h-80 max-w-full rounded-lg border border-slate-200"
        />
      );
    }
    case "html":
      return <>{token.text}</>;
    case "checkbox":
      return null;
    default: {
      const generic = token as Token & { tokens?: Token[]; text?: string };
      if (generic.tokens?.length) return <>{renderInline(generic.tokens)}</>;
      return generic.text ? <>{generic.text}</> : null;
    }
  }
}

/* ------------------------------------------------------------------ 安全与实体 */

/** 只允许站内路径、锚点、http(s) 与 mailto；javascript: / data: 等一律按纯文本展示 */
function safeHref(href: string | null | undefined): string | null {
  const raw = (href ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("#") || raw.startsWith("/")) return raw;
  if (raw.startsWith("//")) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") return raw;
  } catch {
    /* 相对路径以外的未知协议 */
  }
  return null;
}

const BASIC_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

/** marked 的 text token 会把实体保留成字面量；这里还原最常见的几个 */
function decodeBasicEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (match, name: string) => BASIC_ENTITIES[name] ?? match);
}
