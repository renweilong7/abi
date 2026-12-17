# ABI · 数据治理 + 智能问数一体化平台

> **Governed Analytics Platform** — 把数据治理沉淀成智能问数的运行时上下文。

## How · 5 分钟跑起来

**部署形态**：一个 Next 应用 + 一个 PostgreSQL；可选一个独立的代码沙箱服务（Compose 默认包含）。PostgreSQL 里放两个独立 database：

- `abi`：平台元数据库（用户、权限、治理资产、会话、审计、提案）
- `mcp_workspace`：结果工作区（多步分析、结果翻页、导出）

### 方式一：Docker Compose（推荐）

**环境要求**：Docker + Docker Compose。

```bash
cp .env.example .env
# 编辑 .env，至少填写：
#   POSTGRES_PASSWORD / ABI_DB_PASSWORD / ABI_SECRET
# 需要内置 Agent 的 Python 分析/报表能力时再填：
#   ABI_SANDBOX_TOKEN="$(openssl rand -hex 32)"
docker compose up -d --build
# 创建管理员（省略 --password 会生成随机密码并只打印一次）：
docker compose exec app npm run admin:create -- --email you@example.com
```

然后打开 `http://localhost:3000`。Compose 会自动创建两个 database、结果工作区的 writer/runner 角色与 RLS schema；平台库表结构由应用启动钩子自动建好。

> 角色 `abi` 与数据库 `abi` 只在 Postgres 数据卷**首次初始化**时创建；之后修改 `.env` 里的 `ABI_DB_PASSWORD` 不会自动改已有角色密码，需要 `ALTER ROLE` 或删除数据卷重建（`docker compose down -v` 会清掉平台库数据卷）。
>
> **代码沙箱 / Pi worker**：Compose 默认会起 `sandbox` 服务；设置 `ABI_SANDBOX_TOKEN` 后，内置 Agent
> 默认在沙箱里跑 Pi RPC worker（`ABI_AGENT_WORKER=1`），可用沙箱里的 Python 做深度分析、生成图表/HTML/PDF/Excel 报表并发布为可下载产物。
> 不设置 token 或设 `ABI_AGENT_WORKER=0` 时回退旧运行时；问数与治理照常可用。部署、隔离边界与限制见 [docs/sandbox.md](docs/sandbox.md)。

### 方式二：本地直跑

**环境要求**：Node.js ≥ 20.9、npm、可访问的 PostgreSQL。命令均在仓库根目录执行。

```bash
export ABI_DB_URL=postgres://abi:<pw>@127.0.0.1:5432/abi
export ABI_SECRET="$(openssl rand -base64 48)"
npm install
npm run admin:create -- --email you@example.com
npm run dev            # http://localhost:3000
```

平台配置与治理数据在 PostgreSQL 的 `abi` 库；业务数据留在你自己的数据源。

**结果工作区（可选）**：本地直跑不会自动创建 `mcp_workspace`，需要手动初始化一次。需要多步分析、翻页或导出时执行：

```bash
export ABI_WORKSPACE_ADMIN_URL=postgres://postgres:<pw>@127.0.0.1:5432/postgres
npm run db:workspace
# 脚本会创建 mcp_workspace、writer / runner 角色和 RLS schema，并打印两个连接串；
# 把它们加入环境变量（或 .env，然后重启 npm run dev）：
#   ABI_WORKSPACE_URL=postgres://workspace_writer:<pw>@127.0.0.1:5432/mcp_workspace
#   ABI_WORKSPACE_RUNNER_URL=postgres://workspace_runner:<pw>@127.0.0.1:5432/mcp_workspace
```

未配置时单轮问答照常可用，但结果只落库不落盘，翻页、导出、`abi://` 引用中间结果都不可用。Docker Compose 会自动完成这一步，详见 [docs/usage.md](docs/usage.md) §2。

**代码沙箱 / Pi worker**：本地直跑时可以先 `docker compose up -d --build sandbox`，再设置 `ABI_SANDBOX_URL=http://127.0.0.1:8090`、`ABI_SANDBOX_TOKEN` 与可达的 `ABI_AGENT_APP_URL`；
沙箱服务需要挂载 Docker socket；只重建 sandbox 而 app 仍是旧镜像时不会启用新 worker。详见 [docs/sandbox.md](docs/sandbox.md)。

> 另外，模型配置是**全局共享**的（没有按用户隔离），多人共用一个实例时请想清楚由谁配置 Key。

### 配置大模型（问数必需）

任选其一：登录管理员 → **模型管理 → 新增模型**（填 API Key，点「测试」）；或用环境变量：

```bash
export ABI_LLM_BASE_URL=https://api.deepseek.com/v1
export ABI_LLM_API_KEY=sk-xxx
export ABI_LLM_MODEL=deepseek-chat
export ABI_SECRET='一段足够长的随机字符串'   # openssl rand -base64 48；生产环境未设置会启动失败
```

> 模型需要支持**工具调用（function calling）**：问数由 Agent 循环驱动，不是一次性生成 SQL。
> 完整环境变量见 [`.env.example`](.env.example)。

### 常用命令

```bash
# Docker Compose
docker compose up -d              # 启动 app + postgres（首次会等待结果工作区初始化）
docker compose up -d --build      # 改代码 / Dockerfile 后重建并启动
docker compose logs -f app        # 查看应用日志
docker compose down               # 停止并删除容器（数据卷保留）

# 本地开发 / 运行
npm run dev           # 开发模式
npm run build         # 生产构建
npm start             # 生产运行
npm run admin:create -- --email you@example.com  # 创建管理员
npm run db:workspace  # 初始化结果工作区（本地直跑可选）
npm run db:reset      # ⚠ 清库重建，所有配置丢失
ABI_TEST_DB_URL=postgres://postgres:<pw>@127.0.0.1:5432/abi_test npm test  # 28 组单元测试（DB 用例用独立 schema）
npm run typecheck     # 类型检查
npm run lint          # ESLint
```

---

## What · 这是什么

ABI 把「数据治理」和「智能问数」做成一个闭环。

传统 BI 里，治理成果（字段含义、指标口径、表之间的关联、哪些行算数、谁能看什么）散落在文档和人的脑子里，
问数时模型只能靠猜。ABI 的改变是：**这些治理结论在问数时作为运行时上下文自动注入**。于是——

- 模型只能看到**你有权访问的表**，看不到的连表名都不出现；
- 指标按**已认证口径**展开成 SQL，不是模型自由发挥；
- 行级过滤、列级脱敏、表级默认筛选在**执行前**改写 SQL，被绕过的可能性被兜住；
- 每一步工具调用、每次治理变更、每次数据导出**都留痕**，可回放、可审计。
- 查完数还可以继续做 **Python 分析 / 自定义图表 / 报表**：内置 Agent 可以在隔离沙箱里执行代码，并把文件发布成可预览、可下载的产物（需要 `sandbox:use` 权限，且部署时启用沙箱）。

### 重心在治理，不在 Agent

**ABI 的研发重心是数据治理，不是 Agent 框架。** 用自然语言问数，难点从来不在「能不能让模型调用工具」——
这件事今天随便一个 SDK 都能做。难点在于**模型凭什么知道「销售额」在这里指什么、哪几行算数、这张表和那张表怎么连**。
这些答案如果不在系统里，模型只能靠猜，猜得再好也只是"看起来对"。

所以 ABI 把绝大部分复杂度花在「把治理结论变成机器可执行的资产」上：字段标签、结构化指标公式、
表级默认筛选、业务粒度、关联关系、行列级权限。**Agent 只负责在这些资产之上做自主探索**——
治理做得越厚，Agent 需要"聪明"的地方就越少，答案也越稳定。

一句话：**这不是一个更聪明的 Agent，而是一个把治理资产真正用起来的 Agent。**

支持的数据源：MySQL / MariaDB、PostgreSQL / Greenplum、ClickHouse、SQLite。

## 界面预览

导出：回答下方直接给下载卡，附行数口径与截断提示：

![导出交付卡](docs/images/04-export.png)

治理配置：关联关系、外键同步、业务粒度都在元数据配置里完成，成为问数时的上下文。

![数据治理 · 元数据配置](docs/images/05-governance.png)

<details>
<summary>更多：ask_user 追问、问数过程</summary>

当需求有歧义或口径有多种合理做法时，Agent 会停下来问，而不是自作主张：

![ask_user 追问](docs/images/03-ask.png)

问数过程：模型自主决定调哪些工具、按什么顺序调，每一步实时可见；结论卡片给出用了哪张表、哪个口径。

![智能问数 · 会话与轨迹](docs/images/02-chat.png)

</details>

## Why · 为什么值得评估

企业里「用自然语言问数据」的工具不缺，缺的是**敢让业务用**的。阻碍通常不是模型不够聪明，而是：

| 常见问题 | ABI 的应对 |
| --- | --- |
| 模型答错口径，没人知道错在哪 | 指标是结构化表达式（不是自由 SQL），执行期展开，生成哪个 SQL 可以逐字查看 |
| 业务用户问出自己不该看的数据 | 三层权限（角色 → 数据集授权 → 行列级范围），在 SQL 闸门前完成改写 |
| 「销售额」在不同报表里是三个数 | 表级默认筛选和指标口径是**强制执行**的治理资产，不是提示词里的建议 |
| 出了事说不清是谁、什么时候、查了什么 | 治理变更、工具调用、数据导出分别落审计；会话可按轮次回放 |
| 引入一个新工具，等于引入一个黑盒 | 治理资产、权限、SQL 改写规则都在你自己的库里，可以被审阅和修改 |

代价也要说清楚：它要求你先**做治理**（打标签、定口径、配权限），治理得越细，问数越准。这不是开箱即用的玩具。

## 立场 · 模型直接写 SQL，而不是引擎拼 SQL

这是本项目与其他问数产品**最根本的分歧**，也是评估时最该先确认的一点。

**主流做法：执行引擎生成 SQL。** 模型只做意图识别，输出结构化参数（选哪张表、哪个指标、什么维度、什么过滤），
再由确定性引擎拼出 SQL。好处是结果可预测、失败可枚举；代价是**能问的问题被引擎的表达力框死**——
引擎没实现的奇巧需求，用户就只能等产品迭代。

**ABI 的做法：治理资产 + 渐进式披露 + 模型自主多轮探索。** 不给模型一套参数 schema，而是给它一个**能自己调查的空间**：

```
list_datasources        有哪些库
  → browse_catalog      没有具体概念时先看全景（业务域 / 认证 / 分页）
  → search_assets       有业务词时检索表 / 字段 / 指标（带命中原因与未命中片段）
  → get_table_detail    动手前拿字段、语义角色、业务粒度、表级默认筛选、方言提示
  → get_table_relations JOIN 前判断能否连、会不会放大行数（推荐根表与连接键）
  → execute_sql         唯一的执行入口
```

每一步都只披露「当前该知道的那一层」，需要时再往下问——和**人类分析师拿到一个新库时的做法一样**：
先看有什么、再找相关表、再看字段和口径、最后才写 SQL。模型写出来的 SQL 也因此更接近人写的，
带有明确的 JOIN、适用的时间范围、符合业务习惯的分组。

**关键点**：模型不是自由发挥的。治理资产是它**调查时可发现的证据**，而这些证据在执行前会被**强制执行**——
指标口径被展开成表达式、行级过滤注入、列级脱敏兜底、表级默认筛选补齐。所以：
**生成路径交给模型（能力上限高），执行路径交给治理（错误下限有保障）。**

## 这个取舍，适合什么样的你

| | 引擎生成 SQL（多数同类产品） | 模型自主探索（ABI） |
| --- | --- | --- |
| 可预测性 | 高：同输入基本同输出 | 较低：模型自由度高，答案路径不唯一 |
| 能力上限 | 受引擎表达力限制 | 高：能处理引擎没预设的组合问题 |
| 新需求上线 | 需要改引擎 | 大多只需补治理资产（标签、口径、关联） |
| 错误下限 | 靠引擎校验 | 靠执行期的治理改写与审计兜底 |
| 前置投入 | 配置指标与维度模型 | **必须先做数据治理**，治理越细越准 |
| 适合的场景 | 指标体系稳定、问题模式固定的报表问答 | 探索性分析、口径复杂、问题形态多样的业务问数 |

**选择前请想清楚**：如果你需要的是「结果绝对可复现、能进审批流」的标准报表问答，引擎方案可能更省心；
如果你需要的是「业务问什么都尽量能答，且答错时能查到原因」，并且**愿意在治理上投入**，ABI 的设计就是为这个场景做的。

> 需要说明取舍的另一面：模型自主探索意味着同一问题可能有多种合理的 SQL。
> 这也是为什么 ABI 把审计、SQL 留痕、口径可解释放在同等重要的位置——**用可追溯性换取灵活性，而不是假装两者兼得**。

## Who · 适合谁

面向**正在评估「要不要在内部引入自然语言问数」的企业数据团队**：

- 数据平台 / 数仓团队：评估它能否接进现有数据源与权限体系；
- **数据治理负责人：这是最主要的受众**——项目的重心就在这里，治理资产的质量直接决定问数质量；
- 安全与合规：关注行级 / 列级控制与日志是否可追溯。

如果你是个人开发者想快速问自己的库，它也够用，但你可能更在意轻量而非治理——那可以先只看 How 和 What。

## 项目状态

ABI 目前处于**开发者预览**阶段，正在快速迭代，**后续版本会伴随破坏兼容性的变更**。
适合做**小范围试点或 PoC**；用于关键生产链路前，请自行在接近真实规模的数据量下做回归验证
（[_docs/usage.md_](docs/usage.md) 列了当前**已验证**和**未验证**的范围）。

## 参与方式

**架构仍在收敛中**：工具契约、数据模型、问数链路都还没有定型。这个阶段**最需要的是 issue 而不是 PR**
—— 改动核心链路的 PR 很可能因为设计调整而白做。

- 欢迎提 issue：口径错误、SQL 生成错误、权限绕过、缺失的治理能力
- 仍然欢迎 PR：文档纠错、新数据源驱动适配、明显的安全缺陷
- 完整规则见 [CONTRIBUTING.md](CONTRIBUTING.md)

---

## 继续往下读

- **[docs/getting-started.md](docs/getting-started.md)** — 快速上手与核心概念：配置顺序、业务域 / 标签 / 别名 / 关键词 / 业务口径 / 粒度 / 默认筛选 / 数据范围怎么区分、各自如何生效
- **[docs/INDEX.md](docs/INDEX.md)** — 项目文档索引
- **[docs/overview.md](docs/overview.md)** — 功能地图（治理 / 问数 / 权限各模块到底提供了什么）、安全设计、后续规划
- **[docs/architecture.md](docs/architecture.md)** — 技术选型、目录结构、API 一览
- **[docs/usage.md](docs/usage.md)** — 数据持久化、多步分析的结果工作区、导出、接入外部 Agent（MCP）、**验证与已知限制**
- **[docs/sandbox.md](docs/sandbox.md)** — 代码沙箱：Python 分析、隔离模型、产物下载、部署与限制

## 许可证

基于 [Apache License 2.0](LICENSE) 开源，版权所有 © 2026 任卫龙。

选择 Apache-2.0 的原因：允许商业使用、修改、再分发；包含**明确的专利授权条款**；与依赖的
Next.js / React / Drizzle / Pi SDK 等许可证兼容。二次分发需保留版权与许可声明、注明修改过的文件。
