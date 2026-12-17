# 技术架构

> 给需要判断「能不能接进我们现有栈」的读者：
> 技术选型、代码组织、接口清单。产品能力见 [overview.md](overview.md)。

---

## 1. 技术架构

```
Next.js 16 (App Router) + React 19 + TypeScript
├── UI          Tailwind CSS 4 · lucide-react · Recharts
├── 服务端       Server Components / Route Handlers
│   ├── 认证     HMAC-SHA256 签名 Cookie · scrypt 密码哈希 · 个人访问令牌
│   ├── 权限     RBAC + 数据集授权 + 行列级数据范围
│   ├── 连接器   ClickHouse / MySQL / PostgreSQL / SQLite（池化）
│   ├── 治理     扫描 · 画像 · 字段实体 · 标签 · 质量执行器
│   ├── Agent    app 控制面 · 沙箱内 Pi RPC worker · 会话/轮次 · SSE 流 · ask_user 桥接
│   ├── 执行     检索召回 → 工具调用 → SQL 闸门 → 权限改写 → 只读执行 → 落盘
│   └── 沙箱     会话级 Pi worker + Python 分析 / 报表 → 隔离容器（独立 sandbox 服务）→ 产物
└── 存储         PostgreSQL（平台元数据库 + 独立结果工作区 database）+ Drizzle ORM；业务数据始终留在源库
```

工具定义只在一处：`server/tools/` 里的 `ToolDef`。公开 MCP（`server/mcp`）与内置 Agent 的
内部 MCP profile（`/api/agent/mcp`）都从 `ALL_TOOLS` 取同一份实现，不会出现「MCP 能用的工具
Agent 用不了」；内部 profile 另加数据/产物桥与治理工具。

内置 Agent 默认运行在沙箱里的 Pi CLI RPC worker 中，平台工具通过内部 `/api/agent/mcp` 接回 app；
公开 `/api/mcp` 不变。内部工具包括数据 / 产物桥（`sandbox_load_data` / `sandbox_publish_artifact`）与治理工具；
`ask_user` 由沙箱镜像里的 Pi 扩展提供，通过 RPC `extension_ui_request` 桥回现有问题卡。
旧的 app 内 Pi SDK 运行时与 `sandbox_run_python` 平台工具已经删除。代码执行、鉴权、LLM 代理与隔离边界见
[sandbox.md](sandbox.md)。

---

## 2. 目录结构

```
src/
├── app/
│   ├── (console)/            工作台页面（侧边导航见 components/layout/app-shell.tsx）
│   │   ├── page.tsx          总览
│   │   ├── chat/             智能问数 / 治理模式（会话式：对话流 + 轨迹视图 + 资产面板）
│   │   ├── history/          问数记录
│   │   ├── sources/          数据源与扫描（+ [id] 表列表）
│   │   ├── metadata/         元数据配置（表详情 / 字段配置）
│   │   │   └── recall/       检索召回调试（直接调 search_assets 工具本体）
│   │   ├── tags/             标签管理（字段标签词表）
│   │   ├── domains/          业务域管理（表级归属 + 数据源默认域）
│   │   ├── metrics/          业务口径（business_definitions + 输入绑定）
│   │   ├── admin/            用户与角色 / 模型管理 / 系统设置 / 审计日志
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
    ├── govern/               扫描、画像与分类、结构化条件、表级默认筛选、业务粒度、字段标签、业务域、业务口径
    ├── fields/               字段实体：扫描同步与读取（只有原生字段；业务语义见 govern/business-definitions.ts）
    ├── policy/               数据范围与默认筛选的 SQL 改写、数据集授权
    ├── agent/                Agent 控制面（系统提示词、Pi worker runner、事件映射、轮次登记、SSE、ask_user）
    ├── artifacts/            Agent 产物（MIME / 预览判定 / 落库）
    ├── sandbox/              沙箱客户端、会话登记、agent config / RPC、查询结果 → 沙箱 CSV
    ├── tools/                8 个 MCP 工具（注册表 / 上下文 / 权限判定）
    ├── mcp/                  MCP Server（JSON-RPC）+ Bearer 鉴权
    ├── workspace/            结果工作区（PG 连接池、结果落盘与读页、GC）
    ├── export/               CSV 流式导出
    ├── sql/                  SQL 闸门、方言修复、库名限定、错误重试
    ├── search/               中文分词与词表匹配
    └── llm/                  OpenAI 兼容客户端
sandbox/                      独立沙箱服务（FastAPI + Docker SDK）+ child 镜像（Node / Pi / Python）
scripts/
├── create-admin.ts           创建 / 重置平台管理员
├── mcp-stdio.ts              MCP stdio 传输（本地命令行集成）
├── test-*.ts                 单元测试（见 docs/usage.md §5）
design-system/abi/MASTER.md   设计系统（颜色、字体、组件规范）
docs/                         README 引用的项目文档（INDEX / overview / architecture / usage）
```

---

## 3. API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` · `/api/auth/logout` | 登录 / 退出 |
| GET/POST/PATCH/DELETE | `/api/datasources` | 数据源管理（含连接测试） |
| GET/POST/DELETE | `/api/datasources/libraries` | 库（schema）浏览 |
| POST | `/api/datasources/test` | 新增前连通性测试 |
| POST | `/api/scan` | 扫描元数据（可画像） |
| GET/PATCH/PUT | `/api/catalog` · `/api/catalog/[id]` | 目录查询、表/字段治理信息维护（含表级默认筛选 `defaultFilter`、业务粒度键 `grain` 与补充说明 `grainNote`；筛选的字段须存在且启用，写入进审计） |
| GET | `/api/recall` | 检索召回调试（直接调用 `search_assets` 工具本体） |
| GET/POST | `/api/semantic` | 纳入问数召回开关 |
| GET/POST | `/api/semantic/relations` | 表关联关系（新建/改基数/启停/删除/按命名推荐/同步源库外键） |
| GET/POST/PATCH | `/api/field-assets` | 字段标签与别名 |
| GET | `/api/fields` | 字段只读视图（按表读字段；字段治理属性走 `/api/field-assets`） |
| GET/POST/PATCH/PUT/DELETE | `/api/business-definitions` | 业务口径：名称 / 定义文本 / 原生字段输入绑定 / 启停与状态 / 字段选择器 |
| GET | `/api/lookup` | 联想（表 / 列） |
| GET/POST/PATCH/DELETE | `/api/admin/users` | 用户 / 角色 / 授权 / 数据范围 |
| GET/POST | `/api/domains` | 业务域：创建 / 更新 / 删除 / 给表归域 / 设置数据源默认域 |
| GET/POST/PATCH/DELETE | `/api/admin/models` | 模型配置（含测试） |
| GET/PUT | `/api/admin/settings` | 系统设置 |
| GET/POST/DELETE | `/api/tokens` | 个人访问令牌（供 MCP 客户端使用） |
| GET/POST/PATCH/DELETE | `/api/conversations` | 会话管理（含轮次回放） |
| **GET** | **`/api/artifacts/[id]`** | **沙箱产物下载 / 内联预览（`?inline=1`，归属校验 + CSP）** |
| GET | `/api/conversations/assets` | 会话产出的结果资产（按轮次归属） |
| GET | `/api/conversations/turn?conversationId=` | 查询会话里是否有正在执行 / 等待回答的轮次（刷新后重连用） |
| **POST** | **`/api/conversations/turn`** | **智能问数（SSE：`turn_start` → `step`/`trace`/`text` → `done`）** |
| POST | `/api/conversations/turn/answer` | 回答 `ask_user` 的问题并继续同一轮（SSE） |
| GET | `/api/query-runs/[runId]` | 结果集翻页（归属校验 + 行级权限） |
| GET | `/api/query-runs/[runId]/export` · `/export/preview` | 流式 CSV 导出 / 下载前提示 |
| POST | `/api/cron/gc` | 结果工作区过期表清理（需 `settings:write`） |
| **POST** | **`/api/mcp`** | **MCP 端点（外部 Agent 接入，Bearer token 鉴权）** |
| POST/GET | `/api/agent/mcp` | 内部 Agent MCP profile（会话级 agent token + 当前轮次门禁） |
| POST | `/api/agent/llm/[...path]` | 内部 LLM 代理（Pi worker 使用；平台 Key 不下发沙箱） |

---
