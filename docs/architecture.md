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
│   ├── Agent    Pi SDK 工具循环 · 会话/轮次 · SSE 流 · ask_user
│   └── 执行     检索召回 → 工具调用 → SQL 闸门 → 权限改写 → 只读执行 → 落盘
└── 存储         SQLite (libSQL) + Drizzle ORM；业务数据始终留在源库
```

工具定义只在一处：`server/tools/` 里的 `ToolDef`。MCP（`server/mcp`）与内置 Agent（`server/agent/pi-tools.ts`）
都从 `ALL_TOOLS` 取同一份实现，不会出现「MCP 能用的工具 Agent 用不了」。

---

## 2. 目录结构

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
│   │   ├── metrics/          业务口径（business_definitions + 输入绑定）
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
    ├── govern/               扫描、画像与分类、质量执行、结构化条件、表级默认筛选、业务粒度、字段标签、业务口径
    ├── fields/               字段实体：扫描同步与读取（只有原生字段；业务语义见 govern/business-definitions.ts）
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
├── test-*.ts                 25 组单元测试（见 docs/usage.md §5）
design-system/abi/MASTER.md   设计系统（颜色、字体、组件规范）
docs/                         设计文档（多步分析、字段实体、检索召回、MCP 工具、宽表 IR…）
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
| GET/POST | `/api/semantic` | 纳入问数召回、同义词 |
| GET/POST | `/api/semantic/relations` | 表关联关系（新建/改基数/启停/删除/按命名推荐/同步源库外键） |
| GET/POST/PATCH | `/api/field-assets` | 字段标签与别名 |
| GET | `/api/fields` | 字段只读视图（按表读字段；字段治理属性走 `/api/field-assets`） |
| GET/POST/PATCH/PUT/DELETE | `/api/business-definitions` | 业务口径：名称 / 定义文本 / 原生字段输入绑定 / 启停与状态 / 字段选择器 |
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
