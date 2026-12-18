# 代码沙箱与沙箱内 Pi worker

> 内置 Agent 现在默认在**独立沙箱容器**里跑 Pi CLI（RPC 常驻 worker），平台工具通过内部 MCP
> 接回 app，LLM 通过 ABI 代理，`ask_user` 通过 Pi 扩展 UI 接回现有问题卡。
> 前端仍然只消费原来的 SSE / HTTP 契约，不感知 Pi、MCP 或容器。

## 1. 运行时形态

内置 Agent 的 ask / govern / chart 三种模式都**必须在沙箱内运行**；旧的 app 内 Pi SDK 运行时已经删除。
`ABI_SANDBOX_URL` / `ABI_SANDBOX_TOKEN` 未配置时，ABI 仍可管理数据源与资产，但会话提问会失败并提示沙箱未配置。
`ABI_SANDBOX_TOKEN` 现在是 Compose 的必填项。

Pi worker 使用**同一个 sandbox 服务、同一个会话容器、同一份 `/workspace` 持久卷**。
容器只是计算资源；工作区、脚本、数据和中间结果跟会话走（`workspaceKey` 持久卷）。

- ask 与 govern **两种模式**都走 Pi worker；治理模式的工具池是治理工具，不暴露 SQL / 本地代码。
- agent 容器必须接入 internal app 网络（`SANDBOX_AGENT_NETWORK`）才能访问 app 的内部 MCP / LLM 代理；
  没有外网、没有平台数据库网络。
- 没有 `sandbox:use` 的 ask 用户仍使用 Pi worker，但**不会看到**本地 bash / 文件编辑 / Python 工具，
  只得到平台 MCP 工具；`sandbox:use` 继续只控制代码执行能力。
- 外部 Agent 的公开 `/api/mcp` 没有变化；内部 worker 使用单独的 `/api/agent/mcp`。

### 1.1 能做什么

Pi worker 里模型可用：

| 来源 | 工具 | 说明 |
| --- | --- | --- |
| 平台 MCP | `mcp__abi__list_datasources` 等 8 个问数工具 | 与外部 MCP 同一套工具实现、权限、SQL 闸门与审计 |
| 平台 MCP（ask） | `mcp__abi__sandbox_load_data`、`mcp__abi__sandbox_publish_artifact` | 数据加载与产物发布；仍然走平台权限与产物落库 |
| 平台 MCP（govern） | `mcp__abi__govern_inspect`、`mcp__abi__govern_*`、`mcp__abi__govern_submit` | 治理检查、暂存、提案；提案卡 / 审批复用现有链路 |
| Pi 扩展 | `ask_user` | Pi 扩展 UI；app 收到 `extension_ui_request` 后转成现有问题卡，用户回答走 `/api/conversations/turn/answer` |
| Pi 本地（仅 ask + `sandbox:use`） | `bash` / `read` / `write` / `edit` 等 + 预装 Python | 在 `/workspace` 内工作；没有外网、没有数据库连接 |

平台不再提供 `sandbox_run_python` 工具；模型直接使用沙箱里的本地 Python。
预装库：pandas、numpy、matplotlib、seaborn、scipy、scikit-learn、openpyxl、xlsxwriter、
python-pptx、reportlab、jinja2、markdown、pyarrow。字体：`Noto Sans CJK SC`。

## 2. 数据怎么进去、产物怎么出来

```
用户问题 → app 启动/复用该会话的 Pi worker
Pi → mcp__abi__execute_sql（平台权限 / SQL 闸门 / 审计）→ runId
Pi → mcp__abi__sandbox_load_data(runId, mode) → /workspace/data/*.csv
Pi → 本地 Python（bash 或 write + bash）→ /workspace/outputs/*
Pi → mcp__abi__sandbox_publish_artifact(path) → 平台 agent_artifacts → /api/artifacts/<id>
app → 原有 SSE（step / trace / text / outcome）→ 前端产物卡片
```

- `mode='cache'` 读结果缓存的 ≤1000 行；`mode='full'` 回源库按原 SQL 全量重跑（≤20 万行）。
- 产物的归属、预览、下载、大小上限与会话删除清理与旧路径一致。
- ask 会话里如果当前轮次已经看过平台数据，Pi 的 session 会保留对话上下文；app 自己的
  `turns` 表继续作为历史与回放真相。worker 重启（配置变化 / 容器回收）后，Pi 通过持久卷里的
  session 文件恢复上下文；如果 session 文件丢失，app 会把历史摘要补进首条 prompt。

## 3. 隔离与安全

### 3.1 服务 / 容器分离

```
app (Next.js) ──HTTP Bearer──▶ sandbox 服务（FastAPI + Docker SDK）
   ▲                                  │ Docker socket
   │ WebSocket（Pi RPC JSONL）        ▼
   └──────────────────────── 每个会话一个 child container
                                   ├─ Pi worker（长驻）
                                   ├─ /workspace（持久卷）
                                   └─ Python / Node / 工具
```

- `sandbox` 服务是独立 FastAPI 服务，挂载 Docker socket；只应放在内网。
- child container：
  - 用户代码 / Pi worker 以 uid 1000 运行，`cap_drop=ALL`、`no-new-privileges`、根文件系统只读；
  - `/workspace` 是持久卷，`/tmp` 是 tmpfs；CPU / 内存 / pids 有 cgroup 限额；
  - **Agent worker 容器接入 internal app 网络**（`SANDBOX_AGENT_NETWORK`，默认 `abi_sandboxnet`），
    仅用于调用 app 内部的 MCP / LLM 代理；**没有默认外网，不接平台数据库网络**；
    不配置该变量时保持旧的 `network_mode=none`。
  - `SANDBOX_TOKEN` 只存在于 sandbox 编排服务；不注入 child。
  - 文件 API 做了路径归一化与 realpath 越界检查；`.abi` 内部目录对普通文件 API 屏蔽，
    agent-dir 配置由 app 通过专用 endpoint 写入。

### 3.2 内部鉴权与模型代理

- **会话级 Agent token**：`createAgentToken` 按「用户 + 会话 + 模式」签发 HMAC token，默认 3 小时。
  它只被 `/api/agent/mcp` 与 `/api/agent/llm/*` 接受，不是 PAT / 登录 token。
- **轮次门禁**：MCP 的 `tools/call` 与 LLM 请求必须对应当前会话**进行中的轮次**；
  `initialize` / `tools/list` / `ping` 在 worker 空闲重连时也允许，避免常驻 worker 因空闲被误杀。
- **app 侧 LLM 代理**：Pi provider 指向 `${ABI_AGENT_APP_URL}/api/agent/llm/v1`，
  平台模型 Key 只在 app；沙箱里只有会过期的 agent token。
- **Pi 进程约束**：worker 用 `--no-extensions` 只显式加载 `builtin:mcp` 与
  `/opt/abi-pi/ask-user.ts`；`--no-context-files` / `--no-approve` 避免工作区里的
  `AGENTS.md`、项目配置、项目扩展影响系统提示与工具。
- 无 `sandbox:use` 或治理模式的 worker 会用 `--exclude-tools` 去掉本地 bash / 文件工具；
  系统提示也不会告诉模型可以使用本地代码。

### 3.3 已知边界

- `sandbox` 服务持有 Docker socket，是特权组件；生产建议换 gVisor / Kata / Firecracker 或托管沙箱；
  HTTP / WebSocket 契约不变。
- 容器映射与活跃轮次在 ABI 进程内存里；Pi session 文件与工作区在持久卷里。ABI 进程重启后
  活跃轮次不会自动恢复；已落库的历史 / 产物不受影响。
- 会话级 agent token 对沙箱里的生成代码可读（这是 agent 自身的权限），因此设置了短有效期 +
  轮次门禁；不要把它等同于长期 PAT。
- 每个会话一个 worker 容器；全局并发上限仍由 `SANDBOX_MAX_SESSIONS` 控制。
- 工作区卷在 Docker 宿主机本地，跨节点共享与 MinIO / JuiceFS 是后续工作；没有引入对象存储。

## 4. 部署

### 4.1 Docker Compose（推荐）

Compose 默认包含 `sandbox` 服务；`ABI_SANDBOX_TOKEN` 必填：

```bash
ABI_SANDBOX_TOKEN="$(openssl rand -hex 32)"   # app 与 sandbox 共用，必须一致
# 可选：宿主机直跑 app 时覆盖 worker 访问 app 的地址
# ABI_AGENT_APP_URL=http://host.docker.internal:3000
```

- 不填写 token：Compose 启动直接报错；内置 Agent 没有可用的运行时。
- `sandbox` 挂载 `/var/run/docker.sock`，HTTP 端口只绑 `127.0.0.1:${SANDBOX_PORT:-8090}`。
- Compose 的 app 需要同时在 `sandboxnet` 上（默认已经配置），worker 才能访问 app 内部 MCP / LLM；
  sandbox 服务通过 `SANDBOX_AGENT_NETWORK`（默认 `abi_sandboxnet`）把 child 接入同一个 internal 网络。
- 每个会话持久卷 `abi-ws-<workspaceKey>`（label `abi.workspace=1`）挂到 `/workspace`；
  删除会话时 app 调 `DELETE /v1/workspaces/<key>` 清理。
- 初次 `docker compose up -d --build` 会构建包含 Node + Pi + Python 的 `abi-sandbox:local`
  （约 1.9GB）和 `abi:local`。
- 升级已有部署时，需要重建 app 和 sandbox 镜像；旧 app 内运行时已删除，app 和 sandbox 应一起升级。

### 4.2 本地直跑

```bash
# 只起沙箱服务
docker compose up -d --build sandbox

export ABI_SANDBOX_URL=http://127.0.0.1:8090
export ABI_SANDBOX_TOKEN="与 compose 里的 ABI_SANDBOX_TOKEN 一致"
# app 在宿主机、worker 在 Docker 里时，需要让 worker 能访问到宿主机上的 app；
# 具体地址取决于 Docker Desktop / 网络配置，可用 ABI_AGENT_APP_URL 覆盖
export ABI_AGENT_APP_URL=http://host.docker.internal:3000
npm run dev
```

沙箱里的 worker 访问 app 内部 MCP / LLM 代理；如果 app 在宿主机，需要额外确保
`ABI_AGENT_APP_URL` 对 child 可达，且 child 所在网络能路由到宿主机（本地网络配置因环境而异）。

### 4.3 权限

- `sandbox:use`：控制本地代码（bash / Python / 文件编辑）与 `sandbox_load_data` / `sandbox_publish_artifact`。
  内置角色里 admin 会自动补上；analyst / biz_user 不自动授予。
- 没有这个权限的 ask 用户仍然使用 Pi worker 做平台问数，但不能运行本地代码。
- 数据可见范围仍由 `ask:use` + 既有权限决定；治理仍由 `catalog:write` / `metric:write` 决定。
- 每次平台 MCP 工具调用继续写审计；`sandbox_*` 与产物下载继续保留原审计。

## 5. 限制

| 项 | 默认值 | 配置 |
| --- | --- | --- |
| Agent 运行时 | 沙箱内 Pi worker（必需） | 需要 `ABI_SANDBOX_URL` + `ABI_SANDBOX_TOKEN` |
| Agent token 有效期 | 3 小时 | `ABI_AGENT_TOKEN_TTL_SECONDS` |
| worker 访问 app 地址 | `http://app:3000` | `ABI_AGENT_APP_URL` |
| 容器空闲回收 | 30 分钟（工作区卷保留） | `ABI_SANDBOX_SESSION_TTL_SECONDS` |
| 容器最长生命周期 | 2 小时（工作区卷保留） | `ABI_SANDBOX_MAX_SESSION_LIFETIME_SECONDS` |
| 送入沙箱数据 | 128MB | `ABI_SANDBOX_MAX_INPUT_BYTES` |
| 单个产物 | 25MB | `ABI_ARTIFACT_MAX_BYTES` |
| 每轮产物数 | 20 个 | 代码常量（`sandbox-tools.ts`） |
| 全量导出 | 20 万行 | 现有导出配置 |
| 并发会话 | 8（每个 512MB / 1 核 / 128 pids） | `ABI_SANDBOX_MAX_SESSIONS` |
| 工作区卷 | 不随容器 TTL 删除，随会话删除清理 | Docker volume（单机） |

## 6. 验证

- 纯函数：`npx tsx scripts/test-sandbox.ts`（产物地址闸口、MIME / 预览判定、沙箱 CSV、Pi 提示词
  的工具名 / 本地代码节、任务折叠、workspaceKey、agent token 等）。
- sandbox 服务的 App / RPC 接口：`/v1/sessions`、`/v1/sessions/{id}/agent/start`、
  `/agent/config`、`/agent/rpc`（WebSocket）、`/agent`（DELETE）。Pi RPC 使用 JSONL；
  服务只做 exec socket 转发，不解析业务协议。
- 已验证路径（本地 Compose / 真实模型）：
  - 新建 Pi worker → MCP `list_datasources` 调用 → 正常回答；
  - ask 模式下本地 Python 计算并 `sandbox_publish_artifact` → 前端产物卡与 `/api/artifacts` 下载；
  - `ask_user` 扩展 UI → 问题卡事件 → `/turn/answer` → 同一轮继续完成；
  - govern 模式 `govern_inspect` / `govern_domain` → 提案事件 → `/api/govern/proposals/<id>/apply`
    → 工具拿到 applied 后完成；
  - 容器删除后重建并重连同一 `session-id`，Pi 能恢复 session 文件。
- 排查残留工作区卷：`docker volume ls --filter label=abi.workspace=1`。
