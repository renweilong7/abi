# 使用手册

> README 只讲「怎么在 5 分钟内跑起来」。这里讲继续用下去会碰到的东西：
> 数据存哪、多步分析怎么开、怎么导出、怎么接外部 Agent、怎么验证以及**哪些还没验证**。

---

## 1. 数据持久化

所有配置（用户、权限、治理资产、会话与问数记录等）都持久化在 **PostgreSQL** 的平台元数据库（连接串 `ABI_DB_URL`，Docker Compose 里是 `abi` 库），**重启服务不会丢失**。
它与结果工作区（`mcp_workspace`）可以是同一个 Postgres 实例上的两个独立 database。

注意区分：

| 命令 | 行为 |
| --- | --- |
| `npm run dev` / `npm start` / 重启 | 读取已有 PostgreSQL 平台库，**不动数据**；启动钩子执行幂等结构检查与基线迁移 |
| `npm run admin:create -- --email ...` | 创建或重置平台管理员；会先确保 schema 与内置角色就绪 |
| `npm run db:reset` | **清空平台库并重建空库结构**，所有配置丢失；之后需重新执行 `admin:create` |

> 备份平台数据用 `pg_dump` 导出 `ABI_DB_URL` 对应的数据库。Docker Compose 的 PostgreSQL 数据放在命名卷 `abi-postgres` 里；`docker compose down -v` 会清掉它。
> SQLite 数据源文件由部署方自行挂载/指定路径，不在仓库内保存。

---

## 2. 结果工作区（多步分析需要，可选）

`execute_sql` 每次成功执行都会把结果物化成一张 PG 表，放在**独立库** `mcp_workspace` 里（与平台库同实例、不同 database；Docker Compose 会自动初始化；保留 24 小时）：

- 中间结果有了稳定的 `runId`，下一步用 `datasourceId='workspace'` + `FROM abi://<runId>` 二次计算，
  数据不经过模型上下文；
- 结果集卡片与右栏资产的翻页也读这张表（不再受进程内缓存限制）。

**不配置也能跑**：所有查询照常返回，只是 `cached=false`、不能翻页、不能用 `abi://` 引用。

```bash
# 1) 一次性初始化（需要超级用户建库建角色）
export ABI_WORKSPACE_ADMIN_URL=postgres://postgres:<pw>@127.0.0.1:5432/postgres
npm run db:workspace        # 创建 writer / runner 两个低权限角色并打印连接串（若已设置 ABI_DB_PASSWORD 则复用）

# 2) 填环境变量（ Docker Compose 会自动注入；非 Compose 部署改完需重启应用）
#    ABI_WORKSPACE_URL=postgres://workspace_writer:<pw>@127.0.0.1:5432/mcp_workspace
#    ABI_WORKSPACE_RUNNER_URL=postgres://workspace_runner:<pw>@127.0.0.1:5432/mcp_workspace
```


隔离是怎么做的：

| 层 | 措施 |
| --- | --- |
| 库 | 独立库 `mcp_workspace`，跨库断死 JOIN 回元数据库 |
| 账号 | `workspace_writer` 建表/写入/GC；`workspace_runner` 只读，**跑模型 SQL 的只有它** |
| 行 | 每张结果表开 `FORCE ROW LEVEL SECURITY`，租户列由数据库默认值填写，模型不可见 |
| 注册表 | `query_runs` 是唯一白名单：未登记的 runId 在 SQL 执行前就报 `not_found` |

清理：过期表由 `execute_sql` 里顺手的 lazy GC 与 `POST /api/cron/gc`（需 `settings:write`）清理；
每用户最多并存 200 张，超出时淘汰该用户最旧的（不拒服务）。

---

## 3. 导出数据

`execute_sql` 单次只返回 1000 行（`maxRows` 上限，给模型看的窗口）、内联给模型的预览默认 20 行
（`previewRows`，上限 100）。用户要「导出 / 下载 / 全部明细」时：

- Agent 侧：`execute_sql(purpose="export")` 登记导出口径 → `export_data(runId)` 返回下载地址；
- 前端：**回答下方直接列出下载链接卡**（文件名 / 行数口径 / 聚合·脱敏·上限提示，点一下即下载）；
  结果集卡片上的「导出 CSV」按钮是另一条入口（手动重新导出）；
- 接口：`GET /api/query-runs/<runId>/export`（流式 CSV）、`GET .../export/preview`（下载前提示）。

导出**不从结果缓存读**，而是回到源库**流式重放** `query_runs.export_sql` 那一版已校验 SQL
（行级过滤 / 脱敏 / 默认筛选都在文本里），所以：
- 单次上限 20 万行，超过时文件末尾有 `__ABI_EXPORT_LIMIT_REACHED__`，文件不完整时有 `# __ABI_EXPORT_INCOMPLETE__`；
- 中途失败 / 取消不会把源库连接池（每源 4 条）拖死；
- 导出是「数据离开平台」，会写审计（`data_export`），权限位是 `data:export`（与 `ask:use` 任一即可）。

> **已知限制**：`postgres` / `template1` 之外的其它库未做 CONNECT 收权。若你的 PG 实例上还有别的库，
> 建议对它们执行 `REVOKE CONNECT ON DATABASE <db> FROM PUBLIC`，避免 runner 连过去读 `pg_catalog`。

### 3.1 让 Agent 继续用 Python 分析、生成报表

内置 Agent 默认在隔离沙箱里运行 Pi RPC worker（`ABI_AGENT_WORKER=1`）：平台数据仍通过
`execute_sql` 获取，需要进一步分析时用 `sandbox_load_data(runId)` 把结果加载到 `/workspace` 的 CSV，
在沙箱里直接用 Pi 的 bash / 文件工具与 Python 分析，再用 `sandbox_publish_artifact(path)` 发布；
产物在回答下方预览 / 下载。数据仍然经过上面同一套权限与脱敏；`full` 模式沿用 20 万行导出上限。
`ask_user` 由 Pi 扩展 UI 提供，问题卡与继续执行仍走原来的 `/api/conversations/turn/answer`。

代码执行能力只对 ask 模式 + `sandbox:use` 用户开放；治理模式也使用同一套 Pi worker，但只拿治理工具，
不开放 SQL / 本地代码。没有配置沙箱或设置 `ABI_AGENT_WORKER=0` 时会回退旧的 app 内运行时，
旧路径使用 `sandbox_run_python` 平台工具。部署、隔离边界、内部 token / LLM 代理和权限说明见
[sandbox.md](sandbox.md)。

---

## 4. 接入外部 Agent（MCP）

ABI 的 8 个工具同时通过 MCP（JSON-RPC over HTTP）暴露，Codex / Claude Code / Cursor 等客户端可以直接接入：

```bash
# 1) 登录 → 访问令牌 → 新建（abi_pat_…，可设有效期、可吊销）
# 2) 客户端里配置：
#    POST http://localhost:3000/api/mcp
#    Authorization: Bearer abi_pat_xxx

# 本地命令行调试（stdio 传输）：
ABI_MCP_TOKEN=abi_pat_xxx npm run mcp:stdio
```

工具结果与内置 Agent 完全同源（同一个 `ALL_TOOLS`，同一套权限判定与审计），
所以 MCP 客户端看到的表、能跑的 SQL 与内置 Agent 一致。`ask_user` **不**暴露给 MCP
（外部 Agent 自己有提问能力，重复暴露会让模型选错）。

---

---

## 5. 验证与已知限制

```bash
# DB 用例需要一个测试用 PostgreSQL（每个脚本建自己的 schema，不会碰平台库 public）
ABI_TEST_DB_URL=postgres://postgres:<pw>@127.0.0.1:5432/abi_test npm test
# 28 组单元测试，覆盖：
                #   SQL 闸门 / AST / 行级过滤 / 列级遮蔽 / 授权匹配
                #   检索词表与元数据搜索 · 业务口径召回 · 表级默认筛选改写与宽表下推
                #   业务粒度 · 结果工作区 · 导出 · 会话与轮次持久化 · 个人令牌 · 设置
                #   Agent 事件折叠与轨迹 · ask_user 状态机 · 前端会话流帧解析
npm run test:agent   # 端到端 Agent 测试（需要可用的大模型）
```

**当前测试没有覆盖的范围**（上线前需自行补验）：

- 并发：未做多用户并发压测，也未验证同一数据源被多个会话同时问数时的表现；
- 数据量：仅在千行量级的测试库上验证，未在百万行以上的真实表上验证执行耗时与内存；
- 外部依赖：真实大模型的调用成功率、模型输出的鲁棒性只有 `test:agent` 一条端到端用例；
- 部署形态：平台元数据库使用 PostgreSQL，Docker Compose 部署可用；但轮次/提问/提案的等待状态仍在进程内存里，**多实例横向扩容（需要 sticky routing 或外置状态）未验证**；
- 数据源：MySQL / PostgreSQL / ClickHouse 的连接与扫描由对应驱动实现，但上述测试以 SQLite 测试库为主。

> 单元测试脚本数量以 `package.json` 的 `test` 字段为准（`scripts/test-*.ts`，其中 `test-agent-e2e.ts` 不在 `npm test` 里）。

---
