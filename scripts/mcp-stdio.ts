#!/usr/bin/env -S npx tsx
/**
 * MCP stdio 传输（命令行 / 本地集成用）
 *
 * 与 /api/mcp 共用同一套 `handleRpc`：区别只是换成换行分隔的 JSON-RPC
 * （MCP 的 stdio 传输约定的帧格式）。
 *
 * 用法（Claude Desktop / Claude Code / Cursor 的 stdio 配置）：
 *
 *   {
 *     "mcpServers": {
 *       "abi": {
 *         "command": "npx",
 *         "args": ["tsx", "/绝对路径/scripts/mcp-stdio.ts"],
 *         "env": { "ABI_MCP_TOKEN": "<登录后浏览器 Cookie 里的 abi_session 值>" }
 *       }
 *     }
 *   }
 *
 * 说明：
 *   - stdout 只输出协议帧，日志一律走 stderr（stdout 混入日志会让客户端解析失败）
 *   - token 由环境变量 `ABI_MCP_TOKEN` 提供；未提供时直接退出并说明原因
 *   - 每条请求独立构建工具上下文（内部有 grant / 连接缓存），不做跨请求状态
 */
import { createInterface } from "node:readline";
import { loadUserByToken } from "@/server/auth";
import { handleRpc } from "@/server/mcp/server";

function log(msg: string) {
  process.stderr.write(`[abi-mcp] ${msg}\n`);
}

async function main() {
  const token = process.env.ABI_MCP_TOKEN?.trim();
  if (!token) {
    log("缺少环境变量 ABI_MCP_TOKEN（登录 ABI 后从 Cookie 里取 abi_session 的值）");
    process.exit(1);
  }
  const user = await loadUserByToken(token);
  if (!user) {
    log("ABI_MCP_TOKEN 无效或已过期");
    process.exit(1);
  }
  log(`已登录为 ${user.name}（${user.email}），等待 MCP 请求…`);

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  // 串行处理：工具调用可能很长，但顺序不能乱（结果缓存 / 审计都按到达顺序）
  let queue: Promise<void> = Promise.resolve();

  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    queue = queue.then(async () => {
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "请求体不是合法 JSON" } });
        return;
      }
      try {
        const response = await handleRpc(payload, { user });
        if (response !== null) write(response);
      } catch (e) {
        write({ jsonrpc: "2.0", id: null, error: { code: -32603, message: (e as Error).message } });
      }
    });
  });

  rl.on("close", () => {
    void queue.then(() => process.exit(0));
  });
}

function write(body: unknown) {
  process.stdout.write(`${JSON.stringify(body)}\n`);
}

void main();
