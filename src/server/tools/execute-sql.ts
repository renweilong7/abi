/**
 * T8 · execute_sql —— **唯一的 SQL 执行网关**
 *
 * 执行前管线（不可绕过，设计文档 §3 T8）：
 *
 *   Agent SQL
 *     ↓ ① sql-fixup：中文标识符引号修复（方言感知）
 *     ↓ ② schema 限定：裸表名 → schema.table（ClickHouse / PG）
 *     ↓ ①.5 派生字段展开（现状在 ② 之后，保持不变）
 *     ↓ ③ guard：DDL/DML 拦截 + 表级权限 + blockedColumns + 系统库 + 自动 LIMIT
 *     ↓ ④ scope rewrite（行级）：rowRules → WHERE 注入（源表子查询下推）
 *     ↓ ⑤ scope rewrite（列级）：mask → 替换为 '******'
 *     ↓ ⑥ default filter 注入：enforceDefaultFilters → 最内层查询块
 *     ↓ ⑦ 执行 → 结果物化成 PG 表 → query_runs 台账 → 审计日志
 *
 * ## 多步分析（docs/multi-step-analysis-landing.md）
 *
 * 每次**成功执行都会持久化**结果（`runId` 即中间结果的名字，不再有 saveAs）。
 * 落盘失败只降级（`cached=false`），绝不让查询本身失败。
 *
 * 错误处理：复用 sql-retry.ts 的 classifyError，FIXABLE（语法错、列名拼错）返回修复建议，
 * Agent 可以修正 SQL 重新调用，不需要特殊重试协议；UNFIXABLE（权限、超时）直接拒绝。
 */
import { z } from "zod";
import { db } from "@/server/db";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { datasources, objects } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { newId } from "@/lib/utils";
import { tableAllowed } from "@/server/policy/access";
import { loadRecallEnabledIds } from "./access-scope";
import { applyRowRules, scanFromTables } from "@/server/policy/scope";
import { guardSql } from "@/server/sql/guard";
import { fixChineseIdentifiers } from "@/server/sql/fixup";
import { buildSchemaIndex, qualifyTableRefs } from "@/server/sql/qualify";
import { loadDefaultFilters } from "@/server/govern/default-filter";
import { getSettings } from "@/server/settings";
import { checkJoins, loadJoinGovernance, loadWorkspaceJoinGovernance, type JoinCheck } from "@/server/govern/join-check";
import { logAudit } from "@/server/audit";
import { shouldRetryExecution } from "@/server/sql/retry";
import { withTimeout, type Dialect, type Driver } from "@/server/connectors";
import type { AppliedFilters, AppliedMasks } from "@/server/policy/scope";
import { ToolError, type ToolContext } from "./context";
import {
  expandSelectStar,
  findMaskedMisuse,
  hasAggregate,
  hasJoin,
  replaceResultRefs,
  scanResultRefs,
} from "./refs";
import { resolveRunMeta } from "./result-runs";
import { buildResultProfile, describeProfileScope, type ResultProfile } from "./result-profile";
import { CACHE_SCHEMA } from "./refs";
import { gcExpiredRuns, reserveSlot } from "@/server/workspace/gc";
import { rankError, type RankedError } from "./error-codes";
import {
  bulkInsert,
  createResultTable,
  dropResultTable,
  resolveResultColumns,
  runModelSql,
  type ResultColumn,
} from "@/server/workspace/store";
import { workspaceStatus } from "@/server/workspace/pool";
import { typeNameFromCode } from "@/server/workspace/types";
import { RESULT_TTL_SECONDS, registerRunRow, type SourceTableRef } from "./result-runs";
import { EXPORT_MAX_ROWS, buildExportSql, looksAggregated } from "@/server/export/sql";

export const executeSqlInput = z.object({
  datasourceId: z.string().describe("数据源 ID；对已有结果做二次计算时填 'workspace'"),
  sql: z.string().min(1).describe("要执行的 SELECT / WITH 查询（单条语句）"),
  maxRows: z.number().int().min(1).max(1000).optional().describe("最大持久化及返回行数；缺省用平台管理员配置的全局上限，硬上限 1000"),
  previewRows: z
    .number()
    .int()
    .min(0)
    .max(100)
    .default(20)
    .describe(
      "内联返回的预览行数，默认 20，最大 100。0 表示不返回任何行（只给 profile）。" +
        "结果超过 previewRows 时会附带 profile（空值数 / 去重基数 / 数值列 min-max / 小基数文本列的 top3），" +
        "帮助你在不读全部数据的情况下判断结果形状；需要具体明细时用 datasourceId=workspace 查 abi://<runId>",
    ),
  dryRun: z
    .boolean()
    .optional()
    .describe("为 true 时只跑改写 + EXPLAIN：返回改写后的 SQL 与估算扫描行数/计划，不拉取任何数据（默认 false）"),
  purpose: z
    .enum(["preview", "export"])
    .default("preview")
    .describe(
      "本次查询的目的。默认 preview（看看结果 / 出结论）。" +
        "用户要「导出 / 下载 / 全部明细 / 完整数据」时填 export：" +
        "此时 SQL 必须是明细查询（不要 GROUP BY 聚合），时间范围按用户说的完整写全，不要自己缩成单日或抽样，" +
        "也不要自己 LIMIT 截断 —— 下一次调用 export_data 就能把这条查询的全量（不受 1000 行限制）导出成文件。" +
        "本工具本身在两种目的下都只返回前 maxRows 行，export 只是把这版 SQL 记为「可导出」。",
    ),
  label: z.string().max(128).optional().describe("可选：简短标注本次查询目的，便于 list_query_runs 快速辨认"),
}).strict();

export type ExecuteSqlInput = z.infer<typeof executeSqlInput>;

/**
 * 内部调用选项（工具表里不暴露）。
 *
 * `chart`：看板取数。走完全相同的安全改写链，但不写 `query_runs`、不物化结果、
 * 不分页、不返回 profile —— 图表需要的是一份完整的、≤ maxRows 的图数据。
 */
export type ExecuteSqlOptions = {
  chart?: boolean;
};

/** `workspace` 是虚拟数据源 id：代表「对已有结果表做二次计算」 */
export const WORKSPACE_DATASOURCE = "workspace";

export type ExecuteSqlOutput = {
  /** 本次执行 ID；结果已落盘时它也是 `abi://<runId>` 的引用名 */
  runId: string;
  status: "success" | "error";
  error?: {
    /** 失败分类码（列表见 error-codes.ts），空白表示未分类 */
    code: string;
    message: string;
    /** 错误可修复性判定：FIXABLE 时可以改 SQL 重试 */
    verdict: "FIXABLE" | "UNFIXABLE";
    hints: string[];
    /** 仅 CACHE_EXPIRED：原查询信息，供模型先重跑恢复 */
    expiredRun?: { runId: string; datasourceId: string; inputSql: string; sourceRunIds: string[] };
  };
  columns?: ResultColumn[];
  /**
   * 前 `previewRows` 行数据（**任何情况下都 ≤100**，落盘失败也一样）。
   * `rows.length < totalRows` 说明没看全：看形状用 `profile`，
   * 要明细用 `abi://<runId>`，要全量文件用 `export_data`。
   */
  rows?: Record<string, unknown>[];
  /**
   * 本次结果表的行数（≤ maxRows）。
   *
   * **判断「看全没有」就用它**：`rows.length < totalRows` 说明上面的 rows 只是前几行。
   * 要看具体明细，用 `datasourceId='workspace'` + `abi://<runId>` 再查一次
   * （结果已持久化，数据不用搬进上下文）。没有独立的 hasMore —— 它能由这两个数推出来，
   * 多一个字段只会让「少给几行」被误读成「源库还有更多」（那是 isComplete 的事）。
   */
  totalRows?: number;
  /**
   * 结果的形状摘要。**只在 `totalRows > previewRows`（没看全）时出现**，
   * 全部行都已内联时不给（那时候 rows 本身就是全部信息）。
   *
   * 落盘与否都会生成：`cached=false` 时它是在没有 `abi://` 可以查的情况下的**唯一**形状信息。
   * `scope=truncated` 时统计只代表前 maxRows 行，min/max 已省略，不能当全局结论。
   */
  profile?: ResultProfile;
  /** 未被 maxRows 截断；false 表示原库还有更多数据 */
  isComplete?: boolean;
  /** == !isComplete，保留独立字段便于模型按名理解 */
  truncatedByMaxRows?: boolean;
  maskedColumns?: string[];
  /**
   * 结果是否已落盘（false = 降级：无法翻页、无法用 `abi://` 引用、也无法 `export_data`）。
   *
   * false 时 `rows` 仍只给前 `previewRows` 行 —— 不会因为落盘失败就把全部行塞进上下文。
   */
  cached?: boolean;
  durationMs?: number;
  /** 安全闸门应用的改写信息 */
  appliedRewrites: {
    rowFilters: AppliedFilters[];
    columnMasks: AppliedMasks[];
    defaultFilters: { table: string; sql: string }[];
    limitAppended: boolean;
    /** workspace 查询解析到的上游 runId */
    resolvedRefs?: string[];
  };
  /** 实际执行的 SQL（改写后） */
  executedSql: string;
  warnings: string[];
  /** JOIN 是否落在治理关系内（只陈述事实，判定交给模型） */
  joinChecks?: JoinCheck[];
  /** dryRun=true 时的 EXPLAIN 结果（不执行、不取数） */
  dryRun?: {
    ok: boolean;
    estimatedRows?: number;
    plan: string;
    error?: string;
  };
  /**
   * 这条结果能否导出成文件（不受 1000 行限制）。
   *
   * true 时下一步调 `export_data(runId)` 即可把**同一条查询的全量**导出。
   * 不能导出的情况：结果来自中间结果的二次计算、或 SQL 无法确定导出边界 —— 见 `exportHint`。
   */
  exportable?: boolean;
  /**
   * 是否可按**逐行明细**导出（purpose=export 且 SQL 不含聚合）。
   * false 但 `exportable=true` 时，导出的仍是聚合结果 —— 提醒用户「这是汇总结论」。
   */
  exportReady?: boolean;
  /** 导出的一句话说明（模型可以直接转述给用户） */
  exportHint?: string;
};

export async function executeSql(input: ExecuteSqlInput, ctx: ToolContext, opts: ExecuteSqlOptions = {}): Promise<ExecuteSqlOutput> {
  const chartMode = opts.chart === true;
  /** 平台管理员配置的全局限额：问数与看板共用；schema 的 1000 仍是硬上限 */
  const querySettings = await getSettings();
  const allowedMaxRows = querySettings.query.maxRows;
  const maxRows = Math.min(input.maxRows ?? allowedMaxRows, allowedMaxRows, 1000);
  /** 内联预览行数：zod 已给默认值 20；落盘失败时忽略它（那时全量返回是唯一的数据来源） */
  const previewRows = chartMode ? maxRows : Math.min(input.previewRows ?? 20, 100);
  const startedAt = Date.now();
  /** 本次查询的目的：`export` 表示「用户要导出全量」，见下方 `exportCapable` 的说明 */
  const purpose = input.purpose ?? "preview";

  /* ================================================================ 第 0 步：分流 */
  const isWorkspace = input.datasourceId === WORKSPACE_DATASOURCE;

  /* ---- 数据源与权限（workspace 模式没有物理数据源） */
  let visible: (typeof objects.$inferSelect)[] = [];
  let allowedTables: { schema: string; name: string }[] = [];
  let blockedColumns: string[] = [];
  let dialect: Dialect = "postgres";
  let driver: Driver | null = null;
  /** 物理数据源名（台账观测用；workspace 模式为空） */
  let datasourceName = "";

  if (!isWorkspace) {
    const [ds] = await db.select().from(datasources).where(eq(datasources.id, input.datasourceId)).limit(1);
    if (!ds) throw new ToolError(`数据源 ${input.datasourceId} 不存在`, "not_found", ["先用 list_datasources 确认 datasourceId"]);
    datasourceName = ds.name;
    const resolved = await ctx.driver(input.datasourceId);
    driver = resolved.driver;
    dialect = resolved.dialect;
  } else {
    /**
     * workspace 模式：不连任何物理数据源，只用 PG 的 runner 账号。
     * 方言固定 postgres —— 结果表就长在 PG 里。
     */
    const ws = await workspaceStatus();
    if (!ws.enabled) {
      throw new ToolError(`结果工作区不可用：${ws.reason}`, "internal", [
        "多步分析需要对结果做二次计算，当前部署没有启用结果工作区",
        "请改用 datasourceId=<物理数据源>，在一条 SQL 里完成计算",
      ]);
    }
  }

  const plan = isWorkspace ? null : await ctx.accessPlan(input.datasourceId);

  if (!isWorkspace) {
    /**
     * 闸门白名单 = 用户有权访问 **且已纳入问数** 的表。
     *
     * 「纳入问数召回」（`objects.enabled`，默认 1）是治理人员对「这张表准不准用来回答业务问题」
     * 的明确表态，执行层必须与检索层同口径——否则会出现「搜不到但能写 SQL 查」的裂缝，
     * 治理人员移出一张错误的表也就不起作用了。
     */
    const recallEnabled = await loadRecallEnabledIds([input.datasourceId]);
    visible = (
      await db
        .select()
        .from(objects)
        .where(and(eq(objects.datasourceId, input.datasourceId), eq(objects.missing, 0)))
    ).filter((o) => recallEnabled.has(o.id) && tableAllowed(plan!, `${o.schemaName}.${o.name}`, o.name));

    /** 闸门 / 库限定用的表清单：schema + name */
    const disabledCols = (await loadColumnsOfObjects(visible.map((o) => o.id))).filter((c) => c.enabled === 0);
    blockedColumns = disabledCols.map((c) => {
      const o = visible.find((x) => x.id === c.objectId)!;
      return `${o.name}.${c.name}`;
    });
    /** 闸门 / 库限定用的表清单：schema + name */
    allowedTables = visible.map((o) => ({ schema: o.schemaName, name: o.name }));
  }

  const rewrites: ExecuteSqlOutput["appliedRewrites"] = {
    rowFilters: [],
    columnMasks: [],
    defaultFilters: [],
    limitAppended: false,
  };

  /* ================================================================ ① 标识符修复 */

  let sql = input.sql.trim();
  const fixup = fixChineseIdentifiers(sql, dialect);
  if (fixup.fixed.length > 0) sql = fixup.sql;

  /* ================================================================ ② schema 限定 */

  const schemaIndex = buildSchemaIndex(allowedTables);
  const qualified = qualifyTableRefs(sql, dialect, schemaIndex);
  if (qualified.added.length > 0) sql = qualified.sql;

  /* ================================================================ ②.5 业务口径不参与 SQL 改写
   *
   * **这里曾经是 `expandDerivedFields()`**：把 SQL 里出现的指标名称（`SELECT 客单价`）
   * 就地替换成编译后的公式。该机制已整体下线（docs/business-definitions-design.md §2.3 / §3）：
   *
   *   - 按名称扫描分不清「业务口径引用」「物理列名」与「SQL 别名」，
   *     列名恰好和口径名相同时会被静默改写成一个完全不同含义的表达式；
   *   - 替换发生在闸门之前，模型因此永远看不到自己写的 SQL 实际变成了什么。
   *
   * 现在业务口径只是**语义依据**：模型从 `search_assets` 读到定义与输入绑定后，
   * 自己把它们翻译成标准 SQL（`SUM(...)` / `CASE WHEN ...`），原样交给闸门校验与执行。
   * 所以这里没有任何改写步骤 —— 这不是遗漏，**不要加回来**。
   */

  /* ================================================================ ②.5b 结果表引用
   *
   * 把 `abi://<runId>` / `run_cache."<runId>"` / 裸 `run_xxx` 统一改写为 `run_cache."<runId>"`。
   *
   * **为什么必须在 guard 之前**：`referencedTables()` 会在 `:` 处把 `abi://run_x` 截成表名 `abi`，
   * 闸门随即报「引用了未授权的表：abi」。改写之后闸门只会看到 `run_cache.<runId>`，
   * 而那个前缀是显式放行的（放行前提：这里已经做完注册表校验）。
   *
   * 注册表校验（存在 / 归属 / 状态 / 过期）在下面逐条做，**比白名单更严**。
   */
  const resultRefs = scanResultRefs(sql, { workspace: isWorkspace });
  if (resultRefs.length > 0) {
    if (!isWorkspace) {
      /**
       * 物理源查询里出现结果表引用 = 跨源。不允许：
       * 结果表在 workspace 库，物理源是另一套方言（ClickHouse / MySQL），根本连不上。
       */
      throw new ToolError(
        `不能在这里引用中间结果（${resultRefs[0]!.raw}）：本查询走的是物理数据源 ${input.datasourceId}`,
        "guard_blocked",
        [
          "对中间结果做二次计算时，datasourceId 必须填 'workspace'",
          "跨数据源的多步计算请拆成两次 execute_sql",
        ],
      );
    }
    const resolved: string[] = [];
    for (const ref of resultRefs) {
      const hit = await resolveRunMeta(ref.runId, ctx.user.id);
      if (!hit.ok) {
        // 不区分「不存在」与「别人的」：防枚举
        throw new ToolError(`找不到结果 ${ref.runId}（可能已过期或不属于当前用户）`, "not_found", [
          "runId 必须来自 execute_sql 的返回",
          "用 list_query_runs 可以找回最近的 runId",
        ]);
      }
      if (hit.expired) {
        // 过期是可修复的：带上原 SQL，模型可以立刻重跑恢复
        return {
          runId: "",
          status: "error",
          error: {
            code: "CACHE_EXPIRED",
            message: `引用的结果 ${ref.runId} 已过期被清理`,
            verdict: "FIXABLE",
            hints: [
              `先重新执行上一步（datasourceId=${hit.run.datasourceId}），再用新的 runId 引用`,
              "重跑时保持同样的 SQL，不要改口径",
            ],
            expiredRun: {
              runId: hit.run.runId,
              datasourceId: hit.run.datasourceId,
              inputSql: hit.run.inputSql,
              sourceRunIds: hit.run.sourceRunIds,
            },
          },
          appliedRewrites: rewrites,
          executedSql: sql,
          warnings: [],
        };
      }
      resolved.push(ref.runId);
    }
    sql = replaceResultRefs(sql, resultRefs);
    rewrites.resolvedRefs = [...new Set(resolved)];
  }

  /**
   * 血统：本次查询最终读到的物理源表。
   *
   * 必须在这里算（`resolvedRefs` 已就绪、且早于写台账的每一条路径），
   * 成功与失败都记——失败的查询也消耗了这些表，排查时同样需要。
   */
  const sourceTables = await resolveSourceTables(isWorkspace, sql, ctx, visible, rewrites.resolvedRefs ?? []);

  /* ================================================================ ②.6 JOIN 治理校验
   *
   * 「这条 SQL 的 JOIN 是否落在治理关系内」。放在闸门之前、用改写后的 SQL（表名已限定、派生字段已展开），
   * 此时 `scanFromTables` 拿到的引用最干净。
   *
   * only 出 warning、不拦截：治理覆盖率不可能是 100%，硬拦会把正常查询打死。
   *
   * 工作区模式额外需要「runId → 物理表」的逐个映射（`sourceTables` 是合并去重后的集合，
   * 丢了「哪个 run 来自哪些表」这层关系），所以这里按上游 run 单独查一次。
   */
  const joinCheck = isWorkspace
    ? await (async () => {
        const upstreamIds = rewrites.resolvedRefs ?? [];
        const upstream = await Promise.all(upstreamIds.map((id) => resolveRunMeta(id, ctx.user.id)));
        const runIdToTables = new Map<string, string[]>();
        const dsIds = new Set<string>();
        for (const u of upstream) {
          if (!u.ok || u.expired) continue;
          runIdToTables.set(u.run.runId, u.run.sourceTables.map((t) => t.name));
          for (const t of u.run.sourceTables) dsIds.add(t.datasourceId);
        }
        return checkSqlJoins(input.datasourceId, sql, {
          datasourceIds: [...dsIds],
          runIdToTables,
        });
      })()
    : await checkSqlJoins(input.datasourceId, sql);

  /* ================================================================ ③ 安全闸门 */

  const guarded = guardSql(sql, dialect, { allowedTables, blockedColumns, allowSchemaPrefixes: [CACHE_SCHEMA] }, maxRows);
  if (!guarded.ok) {
    // 闸门拦截是确定性拒绝：重试同一写法没有意义
    throw new ToolError(`SQL 安全检查未通过：${guarded.reason}`, "guard_blocked", [
      "只允许单条 SELECT / WITH 查询",
      "只能访问 list_datasources / search_assets 里出现过的表",
      "不要引用已停用的字段",
    ]);
  }
  sql = guarded.sql;
  const warnings: string[] = [...guarded.warnings, ...joinCheck.warnings];
  rewrites.limitAppended = guarded.warnings.some((w) => w.includes("自动追加"));

  /* ================================================================ ④⑤ 行级 / 列级 */

  const { byKey: defaultFilters } = isWorkspace
    ? { byKey: new Map() }
    : await loadDefaultFilters(input.datasourceId, dialect);
  const rewritten = applyRowRules(dialect, sql, plan?.scope ?? { roles: [], scopes: [] }, input.datasourceId, {
    defaultFilters,
  });
  sql = rewritten.sql;
  rewrites.rowFilters = rewritten.filters;
  rewrites.columnMasks = rewritten.masks;
  /* ================================================================ ⑥ 默认筛选（已在 applyRowRules 内完成） */

  rewrites.defaultFilters = rewritten.enforced.map((f) => ({ table: f.table ?? "", sql: f.sql ?? "" }));

  if (rewritten.blocked.length > 0) {
    throw new ToolError(`字段 ${rewritten.blocked.join("、")} 受数据范围保护，不允许查询`, "forbidden", [
      "用 get_table_detail 查看该表可用的列",
    ]);
  }

  /* ================================================================ ⑥.7 导出快照
   *
   * **这里就是「导出用的那一版 SQL」**：④⑤⑥ 全部走完（行级过滤、列级脱敏、表级默认筛选都已在 SQL 文本里），
   * 而 ③ 的探针 LIMIT（1000）也已经在文本里 —— 导出侧只需把那个 LIMIT 换成导出上限就能流式重跑。
   *
   * 为什么不让导出侧拿 inputSql 重跑：那样等于把 ①~⑥ 整条改写链在导出路径上再实现一遍，
   * 任何一处不一致都是越权 / 脱敏失效。这里存下**已经决策完的文本**，导出只做一件事：换 LIMIT。
   *
   * 不导出的三种情况（`exportCapable=false`）：
   *   - 结果来自对中间结果的二次计算（workspace）：`abi://` 引用无法在导出侧复原
   *   - dryRun：根本没执行，也就没有可导出的结果
   *   - SQL 里没有顶层 LIMIT 且不是 export 目的（极少见；导出侧会整体包一层兜底）
   */
  const isAggregateQuery = looksAggregated(sql, dialect);
  /**
   * 导出 SQL = 把探针 LIMIT（`maxRows`）换成导出上限。之所以现在就换好存下来，
   * 是为了让导出侧「拿到的文本就是要执行的文本」—— 它不需要再理解任何改写逻辑。
   */
  /**
   * 探针值 = `maxRows + 1`（`guardSql` 自动追加的那个数，见 guard.ts 的说明）。
   * 导出时把它换成导出上限；模型自己写的 LIMIT 不受影响。
   */
  const exportSqlText = isWorkspace || chartMode ? "" : buildExportSql(sql, dialect, EXPORT_MAX_ROWS, maxRows + 1);
  const exportCapable = !chartMode && !isWorkspace && exportSqlText !== "";
  /**
   * 「可当**明细**导出」：用户明确要导出（purpose=export）且 SQL 不是聚合。
   * 聚合结果**照样允许导出**（用户可能就是要汇总表），只是标记出来，
   * 让前台与 export_data 能说清楚「这是汇总结论，不是逐行明细」。
   */
  const exportReady =
    exportCapable && purpose === "export" && !isAggregateQuery && !isWorkspace;

  if (purpose === "export") {
    /**
     * 导出目的的引导性提醒（不拦截）：这三条是模型最容易犯、且结果**看起来正常**的错误。
     */
    if (!exportCapable) {
      warnings.push(
        "本次结果来自对中间结果的二次计算，不能导出（导出只支持直接查物理数据源的 SQL）；要导出请回原库用一条 SQL 直接查",
      );
    } else if (isAggregateQuery) {
      warnings.push(
        "本次是聚合查询（含 GROUP BY 或聚合函数）：导出会得到汇总结论，不是逐行明细；用户要明细请去掉聚合再来",
      );
    }
    if (exportCapable && exportSqlText.length >= 19_500) {
      warnings.push("SQL 过长，导出时会被截断保存，可能无法导出；建议缩短 SQL");
    }
  }

  /* ================================================================ ⑥.5 语义护栏
   *
   * 引用中间结果时，有两类错误是「SQL 语法完全正确、结果却一定错」的：
   *   1. 拿**被截断**的中间表做全量聚合 / JOIN —— 数对不上，而且没人看得出
   *   2. 拿**被脱敏**的列做关联键 / 分组键 —— 全部 `'******'`，直接笛卡尔积
   * 这两种必须在执行前拦下，否则给用户的是「看着很像真的」的错答案。
   */
  if (isWorkspace && rewrites.resolvedRefs && rewrites.resolvedRefs.length > 0) {
    const upstream = await Promise.all(rewrites.resolvedRefs.map((id) => resolveRunMeta(id, ctx.user.id)));
    const truncated = upstream.filter((u) => u.ok && !u.expired && !u.run.isComplete).map((u) => (u.ok ? u.run : null));
    const wantsFullScan = hasAggregate(sql) || hasJoin(sql);
    if (truncated.length > 0 && wantsFullScan) {
      const first = truncated[0]!;
      return {
        runId: "",
        status: "error",
        error: {
          code: "TRUNCATED_SOURCE",
          message:
            `中间结果 ${first.runId} 只保存了前 ${first.totalRows} 行（原库还有更多数据），` +
            `不能直接拿它做聚合或关联，否则结果会偏小。`,
          verdict: "UNFIXABLE",
          hints: [
            "全量聚合 / 跨表关联请回到原物理数据源，用一条 SQL 直接算（不要经过中间结果）",
            `如果只是要看前 ${first.totalRows} 行的分布，去掉聚合与 JOIN 后再查`,
          ],
        },
        appliedRewrites: rewrites,
        executedSql: sql,
        warnings: [],
      };
    }

    const masked = [...new Set(upstream.flatMap((u) => (u.ok ? u.run.maskedColumns : [])))];
    const misuse = findMaskedMisuse(sql, masked);
    if (misuse) {
      return {
        runId: "",
        status: "error",
        error: {
          code: "MASKED_KEY_JOIN",
          message: `脱敏列 ${misuse} 不能用作关联键、分组键或聚合对象：它的值全部是 '******'，结果会失真。`,
          verdict: "FIXABLE",
          hints: [
            "换一个未脱敏的键（如订单号、客户 id、日期）做关联或分组",
            "如果确实需要按该维度统计，请回原库用单条 SQL 计算，不要经过中间结果",
          ],
        },
        appliedRewrites: rewrites,
        executedSql: sql,
        warnings: [],
      };
    }
  }

  /* ================================================================ ⑥.6 workspace 的 SELECT *
   *
   * 结果表里有 `_abi_user` 租户列。`SELECT *` 会把它吐给模型，既暴露内部结构，
   * 也让返回列与 columns[] 对不上。能安全展开时就展开（只处理单表简单形态）。
   */
  if (isWorkspace && rewrites.resolvedRefs && rewrites.resolvedRefs.length > 0) {
    const colMap = new Map<string, string[]>();
    for (const id of rewrites.resolvedRefs) {
      const hit = await resolveRunMeta(id, ctx.user.id);
      if (hit.ok) colMap.set(id, hit.run.columns.map((c) => c.name));
    }
    sql = expandSelectStar(sql, colMap);
  }

  /* ================================================================ ⑥.5 dryRun */

  /**
   * dryRun：走完全部改写，然后**只跑 EXPLAIN**，不拉数据、不落盘。
   *
   * 目的：让模型在真正执行前验证 SQL 是否可跑、会不会全表扫描。
   * 用 EXPLAIN（不是 EXPLAIN ANALYZE）：不真实执行，拿的是**估算**行数与计划树，
   * 因此对源库没有额外负载 —— 这正是不放在独立工具里、而是挂在 execute_sql 上的代价与收益平衡点。
   */
  if (input.dryRun === true) {
    if (!driver) {
      throw new ToolError("workspace 模式不支持 dryRun", "invalid_input", ["去掉 dryRun 直接执行，或改用物理数据源"]);
    }
    const dry = await explainSql(driver, dialect, sql);
    return {
      runId: "",
      status: dry.ok ? "success" : "error",
      ...(dry.ok
        ? {}
        : {
            error: {
              code: "EXPLAIN_FAILED",
              message: `EXPLAIN 失败：${dry.error}`,
              verdict: "FIXABLE" as const,
              hints: ["检查表名与字段是否存在"],
            },
          }),
      appliedRewrites: rewrites,
      executedSql: sql,
      warnings,
      joinChecks: joinCheck.checks,
      dryRun: dry,
    };
  }

  /* ================================================================ ⑦ 执行 */

  /**
   * lazy GC：每次真正执行前顺手清一批过期表（fire-and-forget）。
   * 单实例部署靠它就够了；多实例另有 `/api/cron/gc`。
   */
  if (!chartMode) void gcExpiredRuns({ limit: 20 }).catch(() => {});

  const runId = newId("run").slice(0, 14); // run_[0-9a-z]{10}
  try {
    const result = driver
      ? await withTimeout(driver.execute(sql, { timeoutMs: 60_000, maxRows: maxRows + 1 }), 65_000, "查询超时")
      : await runModelSql(sql, ctx.user.id, maxRows + 1);
    const durationMs = Date.now() - startedAt;

    /**
     * `maxRows + 1` 的约定（设计文档 §3.4）：
     * 取回行数 > maxRows 说明**原库还有更多**，我们截掉多取的那一行落盘，
     * 并把 `isComplete` 置 false。用户自己写了更小的 LIMIT 时不会触发这条。
     */
    const rawRows = result.rows;
    const truncatedByMaxRows = rawRows.length > maxRows || result.truncated === true;
    const rows = rawRows.slice(0, maxRows);
    const isComplete = !truncatedByMaxRows;
    if (truncatedByMaxRows) warnings.push(`结果达到上限 ${maxRows} 行，原库还有更多数据未取；isComplete=false`);

    /**
     * 列类型解析：驱动 oid → 元数据 → 样本推断（store.ts 的三级链）。
     * 元数据按**列名**匹配（驱动给的列名 = 源库列名，别名除外）。
     */
    const knowTypes = isWorkspace ? new Map<string, string>() : await loadColumnTypes(input.datasourceId, visible);
    const columns = resolveResultColumns(
      result.columns.map((c) => ({
        name: c.name,
        type: translateTypeCode(dialect, c.type),
      })),
      rows,
      knowTypes,
    );

    /* ---- 落盘（失败只降级）。图表取数不落盘、不写台账 */
    const cached = chartMode
      ? false
      : await persistResult({
          runId,
          userId: ctx.user.id,
          columns,
          rows,
          warnings,
        });

    /* ---- query_runs 台账：成功与降级都写，失败由 catch 写。图表取数跳过 */
    if (!chartMode) {
      await registerRunRow({
        runId,
        userId: ctx.user.id,
        scopeKey: ctx.scopeKey ?? "",
        conversationId: ctx.conversationId ?? null,
        turnId: ctx.turnId ?? "",
        datasourceId: input.datasourceId,
        datasourceName,
        label: input.label ?? "",
        inputSql: input.sql,
        executedSql: sql,
        columns,
        maskedColumns: [...new Set(rewrites.columnMasks.map((m) => m.column))],
        totalRows: rows.length,
        isComplete,
        cacheActive: cached,
        status: "success",
        errorCode: "",
        errorMessage: "",
        durationMs,
        sourceRunIds: rewrites.resolvedRefs ?? [],
        sourceTables,
        contextUsed: { origin: ctx.origin, rewrites },
        exportSql: exportSqlText,
        exportReady,
      });
    }

    /**
     * 内联行数上限（硬约束）：**任何情况下都不超过 `previewRows`**。
     *
     * 两种情形都走这一条：
     *   - 落盘成功：其余行用 `abi://<runId>` 在 workspace 里再查，数据不必进上下文；
     *   - **落盘失败**：原来这里给 `inline = rows`（最多 1000 行全塞进上下文）。一次 30 列 × 1000 行
     *     ≈ 数 MB JSON，足以撑爆模型上下文与 MCP 客户端的消息上限 —— 而落盘失败恰恰是
     *     工作区异常、配额打满时最容易发生的。改成「行数 + 前 previewRows 行 + 明确提示」，
     *     用户还能用导出 / 重新执行拿到全量，比塞满更有用。
     */
    const inline = chartMode ? rows : rows.slice(0, previewRows);
    const withheld = rows.length - inline.length;
    if (!chartMode && !cached && withheld > 0) {
      /**
       * 降级提示必须自己说清楚「还有多少行没给你、去哪拿」。
       * 不说的话，模型看到 20 行会当成全部，或在另一条路径上被
       * `TRUNCATED_SOURCE` 之外的场景误导成「数据就这么多」。
       */
      warnings.push(
        `结果没有落盘，本次只内联返回前 ${inline.length} 行（共 ${rows.length} 行，还有 ${withheld} 行未返回，无法翻页也无法用 abi:// 引用）` +
          `；需要全部数据请让用户导出，或用同样的 SQL 重新执行（可调小 SELECT 列数 / 时间范围以降低体积）`,
      );
    }

    /**
     * profile **只在看不全时生成**：全部行已经内联时，再给一份统计只是重复信息。
     *
     * 落盘失败时**也要生成** —— 它现在是模型判断「这 1000 行长什么样」的唯一依据
     * （以前靠把全部行塞进上下文，现在没有那个通道了）。`scope` 会如实标注统计口径。
     */
    const profile =
      !chartMode && rows.length > previewRows
        ? buildResultProfile(columns, rows, {
            maskedColumns: [...new Set(rewrites.columnMasks.map((m) => m.column))],
            isComplete,
          })
        : undefined;
    if (profile) warnings.push(describeProfileScope(profile));

    return {
      runId,
      status: "success",
      columns,
      rows: inline,
      totalRows: rows.length,
      profile,
      isComplete,
      truncatedByMaxRows,
      maskedColumns: [...new Set(rewrites.columnMasks.map((m) => m.column))],
      cached,
      durationMs,
      appliedRewrites: rewrites,
      executedSql: sql,
      warnings,
      joinChecks: joinCheck.checks,
      exportable: exportCapable,
      exportReady,
      exportHint: describeExportHint({ exportCapable, exportReady, purpose, isAggregateQuery }),
    };
  } catch (e) {
    const ranked = rankError((e as Error).message ?? "执行失败");
    const verdict = ranked.verdict === "UNFIXABLE" ? { retry: false } : { retry: shouldRetryExecution(ranked.message, 0, 2).retry };
    const durationMs = Date.now() - startedAt;

    /** 失败也落一条台账（runId 保留），便于 list_query_runs 回溯「当时干了什么」 */
    if (!chartMode) {
      await registerRunRow({
        runId,
        userId: ctx.user.id,
        scopeKey: ctx.scopeKey ?? "",
        conversationId: ctx.conversationId ?? null,
        turnId: ctx.turnId ?? "",
        datasourceId: input.datasourceId,
        label: input.label ?? "",
        inputSql: input.sql,
        executedSql: sql,
        columns: [],
        maskedColumns: [],
        totalRows: 0,
        isComplete: true,
        cacheActive: false,
        status: "error",
        errorCode: ranked.code,
        errorMessage: ranked.message.slice(0, 2000),
        durationMs,
        sourceRunIds: rewrites.resolvedRefs ?? [],
        sourceTables,
        contextUsed: { origin: ctx.origin, rewrites },
      }).catch(() => {});
    }

    return {
      runId,
      status: "error",
      error: {
        code: ranked.code,
        message: ranked.message.slice(0, 2000),
        verdict: verdict.retry ? "FIXABLE" : "UNFIXABLE",
        hints: verdict.retry ? buildFixHints(ranked) : [ranked.hint, "这类错误重写 SQL 也不会好转，请换思路或告知用户限制"],
      },
      durationMs,
      appliedRewrites: rewrites,
      executedSql: sql,
      warnings,
      joinChecks: joinCheck.checks,
    };
  }
}

/* ================================================================ 辅助 */

/**
 * 把结果写进 `run_cache`。
 *
 * **失败绝不抛出**：结果是已经算出来的，PG 抖动不该让用户看不到数据。
 * 失败时返回 false，调用方据此把 `cache_active` 置 0 并在 warnings 里说明。
 */
async function persistResult(args: {
  runId: string;
  userId: string;
  columns: ResultColumn[];
  rows: Record<string, unknown>[];
  warnings: string[];
}): Promise<boolean> {
  const ws = await workspaceStatus();
  if (!ws.enabled) {
    args.warnings.push(`结果未落盘（${ws.reason}）：无法翻页，也无法用 abi:// 引用本结果`);
    return false;
  }
  try {
    /**
     * 容量闸门：全库饱和 / 单用户超配额时在这里处理。
     * 超配额会淘汰该用户最旧的结果表（不拒服务），全库饱和才会拒绝落盘。
     */
    const slot = await reserveSlot(args.userId);
    if (!slot.allowed) {
      args.warnings.push(`本次结果缓存失败（${slot.reason}），无法翻页也无法用 abi:// 引用`);
      return false;
    }
    const created = await createResultTable(args.runId, args.columns, args.userId);
    if (!created.ok) {
      /**
       * **建不了表就是降级，不是错误。**
       *
       * 但要用一种调用方看得懂的方式说出来：超列数（>200）是确定性限制，
       * 模型下一轮可以主动收窄 SELECT 列表；其它失败（PG 抖动）则只是暂时不可用。
       * 两种都置 `cached=false`，让 `execute_sql` 返回 `cached:false` + warning，
       * 模型据此知道「这份结果不能被 abi:// 引用」。
       */
      args.warnings.push(`本次结果缓存失败（${created.message}），无法翻页也无法用 abi:// 引用`);
      return false;
    }
    const ins = await bulkInsert(args.runId, args.columns, args.rows, args.userId);
    if (ins.inserted !== args.rows.length) {
      /**
       * 部分写入：结果表**不完整**，不能再当作「已落盘」用。
       * 原来这里返回 true，模型会把缺行的表当全量去聚合 / 引用；
       * 现在按降级处理（与完全失败同口径），调用方会说明「只能用前 N 行」。
       */
      args.warnings.push(`结果只写入了 ${ins.inserted}/${args.rows.length} 行，结果表不完整，已按未落盘处理`);
      return false;
    }
    return true;
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    console.error("[workspace] 结果落盘失败", args.runId, msg);
    args.warnings.push(`本次结果缓存失败（${msg}），无法翻页`);
    /**
     * **必须把建了一半的表删掉**。
     *
     * 写入失败时表已经建好了（空表），台账却记 `cache_active=0`。
     * 不清理的话，这些空表会变成孤儿：用户看不到、GC 也不会删除它们
     * （GC 只按台账里 active=1 的行找表），只会白占磁盘。
     * 实测踩过：一次「类型不匹配」的写入失败就留下了一张空表。
     */
    await dropResultTable(args.runId, args.userId).catch((err) => {
      console.error("[workspace] 清理失败的半成品表也失败了", args.runId, (err as Error).message);
    });
    return false;
  }
}

/**
 * 驱动返回的类型码翻译：PG 是 oid 数字、MySQL 是 FieldPacket.type 数字。
 * 认不出就原样返回（`resolveResultColumns` 会跳过裸数字，交给元数据 / 样本兜底）。
 */
function translateTypeCode(dialect: Dialect, code: string): string | undefined {
  if (!code) return undefined;
  if (!/^\d+$/.test(code)) return code;
  return typeNameFromCode(dialect as "postgres" | "mysql" | "sqlite" | "clickhouse", code) ?? undefined;
}

/** 载入源库列类型（按**列名小写**索引；同名不同表时后出现的覆盖前者，足够用于类型推断） */
async function loadColumnTypes(
  datasourceId: string,
  visible: { id: string; schemaName: string; name: string }[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (visible.length === 0) return map;
  const rows = await loadColumnsOfObjects(visible.map((o) => o.id));
  for (const r of rows) {
    const key = r.name.toLowerCase();
    if (!map.has(key)) map.set(key, r.dataType);
  }
  return map;
}

/** 各驱动的 EXPLAIN 前缀 */
function explainPrefix(dialect: Dialect): string {
  if (dialect === "mysql") return "EXPLAIN ";
  // PG / SQLite / ClickHouse 都接受 EXPLAIN
  return "EXPLAIN ";
}

/**
 * 跑一次 EXPLAIN，拿执行计划与估算行数。**不取数。**
 *
 * 各方言的计划格式差异很大，「估算行数」只在能从计划里解析出来时返回：
 *   - MySQL：EXPLAIN 返回表格，`rows` 列是估算行数
 *   - PG：EXPLAIN 返回文本，形如 `Seq Scan on t  (cost=0.00..1834.00 rows=100634 width=8)`
 *   - SQLite：EXPLAIN QUERY PLAN 只有计划文本，没有行数估算
 *   - ClickHouse：EXPLAIN 计划里有 `Est. rows`
 */
async function explainSql(driver: Driver, dialect: Dialect, sql: string): Promise<NonNullable<ExecuteSqlOutput["dryRun"]>> {
  const explainSqlText = dialect === "sqlite" ? `EXPLAIN QUERY PLAN ${sql}` : `${explainPrefix(dialect)}${sql}`;
  try {
    const res = await withTimeout(driver.execute(explainSqlText, { timeoutMs: 30_000, maxRows: 200 }), 35_000, "EXPLAIN 超时");
    const rows = res.rows ?? [];
    // MySQL 的 EXPLAIN 是结构化表格；其余方言把计划当文本拼
    const planText =
      dialect === "mysql"
        ? JSON.stringify(rows.map((r) => r))
        : rows
            .map((r) =>
              Object.values(r as Record<string, unknown>)
                .map((v) => String(v))
                .join("  "),
            )
            .join("\n") || JSON.stringify(rows);
    return { ok: true, plan: planText.slice(0, 8000), estimatedRows: extractEstimatedRows(planText) };
  } catch (e) {
    return { ok: false, plan: "", error: (e as Error).message.slice(0, 500) };
  }
}

/**
 * 从计划里抠**估算扫描行数**；抠不到返回 undefined（宁可不给，也不编一个）。
 *
 * 关键：不能取计划里第一个 `rows=` —— 那通常是顶层 `Limit`/`Aggregate` 的**输出**行数，
 * 会把「扫 5 万行聚合出 5 组」说成「只扫 5 行」。这里取所有节点行数的**最大值**，
 * 即瓶颈节点的扫描量，才符合「预计扫描行数」的语义。
 */
export function extractEstimatedRows(plan: string): number | undefined {
  const nums: number[] = [];
  const push = (m: RegExpExecArray | null) => {
    if (!m) return;
    const n = Number(m[1]);
    if (Number.isFinite(n)) nums.push(n);
  };
  // PG: (cost=0.00..1858.47 rows=54818 width=4) ；ClickHouse: Est. rows: 12345
  const re = /rows[=:]\s*(\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(plan))) push(m);
  // MySQL JSON：{"rows": 1234}
  const reJson = /"rows"\s*:\s*(\d+)/gi;
  while ((m = reJson.exec(plan))) push(m);
  if (nums.length === 0) return undefined;
  return Math.max(...nums);
}

/**
 * 给模型的一句话说明：这条结果能不能导出、能导出什么。
 *
 * 刻意返回**提示文本**而不是让模型自己从 exportable/exportReady 推：
 * 这正是第 3 轮那个会话出事的地方（模型看到 1000 行限制就自己拆成单日示例），
 * 把「你可以导出全量」明明白白写在返回值里，模型才不会把导出当成做不到的事。
 */
function describeExportHint(args: {
  exportCapable: boolean;
  exportReady: boolean;
  purpose: "preview" | "export";
  isAggregateQuery: boolean;
}): string {
  if (!args.exportCapable) {
    return "本结果不能导出（来自中间结果的二次计算）；要导出请回原物理数据源用一条 SQL 直接查，再调 export_data";
  }
  if (args.isAggregateQuery) {
    return "本结果是聚合/汇总口径：export_data 会导出这份汇总结论（行数不多）。用户要的是逐行明细时，去掉 GROUP BY 重新 execute_sql(purpose=\"export\") 再导出";
  }
  if (args.purpose === "export") {
    return "已按导出口径记录。调 export_data(runId) 即可把这条查询的全量导出成文件（不受 1000 行限制）；不要自己分批拉取";
  }
  return "本结果可导出全量。用户要导出/下载/完整明细时，调 export_data(runId) 即可（不受 1000 行限制）；若这次 SQL 是抽样或聚合，先按明细重跑一次 purpose=\"export\"";
}

/** 可修复错误给模型的改法提示 */
function buildFixHints(ranked: RankedError): string[] {
  return [
    "只使用 get_table_detail 里真实存在的字段名，不要臆造",
    "注意方言差异（日期函数、标识符引号、聚合函数名）",
    "若提示字段不存在，检查是否把中文别名当成了字段名",
    ranked.hint,
  ].filter(Boolean);
}

/**
 * 计算本次查询的**血统**：它最终读到了哪些物理源表。
 *
 * 两种模式：
 *   - 物理数据源：从 SQL 里抽出的 FROM 表 ∩ 本次可见清单（只记真实存在的物理表；
 *     CTE、派生表、`run_cache` 之类都不算）。
 *   - 工作区：**继承**每个上游 run 的 sourceTables 取并集。必须传递下去而不是只记
 *     直接来源，否则多层合并（run_3 = run_1 + run_2 的汇总）会丢失最初的物理表，
 *     而 JOIN 治理校验恰恰需要的是最初的那张表。
 *
 * 落库后供 `checkSqlJoins` 在 workspace 模式下把 `run_cache.<runId>` 翻译回物理表名。
 */
async function resolveSourceTables(
  isWorkspace: boolean,
  inputSql: string,
  ctx: ToolContext,
  visible: (typeof objects.$inferSelect)[],
  upstreamRunIds: string[],
): Promise<SourceTableRef[]> {
  if (isWorkspace) {
    const upstream = await Promise.all(upstreamRunIds.map((id) => resolveRunMeta(id, ctx.user.id)));
    const out = new Map<string, SourceTableRef>();
    for (const u of upstream) {
      if (!u.ok || u.expired) continue;
      for (const t of u.run.sourceTables) out.set(`${t.datasourceId}.${t.schema}.${t.name}`, t);
    }
    return [...out.values()];
  }

  /** 物理模式：SQL 里真实引用到的、且在可见清单里的表 */
  const byBare = new Map(visible.map((o) => [o.name.toLowerCase(), o]));
  const seen = new Map<string, SourceTableRef>();
  for (const ref of scanFromTables(inputSql)) {
    const bare = ref.raw.replace(/["`\[\]]/g, "").split(".").pop()?.toLowerCase() ?? "";
    const o = byBare.get(bare);
    if (!o) continue; // CTE / 派生字段别名 / 不可见表：不算血统
    seen.set(o.id, { datasourceId: o.datasourceId, schema: o.schemaName, name: o.name });
  }
  return [...seen.values()];
}

/**
 * JOIN 治理校验：载入该数据源的关联图，比对 SQL 里的 JOIN。
 *
 * 出问题不等于「错」—— 只是「与治理配置不同」。但**反复出现的偏离本身就说明治理配置可能缺失**，
 * 所以除了下发给模型，还要落一条审计（action=`join_rule_deviation`），供治理侧反哺。
 * 审计是 fire-and-forget：绝不能因为写日志失败影响查询结果。
 */
async function checkSqlJoins(
  datasourceId: string,
  sql: string,
  /**
   * 工作区模式专用：runId → 该结果读过的物理表名（来自血统 `source_tables`）。
   *
   * 工作区的 SQL 里只有 `run_cache.<runId>`，而关联图是按物理表名建的。
   * 没有这层映射，工作区里的 JOIN 既不报警也不记录——是「静默跳过」而非「校验通过」，
   * 模型看到空 warnings 会误以为安全，而跨库/多步 JOIN 恰恰只能在工作区里做。
   */
  workspace?: { datasourceIds: string[]; runIdToTables: Map<string, string[]> },
): Promise<{ checks: JoinCheck[]; warnings: string[] }> {
  let result: { checks: JoinCheck[]; warnings: string[] };
  try {
    const gov = workspace
      ? await loadWorkspaceJoinGovernance(workspace.datasourceIds, workspace.runIdToTables)
      : await loadJoinGovernance(datasourceId);
    result = checkJoins(sql, gov);
  } catch {
    // 关联图读不到（库异常 / 表结构问题）时静默跳过：这是辅助校验，不能拖垮主流程
    return { checks: [], warnings: [] };
  }

  const deviated = result.checks.filter((c) => c.status !== "governed");
  if (deviated.length > 0) {
    void logAudit({
      action: "join_rule_deviation",
      targetType: "datasource",
      targetId: datasourceId,
      detail: JSON.stringify(
        deviated.map((c) => ({ left: c.left, right: c.right, status: c.status, sqlKeys: c.sqlKeys, via: c.via })),
      ).slice(0, 2000),
    }).catch(() => {});
  }
  return result;
}

export const executeSqlTool = {
  name: "execute_sql",
  description:
    "**唯一的 SQL 执行入口**：执行单条 SELECT / WITH 查询。执行前会自动套用数据权限（行级过滤、列级脱敏、表级默认筛选）并自动补 LIMIT。" +
    "每次成功执行都会把结果持久化成中间结果（返回 runId）：下一步把 datasourceId 填 'workspace'、" +
    "在 FROM 位置写 `abi://<runId>` 就能对它二次计算，数据不需要读进上下文。" +
    "返回前 previewRows 行（默认 20）数据与改写明细；结果更多时附带 profile（每列空值数 / 去重基数、" +
    "数值列 min-max、小基数文本列 top3），这是判断结果形状、质量与取值范围的主要依据。" +
    "要看具体明细或对全部数据再计算，用 datasourceId='workspace' + `FROM abi://<runId>` 再查一次" +
    "（结果已持久化，数据不用搬进上下文；要看前 N 条请在 SQL 里写 ORDER BY）。" +
    "**本工具单次最多返回平台管理员配置的全局行数上限（硬上限 1000 行）**（这是给模型看的窗口，不是数据上限）。" +
    "用户要「导出 / 下载 / 全部明细 / 完整数据」时，**不要自己分批拉取、不要缩成单日或抽样示例**：" +
    "把 SQL 写成明细口径（不要 GROUP BY 聚合、时间范围按用户说的写全），传 purpose='export' 执行一次，" +
    "再调 export_data(runId) 就能把这条查询的全量（几十万行也可以）导出成文件交给用户。" +
    "返回里的 exportable / exportHint 说明这条结果能否导出、能导出什么，按它决定下一步。" +
    "要对全部数据做二次计算，用 datasourceId='workspace' + `FROM abi://<runId>`（不要为了多看几行重跑）。" +
    "执行失败会返回 error.code + verdict=FIXABLE/UNFIXABLE 与修复提示：FIXABLE 请修正 SQL 后重新调用本工具，UNFIXABLE 要换思路。" +
    "warnings 里可能包含 JOIN 治理校验结论（与治理配置的连接键不同、或没有治理关联），那是事实提示，不是报错。" +
    "dryRun=true 时只跑改写与 EXPLAIN（不拉数据、不落盘）。",
  input: executeSqlInput,
  mutates: true,
  // 工具入口不暴露 chart 内部模式；看板取数由 dashboard/execute.ts 直接调 executeSql
  handler: (input: ExecuteSqlInput, ctx: ToolContext) => executeSql(input, ctx),
};

export { RESULT_TTL_SECONDS };
