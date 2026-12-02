# 多步分析：中间结果引用（saveAs / abi://）与有界导出

> **分支**：`cleanup/agent-mcp-legacy`
> **状态**：方案稿，待确认后实施
> **日期**：2026-12-01
> **前序**：
> - `docs/mcp-tools-design.md` §3 T8 / T9（`execute_sql` 是唯一执行网关、`read_query_result` 只读）
> - `docs/mcp-branch-roadmap.md`（本方案的 §7 与 X1 / T8-P0 重叠，实施时以本文为准）
> **定位**：补齐「先算 A，再基于 A 算 B」这一类分析场景。

---

## 0. 要解决的问题

当前 9 个工具能表达的最复杂形状是**两表 JOIN**。多步分析卡在三个点上：

| # | 问题 | 现状证据 |
| --- | --- | --- |
| 1 | **中间结果没有名字**：`execute_sql` 只产 `runId`，而 `runId` 在 SQL 里没有语法位置，B 无法指向 A 的结果 | `execute-sql.ts` 的 `runId` 只被 `saveRun` / `read_query_result` 使用 |
| 2 | **中间结果只能进模型上下文**：除了 `read_query_result` 分页拉取，没有别的消费方式 | 大结果集必然撑爆上下文 |
| 3 | **agent 无法在本地用代码处理数据**：没有导出通道 | 复杂计算（pandas / numpy）无处下手 |

> 说明：问题 3 曾被认为需要「开放持久层查询」才能解决，**该方案已否决**（见 §6）。

---

## 1. 设计原则

1. **数据与上下文分离**：中间数据在平台侧流转，MCP 消息通道只传「名字」和「少量样本」。
2. **治理在结果产生时生效，不在消费时生效**：中间结果集在 `saveAs` 那一刻已经过
   guard → 行级 → 列级 → 默认筛选，后续引用**不需要二次权限计算**，也不存在绕过面。
3. **持久层是平台内部实现，绝不暴露给 MCP**：agent 只发 SQL 文本，取数发生在服务端进程内。
4. **引用优先于导出**：能在引用通道完成的，不走导出。

---

## 2. 整体形态

```
execute_sql(saveAs="step1")          → 中间结果入库（平台侧持久层）
   │
   ├─ 引用：SELECT ... FROM abi://step1        → 平台内部取数，数据不进上下文
   │
   └─ 导出：export_result(runId="step1")       → 签名 URL，agent 本地用代码处理
```

**默认走引用**，**需要本地写代码时才走导出**。这条规则要写进 MCP `instructions`（见 §8）。

---

## 3. `saveAs`：让中间结果获得名字

### 3.1 工具签名变更

```ts
// execute_sql 新增可选参数
saveAs?: string   // 例如 "step1_channel_gmv"，会话内唯一
```

命名约束（Zod 校验）：

- 正则 `^[a-z][a-z0-9_]{0,63}$`
- 不得与「已授权的物理表名」冲突（否则 `abi://` 引用会有歧义）

### 3.2 返回变更

`ExecuteSqlOutput` 增加：

```ts
savedAs?: {
  name: string;
  columns: { name: string; type: string }[];  // 供 B 引用时知道能取哪些列
  rows: number;                                // 总行数
  expiresAt: number;                           // 到期时间戳
};
```

**注意**：`saveAs` 成功后返回给模型的仍然是「schema + 前 `INLINE_ROWS` 行」，**不是全量**。
全量在持久层，只有 `abi://` 引用或 `export_result` 才能拿到。

### 3.3 列语义信息要一起存

这是容易被忽略、但直接决定第二步能不能写对的地方：

`saveAs` 时把每列的**语义类型**（来自 `columns.role` / `semantic_type`）一并存入元数据：
`metric` / `dimension` / `none`。否则 B 只能凭列名猜。

派生字段（指标）展开后的列，`role` 记为 `metric`，并在元数据里带上指标名，便于审计归因。

---

## 4. `abi://`：引用语法

### 4.1 语法

```
abi://<name>            → 当前作用域内的命名结果集
```

只允许出现在 **FROM / JOIN** 位置，不支持作为函数参数或子查询外的其他位置。

### 4.2 解析时机：guard 之前，改写为派生表

在 `execute-sql.ts` 的现有管线中插入**步骤 ②.5**：

```
① sql-fixup（中文标识符引号修复）
② schema 限定（裸表名 → schema.table）
②.5 abi:// 展开  ← 新增
③ guard（DDL/DML 拦截 + 表级权限 + blockedColumns + 系统库 + 自动 LIMIT）
④ 行级 scope rewrite
⑤ 列级 mask
⑥ 默认筛选注入
⑦ 执行
```

**为什么放在 ②.5**：

- 放在 ③ 之前，`abi://` 展开后的真实表名仍然要过 guard 的表级校验 → **治理语义完全不变**。
- 放在 ② 之后，此时裸表名已经补全 schema，展开时不会与物理表名混淆。
- 放在 ④⑤ 之前，行级 / 列级改写会照常作用在展开后的查询上（虽然结果集本身已脱敏，但扩展 JOIN 时仍需要）。

### 4.3 展开方式（路径 2：本地物化 + CTE）

读取持久层中的结果集，按 `columns` 构造**内联的 `VALUES` / `UNION ALL SELECT` CTE**：

```sql
-- agent 写的
SELECT channel, sum(total) FROM abi://step1 GROUP BY channel

-- 展开后
WITH "abi__step1" AS (
  SELECT 'channelA' AS "channel", 1234.5 AS "total"
  UNION ALL SELECT 'channelB', 5678.9
)
SELECT channel, sum(total) FROM "abi__step1" GROUP BY channel
```

选这条路而不是在源库建临时表的原因（**关键约束**）：

> `getDriver()` 按数据源复用池化连接（`src/server/connectors/pool.ts:40`），**没有会话概念**。
> 任何依赖 `CREATE TEMPORARY TABLE` 的方案（其生命周期绑定单条连接）在本架构上都不可行。

### 4.4 边界与上限

| 项 | 取值 | 说明 |
| --- | --- | --- |
| 单结果集最大物化行数 | 5,000 | 超限时 `saveAs` 直接失败并提示先聚合 |
| 单结果集最大列数 | 200 | 防御性上限 |
| CTE 展开后 SQL 长度 | 1 MB | 超限回退到「建议改用 `export_result`」 |

超过物化上限时的报错必须**可执行**：

```
saveAs 失败：结果集 120,867 行超过上限 5,000。
建议：先用 GROUP BY 聚合到可物化规模，或用 export_result 导出到本地处理。
```

### 4.5 引用失败必须给出因果，不能落入 FIXABLE

`abi://` 引用失败时，**绝不能**走 `doesn't exist` → FIXABLE 那条路
（那是当前 `sql-retry.ts` 的地雷，会让 agent 反复重试同一条错 SQL）。

新增错误码：

```ts
// context.ts ToolErrorCode 增加
| "step_ref_missing"   // abi:// 名字不存在或不属于当前作用域
| "step_ref_expired"   // 已过期
| "step_ref_too_large" // 超过物化上限
```

三者都必须是 **UNFIXABLE**（改 SQL 写法无意义），并在 `suggestions` 里给出明确动作。

---

## 5. 作用域：MCP 无会话时怎么认「同一次分析」

### 5.1 事实前提

- MCP 层**未实现 `Mcp-Session-Id`**（`/api/mcp` 每次 `tools/call` 独立）
- 工具上下文里没有 `conversationId`（内置 Agent 有，MCP 侧为 `null`）

因此 `saveAs` 的名字**不能靠会话隔离**。

### 5.2 采用方案 A：凭证 + TTL

作用域 = **同一个用户 + 同一个凭证（PAT / 会话）+ 未过期**。

```ts
type SavedResult = {
  name: string;
  userId: string;
  credentialKey: string;  // pat:<patLast4> 或 session:<tokenHash 前缀>
  datasourceId: string;
  columns: { name: string; type: string; role: "metric" | "dimension" | "none" }[];
  rows: Record<string, unknown>[];
  createdAt: number;
  expiresAt: number;
  savedFromRunId: string;
};
```

解析规则：

- `abi://step1` 只解析**同一 `userId` + 同一 `credentialKey` + 未过期**的结果集
- 不匹配一律返回 `step_ref_missing`（与现有 `getRun` 的「不区分不存在与越权」口径一致，避免探测）

TTL 取值：**30 分钟**。理由：外部 agent 一次分析是秒级到分钟级的连续调用，30 分钟覆盖充足；
比 `read_query_result` 的 1 小时短，因为中间结果占用的是持久层空间，而不是进程内存。

### 5.3 并发冲突

同一 PAT 并发跑两套分析时，`step1` 会互相覆盖。缓解：

- 文档 + `instructions` 建议名字带任务前缀（`step1_channel_gmv`）
- 每次 `saveAs` 返回 `savedAs.name`，agent 应以返回值为准
- 已知限制，写进 README；不做自动命名（会把复杂度推给 agent，且破坏可读性）

### 5.4 未来可叠加：显式会话（方案 B）

若后续需要真正的长流程隔离，可要求 agent 传 `conversationId`，
或要求 `abi://<namespace>/<name>`。**不是前置项**，仅在方案 A 不够用时再做。

---

## 6. `export_result`：有界导出（已决策简化版）

### 6.1 工具签名

```ts
export_result({
  runId: string,              // 或 saveAs 的名字
  format: "csv" | "json",
  maxRows?: number,           // 默认 50000，上限 50000
})
→ {
  url: string,                // 带签名的临时下载链接
  rows: number,
  columns: { name: string; type: string }[],
  truncated: boolean,         // 超限时为 true
  expiresAt: string,
}
```

### 6.2 已确认的决策（本轮结论）

| 项 | 决策 | 理由 |
| --- | --- | --- |
| **是否需要独立权限点** | **不需要**，`ask:use` 即可 | token 已被授权这批数据，导出不构成新的机密性边界 |
| **mask 列出现在导出里** | 保持 `'******'` | 不特殊处理；agent 能看到「有值但受限」是正确信息 |
| **mask 字段可被逐位推断** | **接受，不做额外防护** | 内网 + 可信 agent 场景；脱敏是降低敏感度，不是密码学边界。记为已知限制 |
| **行数上限** | 保留（50,000） | **理由不是安全，是性能**：防止把大结果集拖进上下文 |
| **签名 URL 而非带 Bearer 请求** | 保留 | agent 执行的代码（沙箱 / Jupyter / 外部脚本）往往带不上 MCP 的 Authorization 头 |
| **导出审计** | 保留，一条 `export` 事件 | 理由不是防 agent，是「事后能回答谁导了哪个数据源的多少行」 |

> **决策依据记录**：用户立场是「既然已经给 token 授权了这些数据，他就可以导出这些数据去做任何事情」。
> 因此本节**删除了**原方案中的独立权限点建议，并把「差分校验失效」明确记为**接受**的风险，
> 而不是靠导出侧限制来缓解。若后续合规要求变化，应在 `execute_sql` 侧加查询限流，而非回收导出能力。

### 6.3 实现要点

- URL 形如 `/api/exports/<signed-token>`，HMAC 签名（复用 `crypto.ts`），过期 10 分钟
- 签名载荷：`runId + userId + expiresAt`，下载时重新校验 `getRun` 归属
- `truncated: true` 时工具描述必须提示 agent「结果被截断，请先聚合再导出」，
  否则 agent 会基于不完整数据下结论

---

## 7. 与现有代码的关系

### 7.1 `result-cache.ts` 的迁移

当前是**进程内 Map**（`MAX_RUNS = 30`、TTL 1 小时）。`saveAs` 需要跨请求、跨实例存活，
因此必须升级为持久层。

| 阶段 | 存储 | 适用 |
| --- | --- | --- |
| 一期 | SQLite 表 `saved_results`（与 `abi.db` 同库或独立库） | 单实例部署 |
| 二期 | PostgreSQL / 对象存储 | 多实例部署 |

**注意**：`read_query_result` 的翻页语义依赖 `result-cache`，两者迁移要一起做。

新增表（SQLite / PG 通用）：

```sql
CREATE TABLE saved_results (
  name           TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  datasource_id  TEXT NOT NULL,
  columns        TEXT NOT NULL,  -- JSON
  rows           TEXT NOT NULL,  -- JSON
  run_id         TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX idx_saved_results_scope ON saved_results(user_id, credential_key, expires_at);
```

清理：定时任务（或 lazy 删除）按 `expires_at` 回收；单实例部署在启动时清理一次。

### 7.2 与 roadmap 的关系

本方案与 `docs/mcp-branch-roadmap.md` 有两处重叠，实施时：

- **X1（驱动不遵守 `maxRows`）** 必须先修，否则 `saveAs` 物化上限形同虚设
- **T8-P0（`attempt` 恒为 0）** 会放大 `abi://` 引用失败的危害，应一并修
  并把 §4.5 的新错误码接入 `shouldRetryExecution` 的 **UNFIXABLE** 分支

---

## 8. Agent 使用规则（写进 `instructions`）

```
多步分析的两种方式：

1) 引用（默认）：execute_sql 加 saveAs 给中间结果命名，
   下一步用 FROM abi://<name> 引用。中间数据不进你的上下文。
   - 中间结果 ≤ 100 行：可以直接 read_query_result 读出，自行计算
   - 中间结果 > 100 行：必须用 saveAs + abi://，不要把所有数据读进上下文

2) 导出（需要写代码时）：export_result 拿签名 URL，
   在你的运行环境里用 pandas / numpy 等处理。
   - 仅在需要本地计算、画图、或做引用通道表达不了的运算时使用
   - truncated=true 说明结果不完整，先聚合再导
```

---

## 9. 验收标准

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | A 聚合出 50 行 → `saveAs` → B 引用 | B 返回正确结果，上下文只含 B 的结果 |
| 2 | A 产出 120,867 行 → `saveAs` | 失败，报错含「先聚合」建议，`step_ref_too_large` |
| 3 | 引用不存在的 `abi://xxx` | `step_ref_missing` + UNFIXABLE，**不触发重试** |
| 4 | 引用自己无权访问的物理表（非 `abi://`） | 照旧 `guard_blocked`（治理语义未变） |
| 5 | 用户 A 用 `abi://step1` 引用用户 B 的结果 | `step_ref_missing`（不泄露存在性） |
| 6 | `saveAs` 名与已授权物理表名冲突 | `invalid_input` |
| 7 | 引用过期结果 | `step_ref_expired` + 提示重新执行上一步 |
| 8 | `export_result` 导出 12 万行 | `truncated: true`，URL 可用，行数=50,000 |
| 9 | 导出后审计 | `export` 事件含 runId / 行数 / 列数 / 凭证 |
| 10 | 指标（派生字段）出现在 `saveAs` 结果里 | `columns[].role = "metric"` |

---

## 10. 实施顺序

```
0. X1 驱动 maxRows 硬上界（前置，roadmap 已有）
1. saved_results 表 + 持久层读写（替换 result-cache 的进程内 Map）
2. execute_sql 加 saveAs
3. abi:// 展开（步骤 ②.5）+ 三个新错误码 + 接入 retry 分类
4. instructions 更新（§8）
5. export_result + 签名 URL 下载端点 + 审计
6. 验收用例 1–10
```

每步一个提交，可独立回退。

---

## 11. 已知限制（明确接受）

1. **差分校验失效**：被 mask 的字段可被逐位推断。**已确认接受**（§6.2）。
2. **同 PAT 并发覆盖**：同一 token 并发跑多套分析时 `saveAs` 会互相覆盖，靠命名约定规避。
3. **物化上限 5,000 行**：超大中间结果无法走引用通道，只能导出到本地。
4. **单实例限制**：一期 SQLite 持久层不支持多实例部署。
