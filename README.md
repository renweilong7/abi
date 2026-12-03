# ABI · 数据治理 + 智能问数一体化平台

> **Governed Analytics Platform** — 把数据治理沉淀成智能问数的运行时上下文。

ABI 把「数据治理」与「智能问数」做成闭环：字段标签、指标口径、语义关联、表级默认筛选、权限策略
不是写在文档里，而是**问数时自动带入的上下文**。模型只看到你有权访问的表，按已认证口径生成 SQL，
每一步都有可解释、可追溯、可审计的记录。

```
接入数据源 → 扫描生成数据目录 → 沉淀治理资产 → 配置权限 → 可信问数
   ↓              ↓                    ↓               ↓            ↓
MySQL/PG/CK   表/字段/画像      标签·指标·关联·筛选   角色·授权·范围   Agent 多轮问答
                                    ↑                                （工具调用 + 流式步骤）
                                    └────────── 治理上下文注入 ───────────┘
```

---

## 1. 快速开始

**环境要求**：Node.js ≥ 20.9（Next.js 16 的最低版本要求）、npm。下文命令均在仓库根目录执行。

```bash
npm install
npm run db:seed        # 生成演示业务库 + 平台数据 + 演示账号
npm run dev            # http://localhost:3000
```

演示业务库是 SQLite 文件 `data/demo.db`，含 5 张表：`fact_orders`（4,760 行）、`fact_visits`（6,000 行）、
`dim_customer`（120）、`dim_product`（10）、`dim_region`（10）。

### 演示账号

| 角色 | 账号 | 密码 | 能看到什么 |
| --- | --- | --- | --- |
| 超级管理员 | `admin@abi.local` | `admin123` | 全部权限，全量数据 |
| 演示·全放行 + 数据分析师 | `analyst@abi.local` | `analyst123` | 全部功能权限；**不受数据范围限制**（不脱敏、不过滤）—— 推荐用它上手 |
| 华东业务员 | `east@abi.local` | `east123` | 只能看到授权客户的订单（行级过滤）；`dim_customer` 敏感列遮蔽 |
| 只读访客 | `viewer@abi.local` | `viewer123` | 无数据授权，目录为空 |

> ⚠️ **这些账号只用于本地演示**，密码是公开的。把 ABI 部署到任何他人可访问的环境前，
> 必须删除演示账号或改掉密码、并确保已设置 `ABI_SECRET`。

**关于「演示·全放行」**：开源版希望「装完就能问」，所以 `analyst@` 默认带了一个
`demo_full_access` 角色 —— 它拥有全部功能权限，并在演示数据源上整库放行、**不挂数据范围**。

这**不是**把权限删掉了：它仍然走「授权 → 可见表 → SQL 闸门」这条完整的链路，
只是把「有哪些表可见」授权成全部、「哪些行可见」留空（不限制）。权限体系本身一行没少。

想验证治理效果时，换用下面的账号即可看到同一问题的差别：

| 用同一问题「按大区统计销售额」对比 | 会看到什么 |
| --- | --- |
| `analyst@`（全放行） | 全部订单，无过滤 |
| `east@`（业务用户） | SQL 里多出 `AND o.customer_id IN (...)`，数值更小 |
| `viewer@`（只读访客） | 没有 `ask:use`，无法问数 |

**接入真实数据后**，建议把业务账号换回受控角色（`analyst` / `biz_user` / `viewer`），
并在「用户与角色」里给对应数据源配置行级范围与列级脱敏 —— 包括删掉 `demo_full_access` 的授权。

### 配置大模型（问数必需）

任选其一：

1. 登录管理员 → **模型管理 → 新增模型**，选择预设（DeepSeek / 通义千问 / Kimi / 智谱 / OpenAI / vLLM），
   填入 API Key，点「测试」。
2. 或者用环境变量：

```bash
export ABI_LLM_BASE_URL=https://api.deepseek.com/v1
export ABI_LLM_API_KEY=sk-xxx
export ABI_LLM_MODEL=deepseek-chat
# 生产环境务必设置，用于加密数据源密码与 API Key、签名登录会话
# 生产环境（NODE_ENV=production）未设置时服务会直接启动失败，不会回落到公开默认值
export ABI_SECRET='一段足够长的随机字符串'   # openssl rand -base64 48
```

完整的环境变量清单见 [`.env.example`](.env.example)（平台密钥、元数据库、模型、MCP、结果工作区）。

> 模型需要支持 **工具调用（function calling）**：问数由 Agent 循环驱动，不是一次性生成 SQL。

### 常用命令

```bash
npm run dev           # 开发模式
npm run build         # 生产构建
npm start             # 生产运行
npm run db:seed       # 演示数据初始化（库已存在则不写入、不清库）
npm run db:workspace  # 初始化结果工作区（PG 库 + 双账号，见下）
npm run db:reset      # ⚠ 推倒重来：删除 data/abi.db 与 data/demo.db 后重建演示环境
npm test              # 23 组单元测试（见 §5）
npm run typecheck     # 类型检查
npm run lint          # ESLint
```

### 数据持久化

所有配置（数据源、权限、目录、字段标签、指标、质量规则、会话与问数记录）都持久化在 `data/abi.db`（SQLite），
**重启服务不会丢失**。注意区分：

| 命令 | 行为 |
| --- | --- |
| `npm run dev` / `npm start` / 重启 | 读取已有 `data/abi.db`，**不动数据** |
| `npm run setup`（或 `db:seed`） | 库不存在才初始化；**库已存在则只补建缺失的表结构，不写演示数据、不清空** |
| `npm run db:reset` | **清库重建**，所有配置丢失 —— 仅在需要恢复演示环境时使用 |

> `data/` 已在 `.gitignore` 中排除，因此备份时请单独拷贝 `data/abi.db`。
> 生产环境建议把 `data/` 挂载到持久卷，或改用 PostgreSQL / Turso（设置 `ABI_DB_URL`）。

### 结果工作区（多步分析需要，可选）

`execute_sql` 每次成功执行都会把结果物化成一张 PG 表，放在**独立库** `mcp_workspace` 里（保留 24 小时）：

- 中间结果有了稳定的 `runId`，下一步用 `datasourceId='workspace'` + `FROM abi://<runId>` 二次计算，
  数据不经过模型上下文；
- 结果集卡片与右栏资产的翻页也读这张表（不再受进程内缓存限制）。

**不配置也能跑**：所有查询照常返回，只是 `cached=false`、不能翻页、不能用 `abi://` 引用。

```bash
# 1) 一次性初始化（需要超级用户建库建角色）
export ABI_WORKSPACE_ADMIN_URL=postgres://postgres:<pw>@127.0.0.1:5432/postgres
npm run db:workspace        # 会生成两个低权限账号的密码并只打印一次

# 2) 二选一填连接串：

#    A. 前端配置（推荐）：管理员登录 → 系统设置 → 结果工作区
#       填 writer / runner 两个连接串，点「测试连接」验证后保存，**立即生效、无需重启**。
#       连接串加密存在平台库里，页面上只显示脱敏形态。

#    B. 环境变量（适合容器化部署 / 配置注入）：
#       ABI_WORKSPACE_URL=postgres://workspace_writer:<pw>@127.0.0.1:5432/mcp_workspace
#       ABI_WORKSPACE_RUNNER_URL=postgres://workspace_runner:<pw>@127.0.0.1:5432/mcp_workspace
```

> 两者同时存在时**以界面配置为准**，环境变量作为兜底（清空界面配置即回落到环境变量）。

隔离是怎么做的（详见 `docs/multi-step-analysis-landing.md`）：

| 层 | 措施 |
| --- | --- |
| 库 | 独立库 `mcp_workspace`，跨库断死 JOIN 回元数据库 |
| 账号 | `workspace_writer` 建表/写入/GC；`workspace_runner` 只读，**跑模型 SQL 的只有它** |
| 行 | 每张结果表开 `FORCE ROW LEVEL SECURITY`，租户列由数据库默认值填写，模型不可见 |
| 注册表 | `query_runs` 是唯一白名单：未登记的 runId 在 SQL 执行前就报 `not_found` |

清理：过期表由 `execute_sql` 里顺手的 lazy GC 与 `POST /api/cron/gc`（需 `settings:write`）清理；
每用户最多并存 200 张，超出时淘汰该用户最旧的（不拒服务）。

### 导出数据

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

### 接入外部 Agent（MCP）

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

## 2. 功能地图

### 2.1 数据接入（多数据源）

| 数据源 | 说明 |
| --- | --- |
| **MySQL / MariaDB** | 连接池、information_schema 扫描 |
| **PostgreSQL / Greenplum** | 只读事务执行、注释与主键解析、物理外键同步 |
| **ClickHouse** | HTTP 接口，`readonly=1` + 执行超时 + 结果行数上限 |
| **SQLite** | 文件直连，适合本地与单机业务库 |

接入后一键扫描：自动建目录、识别敏感字段（手机号/身份证/邮箱/金额…）、推断语义类型（维度/度量/时间/标识）、
可选「扫描并画像」采样补充空值率、基数、样例值。源端删除的表标记 missing 而不是物理删除，
治理资产（指标、术语绑定）不会随之丢失。扫描也会把物理外键同步成关联关系（可停用/删除，删除后不再被加回）。

> 新增数据源类型只需实现 `Driver` 接口（`test` / `introspect` / `execute`）并注册到
> [`src/server/connectors/index.ts`](src/server/connectors/index.ts)。

### 2.2 数据治理

- **元数据配置**（`/metadata/[datasourceId]`）：表/字段搜索，维护中文名、描述、字段别名 / 关键词 / 标签、启停字段
- **字段标签**：受控词表（`field_tags`），一张表的业务域由**启用列的标签 domain 并集**单向推导，
  表级不再单独维护业务域（避免同一张表在检索与浏览里显示成两个域）
- **指标中心**（派生字段）：指标不是独立实体，而是**由字段计算出来的派生字段**（`docs/field-entity-design.md`）——
  - 公式是**结构化表达式树**（四则运算 + `sum/count/count_distinct/avg/max/min` + 括号），不接受自由 SQL；
  - 输入**带别名**，可引用其他派生字段（父子指标），自动检测循环依赖；
  - 执行期由 [`src/server/fields/expand.ts`](src/server/fields/expand.ts) 在 SQL 闸门**之前**把指标名展开成表达式，
    所以模型只写 `SELECT 客单价` 也能得到与治理口径一致的 SQL，且闸门校验的仍是真实列名
- **关联关系**：在表详情右侧维护，定义跨表 JOIN 路径（左表=多端 → 右表=一端）。
  **支持复合键**：两端各选多列，按下标配对，生成 `a.x = b.y AND a.z = b.w`。
  源库已声明物理外键时扫描会自动同步（MySQL / PostgreSQL / SQLite 支持，ClickHouse 无外键约束）。
  问数时只把「两端都在候选表里」的关联写进 prompt，模型据此生成确定的 JOIN 条件
- **表级默认筛选**：在「元数据配置 → 表级配置」里给一张表声明**下游必须带上的行条件**
  （如「订单只算 `status = 'paid'`」「软删除行不参与」），只接受「列 op 字面量」的结构化条件
  （`= != > >= < <= IN NOT IN IS NULL IS NOT NULL BETWEEN`），不接受自由 SQL。
  **多条条件之间的连接方式（且 AND / 或 OR / 非 NOT）与括号由用户配置**，
  例如「（华东 或 华南）且 已支付」可以表达；括号内整体加括号注入，语义不会被外层条件改变。
  字面量按字段类型渲染：数值/日期列不加引号，年份、邮编等文本列一律加引号（避免 `'2024'` 变 2024）。
  兑现方式有三层，缺一不可：
  1. **写进 prompt**：候选表命中时以「硬约束」下发，模型的口径解释与 SQL 一致；
  2. **宽表下推**：宽表 `w` 就是最终结果，筛选直接下推到该源表的 FROM/JOIN
     （`(SELECT * FROM t WHERE …) 别名`），`SELECT * FROM w` 天然只含合规行；
  3. **执行前兜底**：最终 SQL 里只要引用了该表，条件会被补进**该表所在的最内层查询块**
     （子查询 / CTE / 自关联 / JOIN 都覆盖，聚合之前生效，不把 LEFT JOIN 降级成 INNER），
     已经带了条件的不重复包一层。样例数据预览同样先过滤。
  与「数据范围」的分工：数据范围限定**某个账号**能看哪些行；默认筛选是**这张表在业务上代表哪些行**，对所有访问者一致。
- **业务粒度**：「元数据配置 → 表级配置」里**选哪几列的组合唯一定位一行**（粒度键，可多选），
  外加一句可选补充说明。例如订单表选 `order_id`；订单商品表选 `order_no + sku_id`；
  流水表选 `customer_id + stat_date`。可见字段都可选，停用字段不可选；已选的键后来被停用会明确提示重新保存。
  为什么不是主键：物理主键是**技术结构**，不一定等于业务粒度（流水表主键是自增 id，业务粒度是「客户 + 天」），
  视图还可能没有主键，所以单独声明、而不是从主键/关联关系推导。
  为什么不是自由文本：一句话模型读得懂，但抠不出确定的列名；粒度键是**可执行**的声明，
  模型拿到就能写 `COUNT(DISTINCT a, b)` 或"先聚合再计数"。
  它**不改写 SQL**，只随 `get_table_detail` 下发给模型（`grainKeys` 给机器、`grain` 给人听），用来避免两类典型错误：
  直接把「一行」当成人/订单去 `COUNT(*)`（数字翻倍）、选错 base 表或 join 方向（明细被维度乘开）。
  与默认筛选的分工：默认筛选管**哪些行参与**（执行期强制注入），业务粒度管**一行算几条**（口径声明）。
- **数据质量**：完整性/唯一性/有效性/及时性/准确性五维规则，直接在源库执行，结果留痕可追溯 SQL
- **检索召回调试**（`/metadata/recall`）：输入一个问题，看到 `search_assets` **工具本体**的真实返回
  （候选表、命中字段、`matchReasons`、`unmatchedTokens`、绝对分 `rawScore`）——
  调词表、配别名后当场验证召回是否生效，而不是等问数时才发现没搜到

### 2.3 智能问数

问数是一个**多轮会话里的 Agent 循环**，不是「一次性生成 SQL」的固定流水线。每轮 =
用户提问 → 模型自主决定调用哪些工具 → 逐步流式回显 → 结论与结果卡片。

**会话形态**：一个会话里可以任意追问，历史只喂「问题 + 结论 + 曾执行的 SQL + 用到的表」。
左侧列表按时间分组；右栏只放**资产**（这个会话产出过哪些结果集、现在还活着吗）。
窄屏时右栏收成抽屉。

**Agent 的工具有 9 个**（8 个走 MCP + 内置 `ask_user`），调用顺序由模型按问题自行编排，
工具之间只有各自 description 里声明的前置契约，没有固定步骤：

| 工具 | 什么时候用 |
| --- | --- |
| `list_datasources` | 不确定该用哪个库 / 想先看有哪些库 |
| `search_assets` | 有具体业务概念，要找表 / 字段 / 指标（按词表打分召回，带命中原因） |
| `browse_catalog` | **没有**具体概念时全景浏览（按资产类型 / 业务域 / 认证过滤并分页，给业务域计数） |
| `get_table_detail` | 写 SQL 前拿字段、语义角色、业务粒度、表级默认筛选、方言提示 |
| `get_table_relations` | 多表 JOIN 前判断能否连、会不会放大行数（含推荐根表与连接键） |
| `execute_sql` | 唯一的执行入口：套数据权限、补 LIMIT、每次都校验 JOIN 规范并给 `warnings` |
| `export_data` | 用户要文件时，把已登记的明细口径导出成 CSV 并给下载地址 |
| `list_query_runs` | 找回之前算过的中间结果（runId） |
| `ask_user` | **最后手段**：需求有歧义 / 口径有多种合理做法 / 代价很高需确认。平台查得到的一律不问 |

**执行过程是可见的**：每一步工具调用都实时推给前端（服务端 SSE），界面上有一条「实时活动条」
（当前在跑哪个工具、这一步的参数摘要、已用时长、最近几条轨迹），以及可展开的步骤时间线；
「轨迹」视图给出模型每次调用与工具入参/返回原文，便于排查。

**结果的解析与呈现**：模型最后一次回答按约定输出结构化 JSON（`summary` / `explanation` / `sql` / `chart` /
`sources` / `warnings`），由 [`src/server/agent/task-runner.ts`](src/server/agent/task-runner.ts) 的 `parseAnswer`
解析成结论卡片；解析失败时退化成纯文本，结论不会丢。结果集以**工具的真实产物**为准（不信任模型复述的数字）。

**中间结果（多步分析）**：每次成功执行都会登记 `runId`（保留 24 小时）。下一步用 `datasourceId='workspace'`
+ `FROM abi://<runId>` 对中间结果二次计算；`isComplete=false` 的只存了前 1000 行，对它做聚合会被工具拒绝。

**权限改写**：行级 WHERE（自动带表别名）、表级默认筛选补齐、列级遮蔽 / 禁止都在执行前完成；
模型看到的 `rows` 只是预览，翻页与导出走另一条受控通道。

### 2.4 权限管理（三层模型）

```
① 角色权限   16 项细粒度功能权限，多角色取并集，管理员全量
      ↓
② 数据集授权  角色/用户 × 数据源 × 表模式，allow / deny（deny 优先）
      ↓
③ 数据范围    行级过滤（如只能看华东数据） + 列级保护（遮蔽/禁止），可复用
```

- 未授权任何表 → 该用户看不到该数据源（最小权限默认）
- 数据范围可挂在授权上，也可作为数据源的「默认范围」（对所有访问者生效）
- 所有治理与权限变更写入**审计日志**；每次工具调用写入**工具审计**（工具、入参、耗时、摘要、执行过的 SQL）；
  会话与轮次单独落库，可在「问数记录」回放
- 个人访问令牌（`/settings/tokens`）每个用户自己管理，不需要管理员权限

---

## 3. 技术架构

```
Next.js 16 (App Router) + React 19 + TypeScript
├── UI          Tailwind CSS 4 · lucide-react · Recharts
├── 服务端       Server Components / Route Handlers
│   ├── 认证     HMAC-SHA256 签名 Cookie · scrypt 密码哈希 · 个人访问令牌
│   ├── 权限     RBAC + 数据集授权 + 行列级数据范围
│   ├── 连接器   ClickHouse / MySQL / PostgreSQL / SQLite（池化）
│   ├── 治理     扫描 · 画像 · 字段实体 · 标签 · 质量执行器
│   ├── Agent    Pi SDK 工具循环 · 会话/轮次 · SSE 流 · ask_user
│   └── 执行     检索召回 → 工具调用 → SQL 闸门 → 权限改写 → 只读执行 → 落盘
└── 存储         SQLite (libSQL) + Drizzle ORM；业务数据始终留在源库
```

工具定义只在一处：`server/tools/` 里的 `ToolDef`。MCP（`server/mcp`）与内置 Agent（`server/agent/pi-tools.ts`）
都从 `ALL_TOOLS` 取同一份实现，不会出现「MCP 能用的工具 Agent 用不了」。

### 目录结构

```
src/
├── app/
│   ├── (console)/            工作台页面（侧边导航见 components/layout/app-shell.tsx）
│   │   ├── page.tsx          总览
│   │   ├── chat/             智能问数（会话式：对话流 + 轨迹视图 + 资产面板）
│   │   ├── history/          问数记录
│   │   ├── sources/          数据源与扫描（+ [id] 表列表）
│   │   ├── metadata/         元数据配置（表详情 / 字段配置）
│   │   │   └── recall/       检索召回调试（直接调 search_assets 工具本体）
│   │   ├── tags/             标签管理（字段标签词表）
│   │   ├── metrics/          指标中心（派生字段）
│   │   ├── quality/          数据质量
│   │   ├── admin/            用户与角色 / 模型管理 / 审计与系统
│   │   └── settings/tokens/  个人访问令牌
│   ├── api/                  REST 接口（统一错误处理 + 权限校验）
│   └── login/
├── components/               设计系统组件（卡片、徽标、弹窗、下拉、Toast…）
└── server/
    ├── auth.ts               Session / 权限判定
    ├── crypto.ts             AES-256-GCM 加密、scrypt 哈希
    ├── validation.ts         Zod 校验 + 权限清单
    ├── connectors/           数据源 Driver 抽象与连接池
    ├── db/                   Drizzle schema + DDL + 迁移
    ├── govern/               扫描、画像与分类、质量执行、结构化条件、表级默认筛选、业务粒度、字段标签
    ├── fields/               统一字段实体：派生字段（指标）公式、展开、扫描同步
    ├── policy/               数据范围与默认筛选的 SQL 改写、数据集授权
    ├── agent/                Agent 运行时（系统提示词、轮次登记、SSE 流、ask_user、trace 折叠）
    ├── tools/                8 个 MCP 工具（注册表 / 上下文 / 权限判定）
    ├── mcp/                  MCP Server（JSON-RPC）+ Bearer 鉴权
    ├── workspace/            结果工作区（PG 连接池、结果落盘与读页、GC）
    ├── export/               CSV 流式导出
    ├── sql/                  SQL 闸门、方言修复、库名限定、错误重试
    ├── graph/                关联寻路引擎（多跳路由 / 桥接表 / fanout 检测）
    ├── search/               中文分词与词表匹配
    └── llm/                  OpenAI 兼容客户端
scripts/
├── seed.ts                   演示数据初始化
├── mcp-stdio.ts              MCP stdio 传输（本地命令行集成）
├── test-*.ts                 23 组单元测试（见 §5）
design-system/abi/MASTER.md   设计系统（颜色、字体、组件规范）
docs/                         设计文档（多步分析、字段实体、检索召回、MCP 工具、宽表 IR…）
```

### API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` · `/api/auth/logout` | 登录 / 退出 |
| GET/POST/PATCH/DELETE | `/api/datasources` | 数据源管理（含连接测试） |
| GET/POST/DELETE | `/api/datasources/libraries` | 库（schema）浏览 |
| POST | `/api/datasources/test` | 新增前连通性测试 |
| POST | `/api/scan` | 扫描元数据（可画像） |
| GET/PATCH/PUT | `/api/catalog` · `/api/catalog/[id]` | 目录查询、表/字段治理信息维护（含表级默认筛选 `defaultFilter`、业务粒度键 `grain` 与补充说明 `grainNote`；筛选的字段须存在且启用，写入进审计） |
| GET | `/api/recall` | 检索召回调试（直接调用 `search_assets` 工具本体） |
| GET/POST | `/api/semantic` | 纳入问数召回、同义词 |
| GET/POST | `/api/semantic/relations` | 表关联关系（新建/改基数/启停/删除/按命名推荐/同步源库外键） |
| GET/POST/PATCH | `/api/field-assets` | 字段标签与别名 |
| GET/POST/PATCH | `/api/fields` | 派生字段（指标）：公式、输入、状态 |
| GET/POST/PATCH/DELETE | `/api/metrics` | 指标（派生字段的只读视图 / 旧口径） |
| GET/POST/PATCH/DELETE | `/api/quality` | 质量规则与执行 |
| GET | `/api/lookup` | 联想（表 / 列 / 指标） |
| GET/POST/PATCH/DELETE | `/api/admin/users` | 用户 / 角色 / 授权 / 数据范围 |
| GET/POST/PATCH/DELETE | `/api/admin/models` | 模型配置（含测试） |
| GET/PUT | `/api/admin/settings` | 系统设置 |
| GET/PUT | `/api/admin/workspace` | 结果工作区连接串（加密存储 + 测试连接） |
| GET/POST/DELETE | `/api/tokens` | 个人访问令牌（供 MCP 客户端使用） |
| GET/POST/PATCH/DELETE | `/api/conversations` | 会话管理（含轮次回放） |
| GET | `/api/conversations/assets` | 会话产出的结果资产（按轮次归属） |
| GET | `/api/conversations/turn?conversationId=` | 查询会话里是否有正在执行 / 等待回答的轮次（刷新后重连用） |
| **POST** | **`/api/conversations/turn`** | **智能问数（SSE：`turn_start` → `step`/`trace`/`text` → `done`）** |
| POST | `/api/conversations/turn/answer` | 回答 `ask_user` 的问题并继续同一轮（SSE） |
| GET | `/api/query-runs/[runId]` | 结果集翻页（归属校验 + 行级权限） |
| GET | `/api/query-runs/[runId]/export` · `/export/preview` | 流式 CSV 导出 / 下载前提示 |
| POST | `/api/cron/gc` | 结果工作区过期表清理（需 `settings:write`） |
| **POST** | **`/api/mcp`** | **MCP 端点（外部 Agent 接入，Bearer token 鉴权）** |

---

## 4. 安全设计

| 风险 | 措施 |
| --- | --- |
| SQL 注入 / 越权 | 只允许单条 SELECT；禁关键字；模型生成的表必须在用户可见白名单内；系统库一律拒绝（元数据请用 `search_assets` / `get_table_detail` / `browse_catalog` 查） |
| 全表扫描拖垮源库 | 自动追加 `LIMIT`；执行超时；ClickHouse `readonly=1` 与 `max_result_rows` |
| 敏感数据泄露 | AES-256-GCM 加密连接密码与 API Key；接口只回传掩码；列级遮蔽作用于结果与预览 |
| 越权看数据 | 行级过滤注入到最终 SQL；未授权表不进入检索、提示词与 `browse_catalog`（不可见表只给数量） |
| 中间结果越权 | 结果工作区独立库 + 两个低权限账号（runner 只读）；每张表 `FORCE ROW LEVEL SECURITY`；`query_runs` 是唯一白名单 |
| 治理条件被绕过 | 表级默认筛选只接受结构化条件（禁止自由 SQL），在 prompt、宽表下推、执行前改写三处同时生效，任一被绕过都仍有兜底 |
| 数据外流 | 导出走审计（`data_export`）、有行数上限与截断标记；`export_data` 只接受站内相对下载地址 |
| 追溯 | 治理与权限变更进审计日志；每次工具调用记录入参与 SQL；会话轮次可回放；MCP 调用记录到具体令牌（名称 + 末 4 位） |
| 口令 / 令牌 | scrypt 加盐哈希；Session 为 HMAC 签名 Cookie（HttpOnly / SameSite=Lax）；个人令牌可设有效期、可吊销，用户停用即失效 |

> 首次部署请务必设置 `ABI_SECRET`。生产环境未设置时服务直接启动失败；开发环境使用默认密钥
> （「审计与系统」页会标红提醒）。

---

## 5. 验证

```bash
npm test        # 23 组单元测试，覆盖：
                #   SQL 闸门 / AST / 行级过滤 / 列级遮蔽 / 授权匹配
                #   检索词表与元数据搜索 · 派生字段公式与展开 · 表级默认筛选改写与宽表下推
                #   业务粒度 · 结果工作区 · 导出 · 会话与轮次持久化 · 个人令牌 · 设置
                #   Agent 事件折叠与轨迹 · ask_user 状态机 · 前端会话流帧解析
npm run test:agent   # 端到端 Agent 测试（需要可用的大模型）
```

演示环境可直接对比不同角色的同一问题：
以 `admin@abi.local` 与 `east@abi.local` 分别问「按大区统计销售额」，可看到后者 SQL 中多出
`AND o.customer_id IN (...)` 且数值更小；问「客户的邮箱和电话」则两边的结果列均为 `******`。

---

## 6. 后续可扩展方向

- 数据源：Doris / StarRocks / Hive / Trino / 达梦 / OceanBase（复用 Driver 接口）
- 治理：血缘图谱、数据资产评价、变更影响分析、大模型辅助生成指标与标签
- 检索：字段注释按词切分进词表、分数归一化（避免弱信息淹没强命中）、
  跨数据源兜底（当前库没有时提示其他可访问库的候选）
- 问数：结果缓存与预聚合、洞察（自动归因 / 异常检测）、结构化答案的容错解析
- 部署：把 SQLite 换成 PostgreSQL（仅需替换 Drizzle driver）+ Docker Compose 一键部署

---

## 7. 许可证

本项目基于 [Apache License 2.0](LICENSE) 开源，版权所有 © 2026 任卫龙。

选择 Apache-2.0 的原因：

- 允许商业使用、修改、再分发，社区与商业部署都无需额外授权；
- 包含**明确的专利授权条款**，对「问数 + 数据治理」这类可能涉及方法实现的工程更稳妥；
- 与本项目依赖的 Next.js / React / Drizzle / Pi SDK 等（MIT / Apache-2.0 / ISC）兼容，无许可证冲突。

二次分发时需保留本仓库的版权与许可声明、注明修改过的文件；
如需对外提供服务，可自行在此基础上叠加商业条款。
