# Agent 全流程 Debug 断点指南

调试「一次提问」从进来到落库的完整链路。配合 `.vscode/launch.json` 的
「全流程：Debug npm run dev（服务端 + 浏览器）」使用。

> 本文所有 `文件:行号` 都已用 `sed -n '<行>p'` 逐条核对过源码。
> 行号会随改动漂移，**以函数名为准**，行号只用于快速跳转。

## 0. 先搞清一件事：一次提问经过哪几层

```
POST /api/conversations/turn          ← 路由：鉴权 → 校验 → 建会话/建轮次 → 读历史
  └─ streamTurn()                     ← 包一层 SSE，收尾时落库
       └─ runTask()                   ← 登记「正在跑的轮次」，把 runAgent 事件喂给 TaskFolder 折叠
            └─ runAgent()             ← ★ ABI 与 Pi SDK 的接缝：装配上下文、注册工具、发起 loop
                 └─ session.prompt()  ← ★ 真正的 tool-calling loop 在 Pi SDK 内部（node_modules）
                      ├─ 模型返回 tool_calls
                      └─ 依次调 runTool() → 具体 handler（execute_sql…）
```

关键判断：**核心 loop 不在 ABI 的代码里**，它在 `node_modules/@earendil-works/pi-coding-agent`。
ABI 通过 `session.subscribe()` 旁观 loop 的每一步事件。所以聪明的做法不是单步跟进去，
而是**断在 `subscribe` 回调里**——那里能看到 loop 的每一次模型调用和每一次工具往返。

---

## 断点分层（按你关心的六个方面）

### 1. 收到用户提问

| 位置 | 看什么 |
| --- | --- |
| [route.ts:79](src/app/api/conversations/turn/route.ts#L79) `input.safeParse(...)` | 进来的原始体：`question` / `scope` / `mode` / `conversationId` |
| [route.ts:145](src/app/api/conversations/turn/route.ts#L145) `loadConversationHistory(...)` | 本轮的 `history`：多轮上下文就是在这里从 `turns` 表重建的 |
| [turns.ts:219](src/server/agent/turns.ts#L219) `createTurn(params)` | 轮次落库为 `status="running"`，`seq` 自增 |
| [turn-runner.ts:76](src/server/agent/turn-runner.ts#L76) `await runTask({...})` | HTTP 层 → 任务层的交接点 |

### 2. 上下文装配（prompt 到底由什么拼成）

| 位置 | 看什么 |
| --- | --- |
| [task-runner.ts:109](src/server/agent/task-runner.ts#L109) `history: params.history` | 历史从 HTTP 层传进 Agent 层 |
| [sdk.ts:296](src/server/agent/sdk.ts#L296) `buildToolContext(params.user, ...)` | 工具上下文：权限计划、连接池缓存、审计出口 |
| [sdk.ts:327](src/server/agent/sdk.ts#L327) `buildAgentSystemPrompt({...})` | **系统提示词**组装（入口在 [system-prompt.ts:42](src/server/agent/system-prompt.ts#L42)）；`mode` 决定 ask / govern 两套 |
| [sdk.ts:336](src/server/agent/sdk.ts#L336) `withHistory(...)` → 下一行 `promptText` | **最终发给模型的完整文本**。这个变量是装配结果的唯一真相，直接看它 |

> 断在 `sdk.ts:336` 之后，把 `promptText` 和 `systemPrompt` 拷出来，就是模型看到的全部输入。

### 3. 工具注册 / MCP

两条链路**共用同一套工具定义**（[registry.ts:135](src/server/tools/registry.ts#L135) `ALL_TOOLS`），
只是暴露方式不同：

| 链路 | 断点 | 看什么 |
| --- | --- | --- |
| 内置 Agent | [sdk.ts:357](src/server/agent/sdk.ts#L357) `new DefaultResourceLoader({...})` | `extensionFactories` 里塞的是 `abiToolsExtension` |
| 内置 Agent | [sdk.ts:376](src/server/agent/sdk.ts#L376) `await resourceLoader.reload()` | 扩展真正执行、工具被 `pi.registerTool` 的时刻 |
| 内置 Agent | [pi-tools.ts:265](src/server/agent/pi-tools.ts#L265) `for (const def of ALL_TOOLS)` | 逐个注册；`mode === "govern"` 时走的是上面另一个分支 |
| 内置 Agent | [sdk.ts:418](src/server/agent/sdk.ts#L418) `excludeTools: PI_EXCLUDED_TOOLS` | 排除 Pi 内置的 read/bash/edit 等编码工具 |
| 内置 Agent | [pi-tools.ts:146](src/server/agent/pi-tools.ts#L146) `await runTool(def, params, ctx)` | 工具回调的统一入口：Zod 校验 → handler → 包成 Pi 的 `{content, details}` |

| MCP（外部 Agent 接入） | 断点 | 看什么 |
| --- | --- | --- |
| 鉴权 | [route.ts:19](src/app/api/mcp/route.ts#L19) `POST(req)` | Bearer token（PAT / session）→ `SessionUser` |
| 分发 | [server.ts:91](src/server/mcp/server.ts#L91) `case "tools/list"` | 外部客户端拉到的工具清单 + JSON Schema |
| 执行 | [server.ts:151](src/server/mcp/server.ts#L151) `callTool(...)` | 与内置 Agent 汇合到同一个 `runTool` |

> **调试内置 Agent 时 MCP 不会触发。** 内置 Agent 直接走 `abiToolsExtension` → `runTool`，
> 绕过了 `/api/mcp`。要看 MCP，得用外部客户端（或 `npm run mcp:stdio`）发请求。
> 两者共用的是 `registry.ts` 和 `runTool`，这两处对两条链路都有效。

### 4. 核心 loop

| 位置 | 看什么 |
| --- | --- |
| [sdk.ts:520](src/server/agent/sdk.ts#L520) `await session.prompt(promptText)` | loop 起点；它 resolve 时整轮结束 |
| [sdk.ts:437](src/server/agent/sdk.ts#L437) `session.subscribe((event) => {...})` | ★ **主断点**。Pi 的每一个事件都在这里过一遍 |
| ↳ [sdk.ts:469](src/server/agent/sdk.ts#L469) `tool_execution_start` | 模型发起一次工具调用：`toolName` + `args` |
| ↳ [sdk.ts:482](src/server/agent/sdk.ts#L482) `tool_execution_end` | 工具返回：`isError` / `durationMs` / `result` |
| ↳ [sdk.ts:464](src/server/agent/sdk.ts#L464) `message_update` | 模型流式增量（`text_delta`） |
| [registry.ts:53](src/server/tools/registry.ts#L53) `runTool(def, rawInput, ctx)` | 单次工具内部：校验 → handler → 审计 |

> **Conditional breakpoint 技巧**：`sdk.ts:437` 的回调会在后台编译/心跳时也触发。
> 设条件 `e.type.startsWith("tool_execution")` 只在工具往返时停下。
> 想单看某一次调用，条件写 `(e as any).toolName === "execute_sql"`。

`tool_execution_end` 之后事件会去 [run-stream.ts:614](src/server/agent/run-stream.ts#L614)
`TaskFolder.push(event)` 被折叠成 UI 的步骤/阶段——这里是「事件流 → 任务台」的分界。

### 5. 状态管理

| 位置 | 看什么 |
| --- | --- |
| [turn-registry.ts:62](src/server/agent/turn-registry.ts#L62) `registerRunningTurn(...)` | 进程内登记「这轮在跑」，`Map<conversationId, RunningTurn>`；刷新页面能接上就靠它 |
| [turn-registry.ts:87](src/server/agent/turn-registry.ts#L87) `finishRunningTurn(...)` | 幂等落库：`persisted` 标记让 HTTP 层与 `finally` 两边只写一次 |
| [ask-user.ts:213](src/server/agent/ask-user.ts#L213) `askUser(...)` | `ask_user` 提问：返回一个**一直挂着的 Promise**，直到 `submitAnswer` 或超时 |
| [ask-user.ts:174](src/server/agent/ask-user.ts#L174) `submitAnswer(...)` | 用户作答 → settle 那个 Promise → loop 接着往下跑 |
| [run-stream.ts:493](src/server/agent/run-stream.ts#L493) `TaskFolder` | 累积状态：`steps` / `phases` / `traceItems` / `accumulated` |

> 注意：`turn-registry` 与 `ask-user` 都是**进程内内存**，单进程假设。
> 重启 dev server 后，等答案的轮次会丢——这不是 bug。

### 6. messages / 轮次持久化

> 澄清：持久化的唯一载体是 **`turns` 表**（一轮一行的结构化记录：`steps`/`phases`/`outcome`/`trace`）。
> 旧链路的纯文本 `messages` 表及其兼容回放代码已随「不保留旧设计兼容层」的清理删除，
> 现在没有任何代码会读写它。

| 位置 | 看什么 |
| --- | --- |
| [turns.ts:219](src/server/agent/turns.ts#L219) `createTurn(...)` | 开始：插入 `status="running"` |
| [turn-runner.ts:101](src/server/agent/turn-runner.ts#L101) `await finishRunningTurn(...)` | 正常收尾时 HTTP 层落库 |
| [turns.ts:262](src/server/agent/turns.ts#L262) `finishTurn(params)` | ★ **实际写库的地方**：`steps`/`phases`/`outcome`/`trace` 全在这里序列化成 JSON |
| [turns.ts:326](src/server/agent/turns.ts#L326) `loadConversationHistory(...)` | 下一轮开始时读回来：`limit=12`、只取非 running 且 `summary/explanation` 非空的 |

---

## 推荐的跟法（一条主线跑到黑）

只设 8 个断点就能覆盖全流程，按执行顺序：

1. `src/app/api/conversations/turn/route.ts:79` — 请求进来
2. `src/server/agent/sdk.ts:336` — 上下文装配完成（看 `promptText` / `systemPrompt`）
3. `src/server/agent/sdk.ts:376` — 工具注册完成
4. `src/server/agent/sdk.ts:520` — loop 开始
5. `src/server/agent/sdk.ts:437`（条件：`e.type.startsWith("tool_execution")`）— 每次工具往返
6. `src/server/tools/registry.ts:53` — 钻进某次工具内部
7. `src/server/agent/turn-registry.ts:87` — 开始落库
8. `src/server/agent/turns.ts:262` — 落库完成

想问「多轮上下文怎么来的」，再加 `turns.ts:326` 并在第 3 步之后回看 `promptText` 里的
`## 此前的对话` 段。

## 常见坑

- **断点不生效**：确认是从 `.vscode/launch.json` 的「全流程」配置启动的。
  参见该文件顶部关于 9229 / 9230 两层进程的说明。
- **`--inspect` 会让首屏卡住**：不要用 `--inspect-brk`。本项目用 `serverReadyAction`，
  等端口监听后再打开浏览器。
- **Pi SDK 内部**：`session.prompt` 里面是 `node_modules`，默认被 `skipFiles` 跳过。
  确实要进去时，在调用栈里点「跳过此文件」或在 `launch.json` 临时移除 `**/node_modules/**`。
  但通常断在第 5 步已经够看。
