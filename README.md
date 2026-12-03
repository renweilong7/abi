# ABI · 数据治理 + 智能问数一体化平台

> **Governed Analytics Platform** — 把数据治理沉淀成智能问数的运行时上下文。

ABI 把「数据治理」与「智能问数」做成闭环：业务术语、指标口径、语义关联、质量规则、权限策略
不是写在文档里，而是**问数时自动带入的上下文**。模型只看到你有权访问的表，按已认证口径生成 SQL，
每一步都有可解释、可追溯、可审计的记录。

```
接入数据源 → 扫描生成数据目录 → 沉淀治理资产 → 配置权限 → 可信问数
   ↓              ↓                    ↓               ↓            ↓
MySQL/PG/CK   表/字段/画像      术语·指标·语义·质量   角色·授权·范围   SQL+图表+解释
                                    ↑                                    │
                                    └────────── 治理上下文注入 ───────────┘
```

---

## 1. 快速开始

```bash
npm install
npm run db:seed        # 生成演示业务库 + 平台数据 + 演示账号
npm run dev            # http://localhost:3000
```

### 演示账号

| 角色 | 账号 | 密码 | 能看到什么 |
| --- | --- | --- | --- |
| 超级管理员 | `admin@abi.local` | `admin123` | 全部权限，全量数据 |
| 数据分析师 | `analyst@abi.local` | `analyst123` | 治理资产维护 + 问数（敏感列遮蔽） |
| 华东业务员 | `east@abi.local` | `east123` | 只能看到授权客户的订单（行级过滤） |
| 只读访客 | `viewer@abi.local` | `viewer123` | 无数据授权，目录为空 |

### 配置大模型（问数必需）

任选其一：

1. 登录管理员 → **模型管理 → 新增模型**，选择预设（DeepSeek / 通义千问 / Kimi / 智谱 / OpenAI / vLLM），
   填入 API Key，点「测试」。
2. 或者用环境变量：

```bash
export ABI_LLM_BASE_URL=https://api.deepseek.com/v1
export ABI_LLM_API_KEY=sk-xxx
export ABI_LLM_MODEL=deepseek-chat
# 生产环境务必设置，用于加密数据源密码与 API Key
export ABI_SECRET='一段足够长的随机字符串'
```

推荐使用支持 JSON 输出的模型，问数结果解析更稳定。

### 常用命令

```bash
npm run dev        # 开发模式
npm run build      # 生产构建
npm start          # 生产运行
npm run setup      # 首次初始化（幂等：库已存在时不会改动任何配置）
npm run db:workspace  # 初始化多步分析的结果工作区（PG 库 + 双账号，见下）
npm run db:reset   # ⚠ 推倒重来：删除 data/abi.db 与 data/demo.db 后重建演示环境
npm test           # 核心安全逻辑单元测试（SQL 闸门 / 行列权限 / 授权匹配）
npm run typecheck  # 类型检查
```

### 数据持久化

所有配置（数据源、权限、目录、术语、指标、质量规则、问数记录）都持久化在 `data/abi.db`（SQLite），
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
- `read_query_result` 的翻页也读这张表（不再受进程内缓存的 1 小时 / 30 条限制）。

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

`execute_sql` 单次只返回 1000 行（给模型看的窗口）。用户要「导出 / 下载 / 全部明细」时：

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

---

## 2. 功能地图

### 2.1 数据接入（多数据源）

| 数据源 | 说明 |
| --- | --- |
| **MySQL / MariaDB** | 连接池、information_schema 扫描 |
| **PostgreSQL / Greenplum** | 只读事务执行、注释与主键解析 |
| **ClickHouse** | HTTP 接口，`readonly=1` + 执行超时 + 结果行数上限 |
| **SQLite** | 文件直连，适合本地与单机业务库 |

接入后一键扫描：自动建目录、识别敏感字段（手机号/身份证/邮箱/金额…）、推断语义类型（维度/度量/时间/标识）、
按表名注释归类业务域；可选「扫描并画像」采样补充空值率、基数、样例值。源端删除的表标记 missing 而不是物理删除，
治理资产（指标、术语绑定）不会随之丢失。

> 新增数据源类型只需实现 `Driver` 接口（`test` / `introspect` / `execute`）并注册到
> [`src/server/connectors/index.ts`](src/server/connectors/index.ts)。

### 2.2 数据治理

- **数据目录**：表/字段搜索、业务域与认证状态筛选、中文名与业务描述、敏感级别、字段画像、样例预览（自动脱敏）
- **业务术语**：术语 + 别名 + 定义 + 绑定表字段，问数时以「必须按此理解」注入
- **指标中心**：聚合口径（SUM/COUNT/AVG/自定义表达式）+ 附加过滤 + 单位格式 + 认证状态；可从语义层数值字段智能推荐
- **语义层**：同义词映射；**纳入问数召回**是表详情里的一个独立开关——
  开启即被问数检索到、可作为关联端点，不要求先配时间维度或指标（数据授权仍在其之上兜底）
- **关联关系**：在表详情右侧维护，定义跨表 JOIN 路径（左表=多端 → 右表=一端）。
  **支持复合键**：两端各选多列，按下标配对，生成 `a.x = b.y AND a.z = b.w`。
  源库已声明物理外键时，**扫描会自动同步成关联关系**（MySQL / PostgreSQL / SQLite 支持，
  复合外键整体同步；ClickHouse 无外键约束）；外键同步来的关系可停用或删除，删除后不会被下次扫描加回。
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

### 2.3 智能问数

先分流再问数。每次提问先判断意图，**判不准一律按数据问题处理**（误判成闲聊会让用户查不到数，
误判成数据最多多一次澄清）：

- **闲聊**（打招呼、感谢、问我是谁）→ 模型直接简短回复，不生成 SQL
- **平台问题**（能查什么、有哪些指标、我的权限范围）→ 只读治理元数据如实回答，不碰行数据
- **数据问题** → 走下面完整的 8 步链路

一条数据问题走完 8 步，每一步的产物都回显给用户：

1. **数据授权**：解析当前用户可见表集合（deny 优先）
2. **治理上下文检索**：中文二元组切分 + 权重打分，召回指标 / 术语 / 同义词 / 表 / 字段 / 关联
3. **意图分流**：结合召回到的表 / 指标判断这是闲聊、平台问题还是数据问题
4. **Prompt 构建**：只下发召回子集（而非整库 DDL），附方言语法要点与指标口径
5. **模型生成**：结构化 JSON —— SQL + 图表类型 + 结论式标题 + 口径解释
6. **SQL 闸门**：单条 SELECT、禁 DDL/DML 关键字、表级白名单、禁系统库、自动 LIMIT
7. **权限改写与默认筛选**：行级 WHERE 注入（自动带表别名）、表级默认筛选强制补齐、列级遮蔽/禁止
8. **执行与审计**：只读执行，记录 SQL、耗时、tokens、命中的治理资产

闲聊与平台问题的运行记录以 `reply` 状态落库：审计里可查，但不计入问数成功率与失败数。

结果卡片展示：结论标题、治理上下文徽标（用了哪些指标/术语/表）、权限生效说明、图表/数据表/SQL 三个视图、CSV 导出。

### 2.4 权限管理（三层模型）

```
① 角色权限   18 项细粒度功能权限，多角色取并集，管理员全量
      ↓
② 数据集授权  角色/用户 × 数据源 × 表模式，allow / deny（deny 优先）
      ↓
③ 数据范围    行级过滤（如只能看华东数据） + 列级保护（遮蔽/禁止），可复用
```

- 未授权任何表 → 该用户看不到该数据源（最小权限默认）
- 数据范围可挂在授权上，也可作为数据源的「默认范围」（对所有访问者生效）
- 所有治理与权限变更写入**审计日志**；每次问数写入**问数记录**（问题、SQL、上下文、耗时、拦截原因）

---

## 3. 技术架构

```
Next.js 16 (App Router) + React 19 + TypeScript
├── UI          Tailwind CSS 4 · lucide-react · Recharts
├── 服务端       Server Components / Route Handlers
│   ├── 认证     HMAC-SHA256 签名 Cookie · scrypt 密码哈希
│   ├── 权限     RBAC + 数据集授权 + 行列级数据范围
│   ├── 连接器   ClickHouse / MySQL / PostgreSQL / SQLite（池化）
│   ├── 治理     扫描 · 画像 · 分类 · 质量执行器
│   └── 问数     检索 → 分流 → Prompt → LLM → 闸门 → 改写 → 执行
└── 存储         SQLite (libSQL) + Drizzle ORM；业务数据始终留在源库
```

### 目录结构

```
src/
├── app/
│   ├── (console)/            工作台页面（布局含侧边导航）
│   │   ├── page.tsx          总览
│   │   ├── chat/             智能问数（会话式，走 Agent + MCP 工具）
│   │   ├── sources/          数据源与扫描
│   │   ├── metadata/         数据目录 + 表详情
│   │   ├── glossary/         业务术语
│   │   ├── metrics/          指标中心
│   │   ├── quality/          数据质量
│   │   ├── tags/             字段标签
│   │   ├── history/          问数记录
│   │   └── admin/            用户与角色 / 模型管理 / 审计与系统
│   ├── api/                  REST 接口（统一错误处理 + 权限校验）
│   └── login/
├── components/               设计系统组件（卡片、徽标、弹窗、下拉、Toast…）
└── server/
    ├── auth.ts               Session / 权限判定
    ├── crypto.ts             AES-256-GCM 加密、scrypt 哈希
    ├── validation.ts         Zod 校验 + 权限清单
    ├── connectors/           数据源 Driver 抽象与连接池
    ├── db/                   Drizzle schema + DDL
    ├── govern/               扫描、画像与分类、质量执行、结构化条件、表级默认筛选
    ├── policy/               数据范围与默认筛选的 SQL 改写、数据集授权
    ├── agent/                Agent 运行时（系统提示词、轮次、SSE 任务流）
    ├── tools/                10 个 MCP 工具（注册表 / 上下文 / 权限判定）
    ├── mcp/                  MCP Server（JSON-RPC）+ Bearer 鉴权
    ├── sql/                  SQL 闸门、方言修复、库名限定、错误重试
    ├── graph/                关联寻路引擎（多跳路由 / 桥接表 / fanout 检测）
    ├── search/               中文分词与词表匹配
    └── llm/                  OpenAI 兼容客户端
scripts/
├── seed.ts                   演示数据初始化
├── mcp-stdio.ts              MCP stdio 传输（本地命令行集成）
├── test.ts                   安全逻辑单测（SQL 闸门 / 行级过滤 / 授权 / 分词）
├── test-tools.ts             工具注册表与安全管线
└── test-default-filter.ts    表级默认筛选单测（条件校验 / SQL 改写）
design-system/abi/MASTER.md   设计系统（颜色、字体、组件规范）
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
| GET/POST | `/api/semantic` | 纳入问数召回、同义词 |
| GET/POST | `/api/semantic/relations` | 表关联关系（新建/改基数/启停/删除/按命名推荐/同步源库外键） |
| GET/POST/PATCH | `/api/field-assets` | 字段标签与别名 |
| GET/POST/PATCH/DELETE | `/api/glossary` · `/api/metrics` | 术语与指标 |
| GET/POST/PATCH/DELETE | `/api/quality` | 质量规则与执行 |
| GET | `/api/lookup` | 联想（表 / 列 / 指标） |
| GET/POST/PATCH/DELETE | `/api/admin/users` | 用户 / 角色 / 授权 / 数据范围 |
| GET/POST/PATCH/DELETE | `/api/admin/models` | 模型配置（含测试） |
| GET/PUT | `/api/admin/settings` | 系统设置 |
| GET/POST/DELETE | `/api/tokens` | 个人访问令牌（供 MCP 客户端使用） |
| GET/POST/PATCH/DELETE | `/api/conversations` | 会话管理 |
| **POST** | **`/api/conversations/turn`** | **智能问数（SSE 流式返回步骤与结果卡片）** |
| **POST** | **`/api/mcp`** | **MCP 端点（外部 Agent 接入，Bearer token 鉴权）** |

---

## 4. 安全设计

| 风险 | 措施 |
| --- | --- |
| SQL 注入 / 越权 | 只允许单条 SELECT；禁关键字；模型生成的表必须在用户可见白名单内；系统库一律拒绝 |
| 全表扫描拖垮源库 | 自动追加 `LIMIT`；执行超时；ClickHouse `readonly=1` 与 `max_result_rows` |
| 敏感数据泄露 | AES-256-GCM 加密连接密码与 API Key；接口只回传掩码；列级遮蔽作用于结果与预览 |
| 越权看数据 | 行级过滤注入到最终 SQL；未授权表不进入检索与提示词 |
| 治理条件被绕过 | 表级默认筛选只接受结构化条件（禁止自由 SQL），在 prompt、宽表下推、执行前改写三处同时生效，任一被绕过都仍有兜底 |
| 追溯 | 治理与权限变更进审计日志；每次问数记录问题、SQL、命中的上下文、耗时与拦截原因 |
| 口令 | scrypt 加盐哈希；Session 为 HMAC 签名 Cookie（HttpOnly / SameSite=Lax） |

> 首次部署请务必设置 `ABI_SECRET`。未设置时使用开发默认密钥（「审计与系统」页会标红提醒）。

---

## 5. 验证

```bash
npm test        # SQL 闸门、行级过滤、列级遮蔽、授权匹配、检索分词、默认筛选改写与宽表下推
```

演示环境可直接对比不同角色的同一问题：
以 `admin@abi.local` 与 `east@abi.local` 分别问「按大区统计销售额」，可看到后者 SQL 中多出
`AND o.customer_id IN (...)` 且数值更小；问「客户的邮箱和电话」则两边的结果列均为 `******`。

---

## 6. 后续可扩展方向

- 数据源：Doris / StarRocks / Hive / Trino / 达梦 / OceanBase（复用 Driver 接口）
- 治理：血缘图谱、数据资产评价、变更影响分析、大模型辅助生成术语与指标
- 问数：多轮澄清追问、SQL 自动修错重试、查询结果缓存与预聚合、洞察（自动归因/异常检测）
- 部署：把 SQLite 换成 PostgreSQL（仅需替换 Drizzle driver）+ Docker Compose 一键部署

---

## 7. 许可证

内部项目，未开源。
