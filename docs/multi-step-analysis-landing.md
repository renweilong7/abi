# 多步分析 · 落地改造方案（PG 结果表 + `abi://` 引用）

> **分支**：`refactor/mcp-tools-hardening`（工作区有未提交改动，本文基于当前工作区）
> **状态**：**已实施**（2026-12-02，步骤 0–10 全部落地，每步一个提交）
> **日期**：2026-12-02
> **替代关系**：
> - `docs/multi-step-analysis-design.md`（下称「原方案」）的 §3 / §4 / §5 / §7 由本文替代；
>   其中 `export_result`（§6）**继续有效**，与本文不冲突。
> - `docs/mcp-branch-roadmap.md` 的 4.8 / 4.9 结果链路部分由本文覆盖。
> **输入**：用户提交的「数据库与隔离架构（Postgres）」设计稿。

---

## 0. 一句话结论

原方案把 `abi://step1` 展开成 **`UNION ALL SELECT` 内联 CTE**，是把中间数据搬进 SQL 文本；
本方案改为 **「结果物化成 PG 表 + 引用改写为裸表名」**，数据根本不出服务端。

这一步替换掉的是一个**已经实测不可行**的展开路径（见 §1.2），而作用域模型、错误码分类、
「数据与上下文分离」这些结论**全部保留**——它们与「结果集怎么存」无关。

**用户已定的两个关键决策（与初稿不同，全文按此写）**：

1. **取消 `saveAs`**：`execute_sql` **每次成功执行都默认持久化**，`runId` 就是中间结果的**唯一名字**。
   不再有「命名作用域」概念——名字即随机 id，解析天然无歧义、无覆盖。
2. **`maxRows` 上限回到 1,000**（默认值也是 1,000）。

---

## 1. 对照结论总览

### 1.1 设计稿里「直接采纳」的决策

以下决策**优于原方案，直接落地**，不再讨论：

| # | 决策 | 为什么优 |
| --- | --- | --- |
| 1 | 用 **PG 表**存中间结果，取代文本物化 | 数据不进 SQL、不进上下文；且 `maxRows` 1,000 时一次落盘约 1MB 以内，成本可忽略 |
| 2 | **单独建库 `mcp_workspace`** | 跨库彻底断死 JOIN 回 `users` / 元数据库 |
| 3 | **两个账号分离**（`workspace_writer` 建表 / `workspace_runner` 只读执行） | 模型 SQL 即便被注入也改不了缓存表结构；比「一条连接 + 正则校验」强一个量级 |
| 4 | **`FORCE ROW LEVEL SECURITY` + 每事务 `SET LOCAL abi.user_id`** | 把租户隔离从「每个工具记得判断」下沉为**数据库强制**（本文新增，见 §4.1） |
| 5 | `run_[0-9a-z]{10}` 且**注册表 `query_runs` 是白名单** | 模型 SQL 里出现的 `run_xxxxxxxxxx` 必须先过注册表，未登记的引用在执行前就报 `not_found` |
| 6 | `resolveRunAccess` 统一访问校验，not_found / expired 分离 | 防枚举探测，同时给模型自愈依据 |
| 7 | `jsonb_populate_recordset` 批量写 + `ORDER BY ctid` 翻页 | 零注入、免维护 `_row_num` 列 |
| 8 | 落盘失败降级（`cache_active=false` + 正常返回行 + warning） | 缓存抖动不把查询打死 |
| 9 | `is_complete` 与 `truncatedByMaxRows` 拆开 | 现有 `hasMore/totalRows` 语义错误（roadmap 4.8-P0）一并修掉 |
| 10 | 语义护栏：`TRUNCATED_SOURCE`（不可修复）+ `MASKED_KEY_JOIN`（可修复） | 「用**已知不完整**的数据做聚合」是最隐蔽的错答案来源，必须硬拦 |

### 1.2 设计稿里需要修正的地方

| # | 设计稿原文 | 问题 | 本文的落地口径 |
| --- | --- | --- | --- |
| A1 | `datasourceId='workspace'`，表名直接写 `FROM run_a8f3c1` | **与项目核心约束「持久层是平台内部实现」冲突**：让模型在 SQL 里写随机 id，既容易写错（10 位 `[0-9a-z]` 无校验位），也让 `executedSql` 的审计可读性变差；且直接裸写 `run_xxx` 与「物理表名」在语法上无法区分 | **保留 `workspace` 作为数据源 id**（`query_runs.datasource_id`、`list_query_runs` 过滤用它），SQL 里写 **`abi://<runId>`**，由步骤 ②.5 改写为 `run_cache."<runId>"`。`FROM run_xxx` 作为**兼容别名**保留（§3.1） |
| A2 | `isComplete` 判定 | 设计稿两句自相矛盾（`userLimit != null && userLimit <= maxRows` vs `rowsFromDb <= maxRows`） | 改成三个正交字段：`totalRows`、`isComplete`、`truncatedByMaxRows`，定义见 §5.1 |
| A3 | 缓存失败返回「前 100 行」 | 执行时已把 `maxRows` 行读进内存，截到 100 是白丢数据 | 降级时返回本次拿到的**全部行**（正常路径内联 100 行 + `hasMore` 续读，判定见 §5.2） |
| A4 | 访问校验只看 `user_id` | —— | **正确，保持**。取消 `saveAs` 后不存在「名字覆盖」，`user_id` 判归属就够；`scopeKey` 只作为观察字段（§4.4） |
| A5 | `rows-from-db` 用驱动返回 | 现有驱动（X1）只对 ClickHouse 生效 `maxRows`，MySQL/PG/SQLite 会全量读回 | 先在驱动层补硬上界（前置步骤），否则 `total_rows` 永远等于缓存行数、`is_complete` 永远为真 |
| A6 | 主元数据库 `query_runs` 的建表 DDL | 项目元数据库是 **SQLite/libSQL**，设计稿的 PG DDL 不能直接用；且现有 `query_runs`（`id` + `question` + `context_used`）承载历史页与热门问题，**不能重建** | 在**现有字段上增量补列**（§2.1），`Drizzle` 与 `ddl.ts`/`migrate.ts` 同步 |
| A7 | 「源类型 → PG 类型」映射 | `Driver.execute()` 的列元信息**不带类型**：PG 返回 `dataTypeID`（oid）、MySQL 返回 type code、SQLite/ClickHouse 全空 | 三级取类型：驱动 oid → 字段名匹配 `objects/columns` 元数据 → 取值推断（§3.3）。推定结果写回 `query_runs.columns_json`，保证模型看到的与 PG 表里的一模一样 |
| A8 | 事务里 `SET LOCAL search_path = run_cache` | 可行，但仍要依赖模型写裸表名；且 `SET` 的作用域容易和连接池复用打架 | 显式 `run_cache."<runId>"` + `search_path` 只保留 `run_cache`；`statement_timeout/work_mem` 用 `SET LOCAL`（与设计稿一致） |
| A9 | `ALTER DEFAULT PRIVILEGES … GRANT SELECT` | 安全关键：只对 `workspace_writer` 之后建的表生效；两个角色都不应能在 public 建对象 | 追加：`REVOKE ALL ON SCHEMA public`、`run_cache` 下 `REVOKE ALL ON FUNCTIONS`、`CONNECT` 仅限 `mcp_workspace`（§2.2） |
| A10 | `expires_at` 24 小时 | 与 `read_query_result` 翻页是**同一份数据**，现有 TTL 1 小时 / LRU 30 个 | 统一 24h：`result-cache`（进程内 Map）**删除**，由 PG 承担。补每用户配额与 GC（§2.3） |

### 1.3 设计稿**不采用**的部分

| 不采用 | 原因 |
| --- | --- |
| 在 `mcp_workspace` 里建 `query_runs` 台账 | 台账要按用户查、要长期保留、要与现有历史页对接——放在元数据库更自然；工作区库只放「行数据 + 租户标签」，越薄越好 |
| 让模型**必须**写 `run_xxx` 表名 | 见 A1：主推 `abi://`，裸名兼容 |
| `read_query_result` 越界的 `warning` 是字符串字段 | 与 `execute_sql` 的 `warnings: string[]` 同名同形，模型只需记一套 schema |
| `SELECT *` 禁止 / 全授权表白名单等既有 guard 规则 | **保持不变**（本文不动 guard 语义，只在其后追加一层「结果表引用」处理） |
| 照原方案保留 `saveAs` 命名作用域 | **用户已决定取消**：每次执行都持久化，`runId` 即名字（§3.1） |

---

## 2. 物理结构与元数据

### 2.1 主元数据库（SQLite/libSQL）· `query_runs` 增量补列

现有列保持不变（`id / conversation_id / user_id / datasource_id / question / status / sql_text / guarded_sql / row_count / duration_ms / tokens / context_used / error_message / created_at`）。
**新增**（`sqliteTable` + `ddl.ts` + `migrate.ts COLUMNS` 三处同改）：

| 列 | 类型 | 缺省 | 说明 |
| --- | --- | --- | --- |
| `source_run_ids` | TEXT | `'[]'` | workspace 查询时记录上游 `["run_xxx", ...]` |
| `label` | TEXT | `''` | 查询意图备注（展示用） |
| `columns_json` | TEXT | `'[]'` | `[{name, dataType, role?}]`（`role` 供引用期做语义提示） |
| `masked_columns` | TEXT | `'[]'` | 被替换成 `'******'` 的列名 |
| `is_complete` | INTEGER | `1` | 是否未触达 `maxRows` |
| `error_code` | TEXT | `''` | `SYNTAX_ERROR / NOT_FOUND / GUARD_BLOCKED / CACHE_EXPIRED / TIMEOUT / ...` |
| `cache_active` | INTEGER | `0` | 缓存表是否仍在（降级 / 失败 / 过期后 GC 置 0） |
| `expires_at` | INTEGER | `0` | 秒级时间戳；非缓存行置 0 |
| `scope_key` | TEXT | `''` | `pat:<last4>` / `conv:<id>`，**仅观测用**（排查「同令牌并发」类问题），不参与访问判定（§4.4） |

> **没有 `save_as` 列**：取消命名后不存在「名字 → 结果表」的映射，`runId` 自身就是唯一键。

索引（`ddl.ts` 新增，`IF NOT EXISTS`）：
```sql
CREATE INDEX IF NOT EXISTS run_user_list_idx ON query_runs(user_id, datasource_id, created_at DESC);
CREATE INDEX IF NOT EXISTS run_gc_idx        ON query_runs(expires_at) WHERE cache_active = 1;
CREATE INDEX IF NOT EXISTS run_scope_idx     ON query_runs(user_id, scope_key);
```

> 为什么是「增量」不是「重建」：`history/page.tsx`、首页热门问题、`admin/settings` 统计都直查这张表；
> 旧行 `cache_active` 默认 0、`columns_json` 为空 —— 语义即「没有结果表」，`list_query_runs` 照样能展示。

### 2.2 独立库 `mcp_workspace`

```sql
-- 由 scripts/setup-workspace.ts 执行（幂等），密码从 ABI_WORKSPACE_WRITER_PASSWORD /
-- ABI_WORKSPACE_RUNNER_PASSWORD 读取，不写进仓库
CREATE ROLE workspace_writer WITH LOGIN PASSWORD $1;
CREATE ROLE workspace_runner WITH LOGIN PASSWORD $2;
-- 两者都不允许在 public 建对象（system schema 同理，Postgres 默认已禁）
GRANT CONNECT ON DATABASE mcp_workspace TO workspace_writer, workspace_runner;
REVOKE ALL ON SCHEMA public FROM PUBLIC, workspace_writer, workspace_runner;

CREATE SCHEMA IF NOT EXISTS run_cache AUTHORIZATION workspace_writer;
GRANT USAGE ON SCHEMA run_cache TO workspace_writer, workspace_runner;
ALTER DEFAULT PRIVILEGES FOR ROLE workspace_writer IN SCHEMA run_cache
  GRANT SELECT ON TABLES TO workspace_runner;

-- 模型 SQL 连函数都不给（只读表）
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA run_cache FROM PUBLIC, workspace_runner;
```

三处加强（相对设计稿）：

1. **`workspace_runner` 只读**：显式的 `BEGIN READ ONLY` 事务 + 角色本身是 `NOSUPERUSER NOCREATEDB NOCREATEROLE`。
2. **每张缓存表都是 `FORCE ROW LEVEL SECURITY`**（见 §4.1），即使 `SELECT` 权限在，也只能看到本租户的行。
3. **`statement_timeout 15s` / `work_mem 32MB` / `search_path=run_cache`** 全部 `SET LOCAL`，随事务消失，不污染连接池。

连接池（`src/server/workspace/pool.ts`）三条池，**彼此不共享**：
`writerPool`（建表 / 写入 / GC / 读页走 writer 还是 runner 见 §5.2）、`runnerPool`（模型 SQL），
都是 `max: 4 / idleTimeoutMillis: 30_000`，`app_name = abi-workspace-{writer|runner}` 便于 DBA 侧观测。

### 2.3 生命周期与容量

| 项 | 取值 | 说明 |
| --- | --- | --- |
| TTL | **24 小时** | 与设计稿一致；取代 `result-cache.ts` 的 1 小时 |
| 单用户结果表配额 | **200 张 / 500 MB** | 超配额时 GC **先淘汰该用户最旧的**（`cache_active=TRUE ORDER BY created_at`），不拒服务 |
| 全库硬上限 | 5,000 张 | 超限直接拒绝新落盘（降级返回，`cache_active=false`） |
| GC 触发 | ① 每次落盘前做一次 **lazy GC**（`expires_at < now()` 按批删，异步、不阻塞）② `GET/POST /api/cron/gc`（复用现有 admin token 机制） | 单实例开发环境用 lazy GC 就够；多实例部署配 cron |
| GC 动作 | `DROP TABLE IF EXISTS run_cache."<id>"` + `UPDATE query_runs SET cache_active=0 WHERE run_id=<id>` | 顺序：先置元数据、再删表（失败时下一次 GC 重试，宁可表多留不丢元数据） |

> 为什么不是「到期只置 `cache_active=0`」：表还在 PG 里就是磁盘泄漏。
> 为什么不是「直接 `DROP` 元数据行」：`list_query_runs` 需要它在过期后仍能列出 `input_sql`，供隔天续聊。

---

## 3. 引用语法与改写管线

### 3.1 语法：`abi://<runId>`（`runId` 就是名字）

取消 `saveAs` 之后，模型手里**只有 `runId`**——`execute_sql` 的返回值里本来就有它。
所以引用语法直接用它，不再引入第二个标识符：

```
abi://run_a8f3c1k9p2     → 该 runId 对应的结果表（主推写法）
run_a8f3c1k9p2           → 兼容写法（datasourceId='workspace' 时识别）
run_cache."run_a8f3c1k9p2" → 兼容写法（理解为内部真实表名）
```

**为什么仍然保留 `abi://` 前缀，而不是设计稿的裸 `run_xxx`**：

1. **语法上不可能撞物理表**：`abi://` 在 `FROM` 位置是非法标识符，guard 的白名单、`qualifyTableRefs`
   的 schema 补全、`scanFromTables` 都天然不会把它当表名——不需要额外维护「`run_` 前缀不算物理表」这条约定。
2. **可读、可审计**：`executedSql` 里 `abi://run_a8f3…` 一眼看出「这是在引用上游结果」，
   而裸 `run_a8f3…` 与一张真实表在文本上无从区分。
3. **给未来的「别名」留位置**：今天没有 `saveAs`，但若将来要加 `saveAs` 或 `abi://<conv>/<name>`，
   只需扩展 `abi://` 后面的部分，不破坏任何已有 SQL。

兼容写法不额外放宽权限：三种写法的解析都走同一个 `resolveRunAccess`（§4.4），
差别只在「从字符串哪一段取 runId」。

| SQL 里的写法 | 行为 |
| --- | --- |
| `FROM abi://run_abc123def4` | 按 runId 解析；未命中 → `not_found` |
| `FROM run_cache."run_abc123def4"` | 同上 |
| `FROM "run_abc123def4"` | 同上（仅 `datasourceId='workspace'` 时识别） |
| `FROM fact_orders`（物理表） | 走原管线，**行为完全不变** |

### 3.2 管线插入点（`src/server/tools/execute-sql.ts`）

```
①    fixChineseIdentifiers                  ← 跳过 abi:// 与 run_ 引用
①.5  expandDerivedFields                    ← 必须在 schema 限定之前（现状已是如此）
②    qualifyTableRefs（跳过 abi:// 引用与 CTE 名）
②.5  expandResultRefs                       ← 新增：解析 abi:// / run_xxx → run_cache."<runId>"
③    guardSql（`abi://` 不参与白名单校验；registry 合法性在 ②.5 已保证）
④    applyRowRules（物理表才注入；结果表已按租户过滤，不需要行级规则）
⑤    mask（同 ④）
⑥    defaultFilters（同 ④）
⑥.5  workspace 语义护栏                      ← 新增：TRUNCATED_SOURCE / MASKED_KEY_JOIN / CROSS_SOURCE_REF
⑥.6  结果表列清单改写                        ← 新增：workspace 模式下 `SELECT *` → 显式列清单（防 `_abi_*` 泄漏）
⑥.7  导出快照：export_sql                    ← 新增：④⑤⑥ 之后、把探针 LIMIT 换成导出上限那一版 SQL 存进台账
⑦    执行 → 落盘（物理源：驱动取数后批量写；workspace：runner 取数后批量写）
```

**⑥.7 导出快照**（`server/export/sql.ts` 的 `buildExportSql`）：
`query_runs.export_sql` 保存的是**安全决策已经写在文本里**的那一版 SQL（行级过滤 / 列级脱敏 /
表级默认筛选全部已注入）。导出时只做一件事：把探针 LIMIT 换成导出上限（20 万行），
然后在源库上**流式重放** —— 因此导出不是第二条权限链，也不会把 1000 行上限带出去。

探针 LIMIT 的约定有一个历史坑：`guardSql` 补的必须是 `maxRows + 1`（不是 `maxRows`）。
补 `maxRows` 时驱动永远拿不到第 `maxRows + 1` 行，`isComplete` 恒为 true，导出也会误以为「已经取全」。

**关键约束**：②.5 的产物是 `run_cache."<runId>"`（带 schema 的裸表）——
后续 ③④⑤⑥ 全部按「物理表」路径走一遍，只是它们**在白名单里天然不存在**，所以：

- ③ 白名单校验**跳过** `run_cache.` 前缀的表（否则全部被拒）；
  但 ②.5 已经替它做了**更强**的校验（注册表 + 归属 + 状态 + 过期），不存在「不校验」。
- ④⑤⑥ 的注入目标只认「本数据源 `objects` 里的表」，`run_cache.*` 不会命中，
  所以「治理在结果产生时生效、消费时不重复生效」的原则（原方案 §1.2）得以保持。
- `datasourceId='workspace'` 与 `datasourceId=<物理源>` 是**两种执行路径**：
  - 后者：`ctx.driver(datasourceId)`，方言可以是 ClickHouse / MySQL / PG / SQLite；**不允许**结果表引用（跨源）。
  - 前者：只用 `runnerPool`（PG 方言），**只允许**结果表引用与常量查询。
  本文显式拒绝跨源引用（`CROSS_SOURCE_REF`，UNFIXABLE），避免把物化数据搬回源库。

### 3.3 `expandResultRefs` 的词法实现（不依赖 AST）

结果表引用在 AST 里**解析不出来**（`abi://` 不是合法标识符；`run_cache.x` 会被当成 schema.table，
`node-sql-parser` 对 `::` 与未加引号的 `run_cache` 都不可靠）。所以这一步在**文本层**做，
且必须比 `scanFromTables` 更严：

1. 用 `stripCode(sql, {keep:"all"})` 拿等长代码视图（跳过字符串 / 注释）。
2. 正则扫 `\b(from|join)\s+(abi:\/\/[A-Za-z0-9_]+|run_cache\s*\.\s*"[a-z0-9_]+"|"?run_[a-z0-9]{10}"?)`，
   记录 `start/end/别名`。
3. 每个命中 → `resolveRunAccess(runId, ctx)`（§4.4）→ 替换为 `run_cache."<runId>"`。
4. 同一个 runId 重复引用共用同一次解析（Map 缓存），`sourceRunIds` 去重。
5. 别名照旧沿用（`FROM abi://run_x r` → `FROM run_cache."run_x" r`）；没有别名时**补一个**
   （`AS "run_x"`），否则外层 `run_x.col` 会悬空。

`sql-fixup`（①）必须先跳过这两类引用：`fixChineseIdentifiers` 会把 `:` `/` 附近的片段当标识符处理，
目前不会误伤，但要加回归用例锁住。

### 3.4 语义护栏（⑥.5）

| 码 | 触发条件 | verdict | 处理 |
| --- | --- | --- | --- |
| `TRUNCATED_SOURCE` | 引用了 `is_complete=false` 的结果表，且当前 SQL **含聚合**或 **JOIN** | UNFIXABLE | 拒绝；提示「该中间表只存了前 N 行（原库更多），全量聚合/关联请回原物理库用单条 SQL 计算」 |
| `MASKED_KEY_JOIN` | 引用了含 `masked_columns` 的结果表，且该列出现在 `JOIN ... ON`、`GROUP BY`、`ORDER BY`、聚合参数里 | FIXABLE | 拒绝；提示先按非脱敏键过滤 |
| `CACHE_EXPIRED` | 引用的结果表已过期 / 被 GC | FIXABLE | 拒绝，附 `expiredRun: { runId, datasourceId, inputSql, sourceRunIds }` |
| `CROSS_SOURCE_REF` | 物理源查询里出现结果表引用 | UNFIXABLE | 拒绝 |
| `SELF_REF_BLOCKED` | 引用了**本次执行尚未产生**的结果表 | UNFIXABLE | 拒绝（防止写自引用链） |

「含聚合」的判定：`SUM/COUNT/AVG/MIN/MAX/ANY_VALUE/STDDEV/VAR/PERCENTILE*/quantile*/uniq*/groupArray/array_agg/string_agg`。
`MIN/MAX` 对截断表**是单调安全的**，但为了避免教模型两套规则，本方案**一并拒绝**，
提示里单独说明「MIN/MAX 若只求极值可回原库单查」。这是「宁严勿松」的取舍，记入已知限制。

**limit 与 `maxRows`（设计稿「精准截断 LIMIT」）**：

- 执行时给驱动 `maxRows = maxRows + 1`，多取一行用来判定「源库是否还有更多」；
- 读回 `n` 行：`truncatedByMaxRows = n > maxRows`，落盘取 `n ≤ maxRows` 的部分；
- `isComplete = !truncatedByMaxRows`；
- 用户自己写了更小的 `LIMIT 10` 时**不追加、不改写**（原 SQL 原样执行），`isComplete` 仍按
  「有没有碰 maxRows」判断 —— 那是模型的意图，不是截断。`userLimit` 字段本次**去掉**（设计稿的一个
  自相矛盾项，且没有消费方）。

---

## 4. 隔离模型（比设计稿更严的部分）

### 4.1 缓存表 + 行级安全

每张结果表：
```sql
CREATE TABLE run_cache."run_a8f3c1k9p2" (
  "region" text, "gmv" numeric(20,2), ...,
  "_abi_user" text NOT NULL DEFAULT current_setting('abi.user_id', true)
);
ALTER TABLE run_cache."run_a8f3c1k9p2" ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_cache."run_a8f3c1k9p2" FORCE ROW LEVEL SECURITY;   -- writer 自己也得过策略
CREATE POLICY tenant ON run_cache."run_a8f3c1k9p2"
  USING ("_abi_user" = current_setting('abi.user_id', true));
```

- 模型 SQL 的事务固定：`BEGIN READ ONLY; SET LOCAL abi.user_id = $userId; SET LOCAL search_path = run_cache;`
- **`_abi_user` 的写入方式**：建表时给该列默认值 `current_setting('abi.user_id', true)`，
  `jsonb_populate_recordset` 的 JSON 里**根本不放这一列** —— 租户标签由数据库自己填，
  应用层没有任何路径能伪造它（比「应用层把 userId 拼进 JSON」更硬）。
- **`_abi_*` 对模型不可见**：列清单一律从 `columns_json` 取，**不读 `information_schema`**；
  workspace 模式下 `SELECT *` 在 ⑥.6 改写为显式列清单（否则会带出 `_abi_user`）。
- 这样即使**注册表被绕过**（bug / 未来新入口），也读不到别人的行 —— 纵深防御第 2 层。

### 4.2 表名白名单是「注册表」

模型 SQL 里的任何结果表引用，都必须先在 `query_runs` 里以 `run_id` 存在且 `user_id` 匹配。
不存在 → 当作普通标识符报 `UNKNOWN_COLUMN/PARSE_ERROR`，**不泄露存在性**。

### 4.3 执行账号职责表

| 动作 | 账号 | 为什么 |
| --- | --- | --- |
| `CREATE TABLE` / `INSERT` / `DROP` | `workspace_writer` | 绝不让模型 SQL 接触 |
| 模型 SQL 执行 | `workspace_runner` | 只读 + RLS |
| `read_query_result` 读页 | `workspace_runner` | 同样过 RLS，多一层 |
| GC / `information_schema` 探测 | `workspace_writer` | 需要 DROP 权限 |

### 4.4 `resolveRunAccess`（用户已定：只按 `user_id`）

取消 `saveAs` 之后，原方案 §5.3「同一 PAT 并发会互相覆盖」的已知限制**自动消失**：
没有名字就没有覆盖，每次执行都是一张新表、一个新 `runId`。所以访问校验只按 `user_id`：

```ts
resolveRunAccess(runId: string, userId: string): Promise<
  | { ok: true; run: RunMeta }
  | { ok: false; reason: "not_found" }            // 不存在 / 属于别人 / 状态不是 success
  | { ok: false; reason: "expired"; run: RunMeta } // 返回自愈信息，不抛 not_found
>
```

判定顺序（与设计稿一致）：
1. `SELECT * FROM query_runs WHERE id = $1 AND user_id = $2` —— 查不到（含「别人的」）**统一** `not_found`，防枚举。
2. `status !== 'success'` → `not_found`。
3. `cache_active = 0` 或 `expires_at <= now` → `expired`（带 `datasourceId / input_sql / source_run_ids`）。
4. 通过 → 完整元数据（含 `columns_json / masked_columns / is_complete / total_rows`）。

`scopeKey`（`pat:<last4>` / `conv:<id>`）**只写进 `scope_key` 列供观测**，不参与判定。
理由：既然名字唯一，作用域收窄只会制造「同一个 runId 在另一个令牌下突然 not_found」的困惑。

---

## 5. 工具规格

### 5.1 `execute_sql`（修改）

**入参**（`z.object(...).strict()`）：

```ts
{
  datasourceId: string,        // 物理源 id，或 "workspace"
  sql: string,                 // workspace 模式可用 abi://<runId>
  maxRows?: number,            // 1..1000，默认 1000（用户已定上限 1000）
  dryRun?: boolean,
  label?: string,              // ≤128，纯展示，不参与解析
}
```

**`maxRows` 上限与默认值都是 1,000**（用户决定）。含义：
- 中间结果**最多 1,000 行**。这对「先聚合到可物化规模」是完全够的；
- 需要看更多明细时：不是调大 `maxRows`，而是**回原库按确定性 `ORDER BY + LIMIT/OFFSET` 分页**，
  或先聚合再物化。这条要写进工具描述，避免模型反复撞上限；
- 驱动取数用 `maxRows + 1`（§3.4），落盘 ≤ 1,000 行，单表体积通常 < 1 MB。

**输出**（成功态）：

```ts
{
  status: "success",
  runId: string,               // 结果表 id，也是下一步 abi:// 的引用名
  datasourceId: string,
  columns: { name: string; dataType: string; role?: "metric" | "dimension" | "none" }[],
  rows: Record<string, unknown>[],         // 内联 ≤100 行（§5.2）
  totalRows: number,           // 本结果表行数（≤ maxRows）
  hasMore: boolean,            // totalRows > rows.length
  isComplete: boolean,         // 未触达 maxRows；false = 原库还有更多数据没取
  truncatedByMaxRows: boolean, // == !isComplete（保留独立字段，便于模型按名理解）
  maskedColumns: string[],
  cached: boolean,             // false = 落盘失败降级
  durationMs: number,
  appliedRewrites: { rowFilters; columnMasks; defaultFilters; limitAppended; resolvedRefs?: {runId}[] },
  executedSql: string,
  warnings: string[],
  joinChecks?: JoinCheck[],
  dryRun?: {...},              // 不变；dryRun 不落盘
}
```

**失败态**（不抛 ToolError，同轮自修正）：
```ts
{ status: "error", runId: "", error: { code, message, verdict, hints, expiredRun? }, executedSql, warnings }
```
`guard_blocked` / `not_found`（数据源）/ 参数错仍走 `ToolError`（与现状一致，不要改两套口径）。

**每次成功执行都持久化**（用户决定）：
- `runId = "run_" + nanoid(10)`（`[0-9a-z]`）在**执行前**生成，失败也写一条 `status='error'` 台账；
- 写入 `run_cache` → 更新 `query_runs` 的 `columns_json / total_rows / is_complete / cache_active=1 / expires_at`；
- 落盘失败 → `cache_active=0` + `cached=false` + warning，**查询照常成功**（§5.2）。

### 5.2 内联行数：正常路径 100 行，降级路径全返回

**`INLINE_ROWS = 100`**，只改降级分支：

- 正常落盘：`totalRows > 100` → 内联 100 + `hasMore=true`；否则内联全部；
- **降级（`cached=false`）时内联全部 `totalRows` 行**（最多 `maxRows`=1,000）。
  理由：结果表没落成，`read_query_result` 一定失败，再截断就是白丢数据；
  1,000 行在上下文里尚可接受，而「给出不完整数据还不说」才是更贵的错误 ——
  所以降级时**必须**同时带 warning，模型在最终回答里说明数据受限。

### 5.3 `read_query_result`（修改）

```ts
{ runId: string, offset?: int≥0, limit?: int 1..500 = 100 }
```
- `resolveRunAccess` → `not_found` 抛 ToolError；`expired` 返回
  `{ status: "cache_expired", runId, datasourceId, inputSql, sourceRunIds, message, warnings: [...] }`（不抛）。
- 越界：`offset >= totalRows` 时 `rows: []`；若 `isComplete=false` 追加 warning（设计稿原文）。
- 读页走 `workspace_runner`：`SELECT <columns_json 列清单> FROM run_cache."<id>" ORDER BY ctid LIMIT $1 OFFSET $2`
  ——**显式列清单**，避免带出 `_abi_user`。
- 返回 `{ status, runId, columns, rows, totalRows, offset, hasMore, isComplete, warnings }`。

### 5.4 `list_query_runs`（新增，第 10 个工具）

```ts
{ datasourceId?: string, onlyCached?: boolean = false, limit?: int 1..30 = 10, q?: string }
```
- 查 `query_runs`：`user_id = ctx.user.id AND status='success'`，`(cache_active=1 AND expires_at > now)` → `resultCached`。
- 返回 `{ runs: [{ runId, label, datasourceId, sourceRunIds, columns, maskedColumns, totalRows, isComplete, resultCached, inputSql, createdAt, expiresAt }] }`。
  （血统 `sourceTables` 只落库给内部 JOIN 治理用，不回传给模型，见 `domain-and-crossdb-design.md` §3.1。）
- `resultCached=false` 时照样返回 `inputSql` —— 隔天续聊时模型能直接改写重跑。
- **这是「取消 saveAs」后的关键补偿**：模型没有可命名的中间结果，靠这个工具找「之前算过什么」。

### 5.5 工具数从 9 变 10

`registry.ts` 的 `ALL_TOOLS` 追加；`test-tools.ts` 的「9 个工具齐全」断言改为按名单比对；
`system-prompt.ts` 增加一段「多步分析」纪律：

```
多步分析（先算 A 再基于 A 算 B）：
1) 第 1 步：datasourceId 填物理数据源，execute_sql 正常查询；它的返回里有 runId。
2) 第 2 步：datasourceId 填 "workspace"，在 FROM 位置写 abi://<runId>
   （例：FROM abi://run_a8f3c1k9p2）；不要写物理表名。
3) 中间结果 ≤100 行可直接读 rows；>100 行不要用 read_query_result 全量拉进上下文。
4) isComplete=false 的中间结果不能做全量聚合/JOIN（工具会拒绝），此时回原库用单条 SQL 算。
   单次结果最多 1000 行；要看更多明细，回原库用确定性 ORDER BY + LIMIT/OFFSET 分页。
5) 不确定之前算过什么、或 runId 丢了，用 list_query_runs 看历史（含已过期的 inputSql）。
```

---

## 6. 代码落点与测试

### 6.1 新增 / 修改文件

| 文件 | 动作 | 要点 |
| --- | --- | --- |
| `src/server/workspace/pool.ts` | 新增 | 三条 pg 池（writer / runner）、`withWriter` / `withRunner`、`SET LOCAL` 全套 |
| `src/server/workspace/types.ts` | 新增 | `normalizeColumns`、`mapColumnType`（源类型 → PG 类型）、`inferValueType` |
| `src/server/workspace/store.ts` | 新增 | `createResultTable`（DDL + RLS）、`bulkInsert`（`jsonb_populate_recordset`）、`readPage`、`dropTable` |
| `src/server/workspace/registry.ts` | 新增 | `resolveRunAccess`、`ensureRunRow`、`listRuns`、lazy GC、配额 |
| `src/server/workspace/refs.ts` | 新增 | `expandResultRefs`（文本层）、`rewriteSelectStar`（⑥.6）、`detectGuardrails` |
| `src/server/tools/execute-sql.ts` | 修改 | 管线插入 ②.5 / ⑥.5 / ⑥.6；两路执行；每次成功都落盘；降级；`is_complete` |
| `src/server/tools/read-query-result.ts` | 修改 | 改走 `readPage`；expired 结构化返回 |
| `src/server/tools/list-query-runs.ts` | 新增 | 见 §5.4 |
| `src/server/tools/result-cache.ts` | **删除** | 由 PG 承担；`test-tools.ts` 对应断言改写 |
| `src/server/tools/registry.ts` / `context.ts` / `context-builder.ts` | 修改 | 注册新工具；`ToolContext.scopeKey`（仅观测）；`ToolErrorCode` 增 `expired` |
| `src/server/connectors/index.ts` | 修改 | **前置步骤 X1**：MySQL/PG/SQLite 施加 `maxRows+1` 硬上界；PG 返回 `dataTypeID` 已具备 |
| `src/server/db/schema.ts` / `ddl.ts` / `migrate.ts` | 修改 | `query_runs` 增量补列 + 索引 |
| `scripts/setup-workspace.ts` | 新增 | 幂等建库 / 建角色 / 建 schema（`npm run db:workspace`） |
| `scripts/test-workspace.ts` | 新增 | 纯函数单测（不连库）：列名规范化、类型映射、引用展开、护栏判定 |
| `scripts/test-tools.ts` | 修改 | 工具清单、`read_query_result` 新返回形态 |
| `.env.example` / `README.md` | 修改 | 见 §8 |

### 6.2 测试口径

| 层 | 用例 | 环境 |
| --- | --- | --- |
| 纯函数 | `normalizeColumns`：空 / `?column?` / 重复 / 大小写冲突 / 超长列名 | 无依赖 |
| 纯函数 | `mapColumnType`：Int64→BIGINT、UInt64→NUMERIC(20,0)、Decimal(38,10)→NUMERIC(38,10)、Date→DATE、DateTime64→TIMESTAMPTZ、Array/Map→JSONB、未知→TEXT | 无依赖 |
| 纯函数 | `expandResultRefs`：注释 / 字符串里的 `from abi://x` 不展开；别名沿用；CTE 同名不误伤 | 无依赖 |
| 纯函数 | `detectGuardrails`：`SUM`/窗口函数/`JOIN ON mask_col`/`GROUP BY mask_col` 命中；`MIN` 也拒（文档写明） | 无依赖 |
| 集成（有 PG 时） | 落盘 → `read_query_result` 翻页 → `abi://` 复用 → 过期返回 `CACHE_EXPIRED` → GC 后 `inputSql` 仍可查 | `ABI_WORKSPACE_URL` 存在才跑，否则 SKIP |
| 集成 | 越权：用户 B 用 A 的 `runId` → `not_found`；RLS 生效（即便绕过注册表） | 同上 |
| 集成 | 降级：停掉 workspace 池 → 查询仍 `success` + `cached=false` + warning | 同上 |
| L1（现有脚本串行） | `npm test` 全绿；新增 `test-workspace.ts` 加进 `package.json` 的 `test` 串行链 | 现有环境 |

---

## 7. 已确认的决策（2026-12-02）

| # | 问题 | 决定 |
| --- | --- | --- |
| Q1 | SQL 里写什么引用名 | **`abi://<runId>` 主推**，裸 `run_xxx` / `run_cache."run_xxx"` 兼容（§3.1） |
| Q2 | 中间结果要不要命名 | **不命名**：取消 `saveAs`，**每次 `execute_sql` 成功都持久化**，`runId` 即名字；访问校验只按 `user_id`（§4.4） |
| Q3 | `maxRows` 上限 | **1,000**（默认值也是 1,000）——不再放宽到 20,000 |
| Q4 | 工作区库与数据源同 PG 实例 | **允许同实例、独立库**（跨库断 JOIN） |
| Q5 | 缓存表里放不放租户标签列 | **放 `_abi_user`**（RLS 前提），由库默认值填充，模型不可见（§4.1） |
| Q6 | 过期后 `query_runs` 台账保留多久 | **长期保留**（与历史页一致），GC 只删结果表、不删台账 |

> **Q2 的连带影响（全文已按此调整）**：`save_as` 列去掉、`scopeKey` 降为观测字段、
> 原方案 §5.3「同 PAT 并发覆盖」的限制消解、`list_query_runs` 成为「找回中间结果」的主要手段。

---

## 8. 实施顺序（每步一个提交，可独立回退）· 已完成

| 步 | 提交 |
| --- | --- |
| 0 X1 驱动硬上界 | `e02a06f` |
| 1 工作区初始化 | `a7d30f1` |
| 2 列名/类型映射 | `d6890d9` |
| 3 台账补列 | `6e89cf4` |
| 4 表操作 | `4172602` |
| 5 落盘 + 读页改造 | `b966012` |
| 6–7 `abi://` 与护栏 | `8b341c9` |
| 8 `list_query_runs` | `1a31474` |
| 9 GC 与配额 | `8aed4d5` |
| 10 文档 | 本次提交 |

**实施中实测发现并修掉的问题**（计划里没预见到的）：

| # | 问题 | 影响 |
| --- | --- | --- |
| 1 | `INSERT … SELECT *` 把 `_abi_user` 以 NULL 带进来，列默认值不生效 | 整批写入违反 NOT NULL + RLS |
| 2 | ClickHouse 驱动的列元信息是 JS `typeof`（`"number"` 被当成 Oracle 定点数） | `SELECT 1 AS a` 建成畸形 `NUMERIC(1000,0)` |
| 3 | `pgTypeWithPrecision` 没把 sample 传给 `mapColumnType` | 整数列永远推不出 BIGINT |
| 4 | `pg.types` 解析器是全局单例，workspace 池没继承 | 同列从源库读是 `1`、从结果表读是 `"1"` |
| 5 | runId 正则过宽，schema 名 `run_cache` 被当成 runId | 内部形态完全解析不出来 |
| 6 | `stripCode` 会抹掉引号内容 | 用代码视图匹配 `"run_x"` 永远匹配不到 |
| 7 | `guard` 对带 schema 的引用同时返回裸名 | 前缀放行只放行了一半，裸名仍被判越权 |
| 8 | GC 用 `workspaceStatus()` 判断（要求 runner 也在） | 只配 writer 的部署永远不清理 |

---

### 原定实施顺序

| 步 | 内容 | 依赖 | 验收 |
| --- | --- | --- | --- |
| **0** | **X1 驱动 `maxRows` 硬上界**（MySQL/PG/SQLite）+ `test-tools.ts` 用例 | 无 | 各驱动返回值 ≤ maxRows+1；现有 `npm test` 全绿 |
| **1** | `mcp_workspace` 账号与 schema：`setup-workspace.ts` + `.env.example` | 无 | 幂等执行两次无报错；runner 在 public 建表被拒；RLS 冒烟 |
| **2** | `workspace/types.ts`（`normalizeColumns` / `mapColumnType`）+ `test-workspace.ts` | 无 | 纯函数用例全过 |
| **3** | `query_runs` 增量补列 + 索引（schema/ddl/migrate） | 无 | 老库启动自动补列；`admin/settings` 统计照常 |
| **4** | `workspace/pool.ts` + `store.ts`（建表 / 批量写 / 读页 / DROP），验证 1,000 行写入耗时 | 1,2 | 写入 1,000 行 ≤ 30ms（本地 PG 16） |
| **5** | `execute_sql` 落盘改造：**每次成功都持久化**、`runId` 新格式、`isComplete/truncatedByMaxRows`、降级、删 `result-cache` | 3,4 | 现有 tools 测试改写后全绿；`read_query_result` 新返回形态 |
| **6** | `registry.ts` + `refs.ts`：`resolveRunAccess` / `expandResultRefs` / ②.5 接入 | 5 | `abi://` 引用可跑；三种写法等价；跨源引用被拒 |
| **7** | ⑥.5 护栏 + ⑥.6 `SELECT *` 列清单改写：`TRUNCATED_SOURCE` / `MASKED_KEY_JOIN` / `CACHE_EXPIRED` 接入 retry 分类（UNFIXABLE 不重试） | 6 | 原方案 §9 的验收 1–7（去掉 saveAs 相关）、10（改由 list_query_runs 找回） |
| **8** | `list_query_runs` + `system-prompt.ts` 多步纪律 + MCP `instructions` | 5 | 10 个工具在 `tools/list` 里齐全 |
| **9** | GC（lazy + cron 端点）+ 配额 | 5 | 造 300 张表触发配额淘汰；过期表被 DROP 而台账仍在 |
| **10** | 文档：更新 `mcp-tools-design.md` T8/T9 小节、README 部署章节（PG 依赖）、本文置为「已实施」 | 全部 | — |

**观察点**（不要等验收才发现）：每步跑一次 `npx tsc --noEmit`；第 5 步之后必须跑
`db/ecom/eval/run.ts` 看评测集通过率有无回退 —— 结果链路是本轮改动的主战场。

**相对初稿的步骤变化**：没有「saveAs 命名」相关步骤了；第 6 步的解析键从 `(user, name)`
简化为 `runId`，因此第 6 步可以直接引用第 5 步产出的任何 `runId`，闭环更短。

---

## 9. 与原方案的差异汇总（给评审看）

| 项 | 原方案 | 本文 |
| --- | --- | --- |
| 中间结果载体 | 进程内 Map（一期 SQLite `saved_results`） | **PG 表 `run_cache.<runId>`** |
| 结果命名 | `saveAs` 显式命名 + 30 分钟 TTL | **不命名**：每次执行都持久化，`runId` 即名字 |
| 引用展开方式 | 内联 `UNION ALL SELECT` CTE（1 MB 上限） | **改写为 `run_cache."<runId>"`，数据不进 SQL** |
| 单结果集上限 | 5,000 行 / 200 列 / SQL 1 MB | **1,000 行**（`maxRows` 上限）/ 200 列；无 SQL 长度问题 |
| TTL | 30 分钟（中间结果） | 24 小时（与 `read_query_result` 统一） |
| 作用域 | 用户 + 凭证 + 名字 | **仅用户**（无名字即无覆盖） |
| 租户隔离 | 应用层 `user_id` 校验 | 应用层注册表 + **PG RLS 强制** |
| 列语义 | `columns[].role` | **保留**，写进 `columns_json` |
| 错误码 | `step_ref_missing/expired/too_large` | `not_found` / `CACHE_EXPIRED` / `TRUNCATED_SOURCE` / `MASKED_KEY_JOIN` / `CROSS_SOURCE_REF`，全部进 `shouldRetryExecution` 分类 |
| 「找回中间结果」 | 名字（`abi://step1`） | **`list_query_runs` 按时间列历史**（取消命名后的补偿） |
| `export_result` | 有 | **不在本文范围**，按原方案 §6 单独排期；它与本方案共享 `runId`，签名 URL 直接指向 `run_cache` 表读取 |

---

## 10. 已知限制（明确接受）

1. **差分校验失效**：mask 列可被逐位推断 —— 与原方案 §6.2 一致的已接受风险。
2. **单用户配额是硬淘汰**：超配额时淘汰该用户最旧的结果表，正在用的引用可能瞬时报 `CACHE_EXPIRED`。
   提示语会说明「配额淘汰」，避免模型误判为 bug。
3. **`MIN/MAX` 在截断表上也一并拒绝**（§3.4），牺牲一点便利换规则一致性。
4. **1,000 行上限**：更大的中间结果只能「先聚合 / 回原库分页」，不能全量物化。
   这是用户选择的上限；若日后需要放宽，只需改 Zod max 与工具描述，存储层无需改动。
5. **workspace 依赖 PG**：部署多一个组件。空 `ABI_WORKSPACE_URL` 时**整体降级**——
   所有查询 `cached=false`、多步分析不可用、`read_query_result` 返回 `cache_expired` + 原 SQL。
   开发/演示环境允许这样跑。
6. **跨源多步**（A 在 ClickHouse、B 需要 MySQL）不支持：结果都在 PG 里，B 只能读 `abi://`。
   这是设计稿「workspace 是独立库」的自然结果，也与「数据不出服务端」一致。
7. **PG 的 `postgres` 库未收 CONNECT**：`setup-workspace.ts` 只对 `mcp_workspace` 与 `template1`
   收回了 PUBLIC 的 CONNECT，`postgres` 库保持不动（那是 DBA 运维入口）。
   若实例上还有别的业务库，运维侧应对它们执行同样的 `REVOKE CONNECT ON DATABASE <db> FROM PUBLIC`，
   否则 runner 连过去仍可读 `pg_catalog`（读不到业务数据，但能摸到库结构）。
8. **`runId` 成为唯一名字**：模型必须**准确复述**它（10 位 `[0-9a-z]`，无校验位）。
   缓解：① `abi://` 前缀让拼错的形态更显眼；② 拼错/不存在一律 `not_found`，提示里主动附
   `list_query_runs` 的用法；③ `expiredRun` 自愈信息里原样带出正确的 `runId`。
