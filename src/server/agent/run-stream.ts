/**
 * 任务运行事件流（Agent 任务台的后端契约）
 *
 * 旧 UI 是「提问 → 等一个 AskResult → 渲染卡片」。任务台要的是**执行过程可见**：
 * 用户能实时看到 Agent 在查哪张表、改了哪条 SQL，而不是盯着一个 spinner。
 *
 * 这里把 Pi 的细粒度事件（text_delta / tool_execution_start …）**折叠成阶段快照**：
 *   - 一次工具调用 = 一个 TaskStep（running → ok/error），带上入参摘要与结论
 *   - 辅助工具（list_datasources / search_assets / get_table_detail）归入相应阶段，
 *     不在主时间线上各占一行 —— 否则多工具流程会被摊成十几行噪音
 *   - 阶段小标题由代码判定（「确认环境」「定位资产」「执行查询」），出现在第一次命中时
 *
 * 好处：前端只认这一套事件，Pi / MCP / 未来别的 SDK 的差异都被关在 `agent/` 里。
 */
import { RESULT_TTL_SECONDS, resolveRunMeta } from "@/server/tools/result-runs";
import { readPage } from "@/server/workspace/store";
import { detectAnswerEnvelope, plainPreview } from "@/lib/answer-text";

/** 结果集首屏行数：前端「加载更多」从 rows.length 接着翻 */
const FIRST_PAGE_ROWS = 100;
/** 单页硬上限，与 `/api/query-runs` 的 MAX_LIMIT 保持一致 */
const MAX_PAGE_ROWS = 500;
import type { AgentEvent } from "./agent-contract";

/* ------------------------------------------------------------------ 任务输入 */

/**
 * 一轮提问的**可选范围**（用户主动收窄时才存在）。
 *
 * 默认不存在 = 全部可问范围：模型自己去挑表、挑库（`search_assets` / `browse_catalog` /
 * `get_table_detail` / `execute_sql` 本来就都接受自己的 datasourceId）。
 * 这个类型只回答「用户这次想限定在哪个库 / 哪个域」，**不回答「执行落在哪个库」** ——
 * 后者由模型每次调用工具时自己指定，并从工具的 `datasourceId` 收口成 `effectiveDatasourceIds`。
 */
export type TaskScope = {
  datasourceId?: string;
  datasourceName?: string;
  domain?: string;
};

export type TaskInput = {
  question: string;
  /** 用户显式收窄的范围；缺省（或空对象）= 全部可问范围 */
  scope?: TaskScope;
  /**
   * 会话模式。不落库（会话上的 `conversations.mode` 才是权威，轮次由它派生），
   * 这里只用于「继续执行同一轮」时把模式一路带回去 —— 续跑必须用**同一套工具集**，
   * 否则治理轮次在续跑时会突然拿到 execute_sql。
   */
  mode?: "ask" | "govern" | "chart";
};

/* ------------------------------------------------------------------ 执行步骤 */

/**
 * 阶段：确认环境 → 定位资产 → 读结构与口径 → 执行查询 → 交付。
 *
 * `execute` 与 `deliver` 是两个阶段，因为它们是两种**语义不同**的动作：
 * 前者是「读」数据（结果在平台内可翻页），后者是「把数据做成文件交给用户」——
 * 导出这件事一旦发生，数据就离开了平台，它不该混在「执行查询」里看不出来。
 */
export type StepPhase = "env" | "discover" | "inspect" | "execute" | "analyze" | "deliver";

/** 主时间线上的一步（辅助工具已折叠进所属步骤） */
export type TaskStep = {
  id: string;
  /** 主工具名：search_assets / get_table_detail / check_join_path / execute_sql … */
  tool: string;
  phase: StepPhase;
  status: "running" | "ok" | "error";
  /** 一行摘要，例如「返回 8 张候选表」 */
  summary: string;
  /** 没有独立展示的辅助工具调用次数（折叠提示用） */
  sideCalls?: number;
  durationMs?: number;
};

/** 阶段小标题：让用户一眼看出「现在在干什么」 */
export type TaskPhase = {
  phase: StepPhase;
  /** 展示标题：确认环境 / 定位资产 / 读取结构 / 执行查询 */
  title: string;
  /** 一句话说明为什么要做这一步 */
  note: string;
};

/* ------------------------------------------------------------------ 成果 */

/** 执行查询得到的结果集（来自 execute_sql） */
export type TaskDataset = {
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  totalRows: number;
  hasMore: boolean;
  /** 查询耗时（ms） */
  durationMs?: number;
  /**
   * 结果集的资产身份（多步分析之后才有）：它是 `run_cache` 里那张 PG 表的 id。
   *
   * 有 runId 意味着这份结果**可以被 abi:// 引用做二次计算**（也可以按 runId 读回明细）。
   * 没有 runId（例如结果落盘失败、或旧数据）时，dataset 只是一份**死快照**。
   */
  runId?: string;
  /** 结果是否已落盘；false 表示只能看快照，不能翻页 / 引用 */
  cached?: boolean;
  /** 是否未被 maxRows 截断（false = 原库还有更多数据没取） */
  isComplete?: boolean;
  /** 结果表到期时间（ISO 字符串）；过期后前端应标注「历史快照，结果表已过期」 */
  expiresAt?: string;
  /** 模型给这次查询写的备注（探查 / 明细 / 核对…），列表里用来辨认是哪一次 */
  label?: string;
};

/**
 * 一轮里 **一次 execute_sql 的产出** = 一个结果集。
 *
 * 为什么要把它们全留下：一轮追问里 Agent 会跑很多次查询（探查、明细、核对），
 * `outcome.dataset` 只留最后一次 —— 最后一查是「核对一致性」的话，
 * 用户就永远看不到自己要的那张明细表。
 *
 * 这里**不做「哪个是主结果」的规则判断**：模型给了 label 就照用；没给就按顺序叫
 * 「第 N 次查询」。给用户一个可点的清单（轮次 / 行数 / 列数），由用户自己认定。
 */
export type TurnResult = {
  runId?: string;
  label: string;
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  totalRows: number;
  hasMore: boolean;
  durationMs?: number;
  cached?: boolean;
  isComplete?: boolean;
  expiresAt?: string;
  /** 在**本轮成功查询**里的序号，从 1 开始（跳过了失败的） */
  index: number;
};

/**
 * 一次 `export_data` 调用 = 一份可下载的文件。
 *
 * 为什么不把它塞进 `TraceItem.output`：轨迹面板是给排查用的，
 * 而「文件已就绪，点这里下载」是给用户用的**主流程产物**。
 * 混在轨迹里意味着用户必须展开一堆 JSON 才能找到那个链接。
 *
 * 形状与 `server/tools/export-data.ts` 的 `ExportDataOutput` 对齐（那边是唯一真相），
 * 这里只挑展示需要的字段：下载地址、文件名、行数口径、注意事项。
 */
export type TaskExport = {
  /** 同一轮里 export_data 的序号，从 1 开始（展示用「导出 1」「导出 2」） */
  index: number;
  runId: string;
  /** 下载地址（相对路径）。浏览器点击时带上当前登录 Cookie */
  downloadUrl: string;
  /** 建议文件名，例如「2022-2025 出清电价明细-run_xxx-20260304-0506.csv」 */
  filename: string;
  format: "csv";
  /**
   * 台账里的已知行数 —— **是下限**（execute_sql 只存了前 1000 行）。
   * 展示时必须跟着 `truncatedByProbe` 走，不能单独说成「共 N 行」。
   */
  knownRows: number;
  /** true = 源库还有更多行，导出会取全量，真实行数以文件为准 */
  truncatedByProbe: boolean;
  /** true = 聚合口径：文件里是汇总结论，不是逐行明细 */
  aggregated: boolean;
  /** 单次导出上限（撞上时文件末尾有 __ABI_EXPORT_LIMIT_REACHED__） */
  maxRows?: number;
  maskedColumns: string[];
  /** 必须展示给用户的注意事项（脱敏、聚合口径、上限……） */
  warnings: string[];
  /** 模型给这次导出起的名字（export_data 的 label 入参），没给时为空 */
  label?: string;
};

/**
 * 一次 `sandbox_publish_artifact` 调用 = 一份可预览/下载的产物。
 *
 * 与 TaskExport 的差别：产物是沙箱生成的新文件（图表/报表/工作簿），不是从源库
 * 重放 SQL 导出的 CSV。内容由服务端落库（agent_artifacts），这里只保留展示所需元信息。
 */
export type TaskArtifact = {
  /** 同一轮里 sandbox_publish_artifact 的序号，从 1 开始 */
  index: number;
  artifactId: string;
  /** 沙箱工作区里的相对路径（同一轮重复发布按它覆盖） */
  path: string;
  filename: string;
  mime: string;
  size: number;
  title?: string;
  description?: string;
  downloadUrl: string;
  /** 仅预览类型（图片/PDF/HTML/文本）有 */
  previewUrl?: string;
  previewable?: boolean;
  warnings?: string[];
};

/** Agent 执行的 SQL 及其安全改写明细 */
export type TaskQuery = {
  sql: string;
  executedSql: string;
  /** 行级过滤（数据范围） */
  rowFilters: { column: string; operator: string; values: string[]; scopeName: string; table?: string }[];
  /** 列级遮蔽 */
  columnMasks: { column: string; action: string; scopeName: string }[];
  /** 表级默认筛选 */
  defaultFilters: { table: string; sql: string }[];
  limitAppended: boolean;
  warnings: string[];
};

/** 口径与出处：这个结论建立在哪些治理资产上 */
export type TaskEvidence = {
  tables: {
    objectId?: string;
    datasourceId?: string;
    /**
     * 数据源名字：会话里**只在真的用到时**展示来源（「销售交易 · 山西 · holiday」）。
     *
     * 有了它前端不必再为每个表反查一遍数据源；缺省时前端只显示表名，
     * 不会为了补这一格去调任何接口。
     */
    datasourceName?: string;
    name: string;
    displayName?: string;
    schemaName?: string;
    certified?: boolean;
    /** 为什么用了它（命中原因 / Agent 给出的理由） */
    why?: string;
  }[];
  metrics: { id?: string; code?: string; name: string; agg?: string; expression?: string }[];
  /** 检索时问题里没命中任何资产的片段（能力缺口的信号） */
  unmatchedTokens: string[];
  /**
   * 本轮**实际上在哪些数据源上查了数**（由 `execute_sql` 的入参收口，不是用户选的）。
   *
   * 这是「会话记录实际用到的数据源」的唯一落点：一轮可以跨库，
   * 用户选了范围也不代表这个范围真的被用到（模型可以只在其中一个库查）。
   */
  datasources?: { id: string; name?: string }[];
};

/** 完整成果 */
export type TaskOutcome = {
  /**
   * 最终回答正文（Markdown）。
   *
   * 新数据用它：聊天里直接按 Markdown 渲染。旧数据没有这个字段，回退到
   * `summary` / `explanation`（见 `src/lib/answer-text.ts` 的 finalAnswerMarkdown）。
   */
  answer?: string;
  /** 一句话结论（会话列表 / 历史摘要用；不是展示给聊天正文的完整回答） */
  summary: string;
  /** 旧协议字段：展开后的解释。新回答不再单独拆出，保留给历史数据回放 */
  explanation: string;
  /** 主结果集（模型最终答复所依据的那一次；旧口径 = 最后一次 execute_sql） */
  dataset?: TaskDataset;
  /** 本轮**所有**成功查询的结果集（含 dataset 那一个）。dataset 只有一份时不必展示清单 */
  results?: TurnResult[];
  /**
   * 本轮通过 `export_data` 交付的文件（按调用顺序；同一 runId 重复导出只留最新一条）。
   *
   * 有它就说明「用户要的文件已经就绪」：前端直接在回答下方列出下载链接，
   * 不必让用户去轨迹里翻 downloadUrl，也不必再猜「导出的到底是哪一条查询」。
   */
  exports?: TaskExport[];
  /** 本轮通过 `sandbox_publish_artifact` 发布的产物（图表 / 报表 / 文件） */
  artifacts?: TaskArtifact[];
  query?: TaskQuery;
  evidence?: TaskEvidence;
  warnings: string[];
};

/** 任务状态 */
export type TaskStatus = "running" | "waiting" | "success" | "error" | "aborted";

/* ------------------------------------------------------------------ 事件流 */

/** 任务台消费的事件（SSE 的 data 就是这些对象） */
export type TaskStreamEvent =
  /** 任务开始：带上输入信息（数据源、问题），前端据此建卡 */
  | { type: "task_start"; taskId: string; input: TaskInput; startedAt: number }
  /**
   * 新增 / 更新一个执行步骤。
   *
   * `elapsedMs` 是**相对本轮开始**的毫秒数：前端据此画「这一步已经跑了多久」，
   * 不用自己猜时间基准（多端时钟不同步时也不会跑偏）。
   */
  | { type: "step"; step: TaskStep; elapsedMs: number }
  /** 阶段小标题出现 */
  | { type: "phase"; phase: TaskPhase; elapsedMs: number }
  /** Agent 的流式正文（思考 / 最终回答的原文） */
  | { type: "text"; delta: string }
  /** 成果逐步成形（每完成一次工具调用就更新，前端增量渲染） */
  | { type: "outcome"; outcome: Partial<TaskOutcome> }
  /**
   * 轨迹：模型与工具调用的完整记录（DSH 轨迹页的数据源）。
   *
   * 以**整条快照**下发而不是增量（`upsert`）：轨迹项数量在一轮里就几十条，
   * 每次重发全量最简单可靠，前端也不必维护合并逻辑。
   */
  | { type: "trace"; items: TraceItem[] }
  /**
   * Agent 通过 `ask_user` 向用户提问：本轮**没有结束**，正在等用户答复。
   *
   * 与「另起一轮消息」的区别：答复后模型在同一条思路上继续，历史里不会多出一条
   * 用户问题。前端把这张卡渲染在对话流里，用户的输入框在等待期间变成作答框。
   */
  | {
      type: "question";
      id: string;
      turnId: string | null;
      question: string;
      options?: string[];
      allowCustom: boolean;
      kind: "clarify" | "confirm";
      context?: string;
      elapsedMs: number;
    }
  /**
   * 模型提交了一份治理提案（`govern_submit`）：前端立刻渲染提案卡片，
   * 不必等整轮结束再刷新。提案的完整内容由 `GET /api/govern/proposals/[id]` 拉取。
   */
  | { type: "proposal"; proposalId: string; turnId: string | null }
  /** 问题已有结论：用户答了（带 answer），或已失效（带 reason：超时 / 停止 / 本轮结束） */
  | {
      type: "question_closed";
      id: string;
      answer?: string;
      reason?: "timeout" | "aborted" | "run_ended" | "unavailable";
      elapsedMs: number;
    }
  /** 任务结束 */
  | { type: "done"; status: TaskStatus; taskId: string; durationMs: number; error?: string }
  /** 过程性错误（如模型未配置）：任务已结束，附带可操作提示 */
  | { type: "failed"; taskId: string; message: string; durationMs: number };

/* ------------------------------------------------------------------ 轨迹 */

/**
 * 轨迹项（与 DSH 的轨迹页对齐）。
 *
 * 五种类型：
 *   - model   一次模型调用（泳道上的紫色块）
 *   - tool    一次工具调用（琥珀块）
 *   - assistant 一条助手消息（模型说了什么）
 *   - thought 阶段小结（代码插入的「正在定位资产」这类说明）
 *   - error   过程中的错误
 *
 * `startMs` / `durationMs` 都相对**本轮开始**，前端据此画泳道时间轴。
 */
export type TraceItem = {
  id: string;
  kind: "model" | "tool" | "assistant" | "thought" | "error";
  /** 时间轴上的标题，例如「第 3 次模型调用」「search_assets」 */
  title: string;
  status: "running" | "ok" | "error";
  startMs: number;
  durationMs?: number;
  /** 一句话摘要（时间轴列表的右列） */
  summary?: string;
  /** 结构化详情：参数 / 返回 / 说明 */
  input?: unknown;
  output?: unknown;
  /** 模型调用的附加信息 */
  meta?: { model?: string; tokens?: { input?: number; output?: number } };
};

/* ------------------------------------------------------------------ 折叠规则 */

/**
 * 辅助工具 → 它服务的阶段。
 *
 * 判定依据不是「工具属于哪个模块」，而是「它在流程里起什么作用」：
 *   list_datasources 是确认环境；两个 search/get 是同一次「定位资产」；
 *   relations 是「读数之前先把表与口径搞清楚」。
 */
const TOOL_PHASE: Record<string, StepPhase> = {
  list_datasources: "env",
  search_assets: "discover",
  browse_catalog: "discover",
  get_table_detail: "inspect",
  get_table_relations: "inspect",
  execute_sql: "execute",
  sandbox_load_data: "analyze",
  sandbox_run_python: "analyze",
  sandbox_publish_artifact: "deliver",
  export_data: "deliver",
  bash: "analyze",
  read: "inspect",
  write: "deliver",
  edit: "deliver",
  grep: "inspect",
  find: "inspect",
  ls: "inspect",
};

const PHASE_TEXT: Record<StepPhase, { title: string; note: string }> = {
  env: { title: "确认环境", note: "核对可用数据源与方言" },
  discover: { title: "定位资产", note: "把业务概念映射到表 / 指标 / 术语" },
  inspect: { title: "读取结构与口径", note: "确认字段、口径与关联路径" },
  execute: { title: "执行查询", note: "权限改写后只读执行" },
  analyze: { title: "沙箱分析", note: "在隔离环境里用 Python 处理数据并生成文件" },
  deliver: { title: "交付文件", note: "把结果导出或发布成可下载的文件" },
};

export function phaseOf(tool: string): StepPhase {
  return TOOL_PHASE[tool] ?? "inspect";
}

/** 每一步的展示名（主时间线） */
export const STEP_LABEL: Record<string, string> = {
  list_datasources: "列出数据源",
  search_assets: "检索治理资产",
  browse_catalog: "浏览资产目录",
  get_table_detail: "读取表结构",
  get_table_relations: "分析关联子图",
  execute_sql: "执行查询",
  sandbox_load_data: "加载数据到沙箱",
  sandbox_run_python: "运行 Python 分析",
  sandbox_publish_artifact: "发布产物",
  export_data: "导出文件",
  bash: "运行沙箱命令",
  read: "读取文件",
  write: "写入文件",
  edit: "修改文件",
  grep: "检索文件",
  find: "查找文件",
  ls: "列出文件",
  ask_user: "向用户提问",
  govern_inspect: "探查治理资产",
  propose_governance: "生成治理提案",
};

/**
 * 哪些工具**独立成行**。
 *
 * search_assets 必须独立：「定位资产」是用户最关心的决策点，折叠掉就看不出 Agent 在找什么。
 * list_datasources 与 get_table_detail 等是查资料的动作，塞进所属步骤的 sideCalls 更清爽。
 *
 * export_data 必须独立：它是「数据离开平台」的动作，用户有权在时间线上看到每一次导出，
 * 而不是发现某个资料步骤旁边多了个 ×3。
 */
const STANDALONE = new Set([
  "search_assets",
  "execute_sql",
  "export_data",
  "sandbox_run_python",
  "sandbox_publish_artifact",
  "bash",
]);

export function isStandalone(tool: string): boolean {
  return STANDALONE.has(tool);
}

/* ------------------------------------------------------------------ 摘要生成 */

/** 从工具返回的 JSON 文本里生成一行摘要（前端可见的「结论」） */
export function summarizeToolResult(tool: string, text: string): string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return "";
  }
  if (!data || typeof data !== "object") return "";
  const d = data as Record<string, unknown>;

  const err = d.error as { message?: string } | undefined;
  if (err?.message) return `失败：${err.message.slice(0, 80)}`;

  switch (tool) {
    case "list_datasources": {
      // 列表里出现的库都能直接问（B3 口径），摘要带上「能问多少张表」让用户一眼看出主数据源
      const list = (d.datasources as { name: string; askableTableCount?: number }[] | undefined) ?? [];
      if (!list.length) return "没有可用数据源";
      return `${list.length} 个可用数据源 · ${list.map((x) => (typeof x.askableTableCount === "number" ? `${x.name}(${x.askableTableCount} 表)` : x.name)).join("、")}`;
    }
    case "search_assets": {
      const tables = (d.tables as { name: string }[] | undefined) ?? [];
      const metrics = (d.metrics as unknown[] | undefined) ?? [];
      const parts = [`${tables.length} 张候选表`];
      if (metrics.length) parts.push(`${metrics.length} 个指标`);
      const top = tables.slice(0, 2).map((t) => t.name);
      return top.length ? `${parts.join(" · ")}：${top.join("、")}` : parts.join(" · ");
    }
    case "browse_catalog": {
      const items = (d.items as { name?: string }[] | undefined) ?? [];
      const page = d.page as { total?: number; hasMore?: boolean } | undefined;
      const total = page?.total ?? items.length;
      const label = d.assetType === "metric" ? "指标" : "表";
      const filters = d.filters as { domain?: string; certifiedOnly?: boolean } | undefined;
      const bits = [filters?.domain, filters?.certifiedOnly ? "已认证" : ""].filter(Boolean);
      const scope = bits.length ? `（${bits.join(" · ")}）` : "";
      const more = page?.hasMore ? "，可翻页" : "";
      return `${total} 个${label}${scope}${more}`;
    }
    case "get_table_detail": {
      const cols = (d.columns as unknown[] | undefined) ?? [];
      const name = String(d.name ?? "");
      const df = (d.defaultFilter as unknown[] | undefined) ?? [];
      return `${name} · ${cols.length} 个字段${df.length ? ` · ${df.length} 条默认筛选` : ""}`;
    }
    case "get_table_relations": {
      const edges = (d.edges as unknown[] | undefined) ?? [];
      const tables = (d.tables as unknown[] | undefined) ?? [];
      const comps = (d.components as { tables?: string[]; rootTable?: string }[] | undefined) ?? [];
      const bits = [`${tables.length} 张表`, `${edges.length} 条关联`];
      if (comps.length > 1) bits.push(`${comps.length} 个互不相连的组`);
      else if (comps[0]?.rootTable) bits.push(`根表 ${comps[0].rootTable}`);
      return bits.join(" · ");
    }
    case "check_join_path":
      return d.feasible ? `${((d.joinSteps as unknown[] | undefined) ?? []).length} 步 JOIN，路径可行` : `不可行：${String((d.error as { code?: string })?.code ?? "")}`;
    case "probe_column_values": {
      const vals = (d.values as { value: unknown }[] | undefined) ?? [];
      return `${String(d.columnName ?? "")}：${vals.slice(0, 4).map((v) => String(v.value)).join(" / ")}${vals.length > 4 ? " …" : ""}`;
    }
    case "execute_sql": {
      if (d.status === "error") return `失败：${String((d.error as { message?: string })?.message ?? "").slice(0, 80)}`;
      const n = typeof d.totalRows === "number" ? d.totalRows : 0;
      const shown = Array.isArray(d.rows) ? d.rows.length : n;
      return shown < n ? `${n} 行（已展示前 ${shown} 行）` : `${n} 行`;
    }
    case "export_data": {
      if (d.status === "error") return `失败：${String((d.error as { message?: string })?.message ?? "").slice(0, 80)}`;
      const bits: string[] = [];
      const filename = typeof d.filename === "string" ? d.filename : "";
      if (filename) bits.push(filename);
      const n = typeof d.knownRows === "number" ? d.knownRows : 0;
      // 行数口径必须和工具返回说的一致：探针截断过就是下限，不能写成「共 N 行」
      bits.push(d.truncatedByProbe === true ? `至少 ${n} 行` : `${n} 行`);
      if (d.aggregated === true) bits.push("聚合口径");
      return bits.join(" · ");
    }
    case "sandbox_load_data": {
      if (d.status === "error") return `失败：${String((d.error as { message?: string })?.message ?? "").slice(0, 80)}`;
      const rows = typeof d.rows === "number" ? d.rows : 0;
      const file = typeof d.file === "string" ? d.file : "";
      return `${rows} 行 · ${file}`;
    }
    case "sandbox_run_python": {
      const code = typeof d.exitCode === "number" ? d.exitCode : 0;
      const files = Array.isArray(d.files) ? d.files.length : 0;
      const first = typeof d.stdout === "string" ? d.stdout.trim().split("\n")[0] : "";
      const bits = [code === 0 ? "执行成功" : `退出码 ${code}`];
      if (files > 0) bits.push(`${files} 个文件`);
      if (first) bits.push(first.slice(0, 60));
      return bits.join(" · ");
    }
    case "sandbox_publish_artifact": {
      if (d.status === "error") return `失败：${String((d.error as { message?: string })?.message ?? "").slice(0, 80)}`;
      const filename = typeof d.filename === "string" ? d.filename : "";
      const size = typeof d.size === "number" ? d.size : 0;
      return `${filename || "产物"} · ${formatBytes(size)}`;
    }
    default:
      return "";
  }
}

/* ------------------------------------------------------------------ 事件折叠器 */

/**
 * 把 Agent 的原始事件折叠成任务台事件。
 *
 * 由调用方（`runTask`）喂 `push(event)`，它负责：
 *   - 维护步骤列表与阶段（去重、折叠 sideCalls）
 *   - 从工具返回里抽取成果数据（表格 / 图 / 口径证据 / SQL 与改写）
 *   - 产出可直接 SSE 下发的事件
 */
export class TaskFolder {
  private steps: TaskStep[] = [];
  /** 阶段 → 该阶段最后一个**非独立**步骤（用于累加 sideCalls） */
  private carriedByPhase = new Map<StepPhase, TaskStep>();
  private emittedPhases = new Set<StepPhase>();
  /** 已发出的阶段（按出现顺序；落库后回放用） */
  private phases: TaskPhase[] = [];
  private seq = 0;
  private outcome: Partial<TaskOutcome> = { warnings: [] };
  private evidence: TaskEvidence = { tables: [], metrics: [], unmatchedTokens: [] };
  /**
   * **主步骤**的待配对队列（FIFO，按工具名）：并行调用同一工具时一一对应。
   *
   * 只有独立成行的工具进这里。折叠的辅助调用不进来 —— 它们共享同一个承载步骤，
   * 若也入队，6 次「查资料」会把同一个步骤压 6 份，结束时配对 6 次、
   * 派发 6 条一模一样的 step 事件（实测就是这个问题）。
   */
  private pending = new Map<string, TaskStep[]>();
  /** 已按 objectId 去重，避免 search_assets 与 get_table_detail 重复登记同一张表 */
  private seenTables = new Set<string>();
  /** 检索得到的候选表（最终「用到的表」由执行过的 SQL 收口） */
  private candidates: TaskEvidence["tables"] = [];
  /**
   * 本轮真正执行过查询的数据源（按首次出现顺序，`execute_sql` 的入参收口）。
   *
   * 不用「检索范围」也不用「用户选的范围」：范围只说明**允许**在哪里查，
   * 这一份说明**实际**在哪里查了 —— 会话里展示来源用的是后者。
   */
  private executedDatasources: { id: string; name?: string }[] = [];
  /** 本轮每次成功的 execute_sql = 一个结果集（按执行顺序），见 `TurnResult` */
  private results: TurnResult[] = [];
  /** 本轮通过 export_data 交付的文件（按调用顺序），见 `TaskExport` */
  private exports: TaskExport[] = [];
  /** 本轮通过 sandbox_publish_artifact 发布的产物（按调用顺序），见 `TaskArtifact` */
  private artifacts: TaskArtifact[] = [];

  /* ---- 轨迹：模型与工具调用的完整记录 ---- */
  private traceItems: TraceItem[] = [];
  private traceSeq = 0;
  /**
   * 模型调用序号。
   *
   * 用折叠器自己计数，不用 `llm_start.index`：那个序号由 SDK 每一轮从 1 重新计，
   * 而多轮会话里历史会被重放（见 worker 的 withHistory），重放出来的模型调用也会
   * 报 index=1 —— 轨迹上就会出现「第 1 次模型调用」重复好几条，实时活动条上
   * 「第 N 次调用」也会来回跳。
   */
  private llmCalls = 0;
  /** 当前进行中的模型调用（llm_start → llm_end 配对） */
  private runningModel: TraceItem | null = null;
  /** 上一次模型输出的结束时刻（给紧随其后的 assistant_message 用） */
  private lastLlmEndMs: number | null = null;
  /** 当前进行中的工具调用（按 toolCallId 或 FIFO 配对） */
  private runningTools: TraceItem[] = [];

  /**
   * 时间基准：所有 elapsedMs / startMs 都相对它。
   *
   * 必须由调用方传入**这一轮的开始时刻**，不能在第一次用工具时才 `Date.now()`：
   * 多轮会话里模型要先读完历史再发第一次调用，用「第一次工具调用的时刻」当零点会让
   * 首条模型 span 落在负数上（轨迹时间轴错位）。
   */
  private readonly t0: number;

  /** 上一次 `tool_end` 收尾的 promise：保证「取首屏 → 落 outcome」不被后续事件插队 */
  private tail: Promise<void> | null = null;

  /** 模型名：运行时才确定（worker 返回后回填），轨迹的模型 span 用它 */
  private modelName?: string;

  constructor(
    private readonly emit: (event: TaskStreamEvent) => void,
    /** 当前用户：`absorb` 按 runId 回持久化层取首屏时用它过归属校验 */
    private readonly userId = "",
    /** 本轮开始时刻（ms）。缺省取构造时刻，测试里可以直接给 */
    startedAt = Date.now(),
  ) {
    this.t0 = startedAt;
  }

  /** 回填模型名并刷新已产出的模型 span */
  setModelName(name: string): void {
    this.modelName = name;
    let changed = false;
    for (const item of this.traceItems) {
      if (item.kind !== "model") continue;
      item.meta = { ...item.meta, model: name };
      changed = true;
    }
    if (changed) this.emit({ type: "trace", items: this.traceItems });
  }

  private elapsed(): number {
    return Date.now() - this.t0;
  }

  /** 派发 step 事件（统一补上经过时间） */
  private emitStep(step: TaskStep): void {
    this.emit({ type: "step", step, elapsedMs: this.elapsed() });
  }

  /** 追加一条轨迹项并整体下发 */
  private pushTrace(item: Omit<TraceItem, "id">): TraceItem {
    const full: TraceItem = { id: `tr${++this.traceSeq}`, ...item };
    this.traceItems.push(full);
    this.emit({ type: "trace", items: this.traceItems });
    return full;
  }

  /** 更新一条轨迹项并整体下发 */
  private updateTrace(item: TraceItem): void {
    const i = this.traceItems.findIndex((t) => t.id === item.id);
    if (i >= 0) this.traceItems[i] = item;
    this.emit({ type: "trace", items: this.traceItems });
  }

  /**
   * 处理一条 Agent 事件。
   *
   * `tool_start` 建步骤、`tool_end` 收尾并吸收成果 —— 两者成对到达**且只到达一次**。
   * 不要在 worker 结束后再重放 toolTrace：那会把每个步骤重复记录一遍
   * （实测出现「执行查询 execute_sql ok 5 行」重复两行、sideCalls 翻倍）。
   */
  async push(event: AgentEvent): Promise<void> {
    switch (event.type) {
      case "tool_start":
        this.onToolStart(event.tool, event.args, event.toolCallId);
        break;
      case "tool_end": {
        /**
         * **串行等收尾完成**：`onToolDone` 会回持久化层取首屏，
         * 它必须在 `tool_start`（建步骤）之后、下一条事件之前落地。
         * 工具以 `emit → push` 的方式同步喂事件，漏掉 await 会让步骤顺序错乱。
         */
        if (this.tail) await this.tail;
        this.tail = this.onToolDone(event.tool, event.ok, event.durationMs, event.resultText ?? event.preview ?? "", event.args);
        await this.tail;
        break;
      }
      case "text":
        this.emit({ type: "text", delta: event.text });
        break;
      case "llm_start":
        this.runningModel = this.pushTrace({
          kind: "model",
          title: `第 ${++this.llmCalls} 次模型调用`,
          status: "running",
          startMs: this.elapsed(),
          meta: { model: this.modelName },
        });
        break;
      case "llm_end": {
        const item = this.runningModel;
        this.runningModel = null;
        if (!item) break;
        // 记住这次模型输出的结束时刻：紧随其后的 assistant_message 与它同一时间点
        this.lastLlmEndMs = item.startMs + event.durationMs;
        this.updateTrace({
          ...item,
          status: "ok",
          durationMs: event.durationMs,
          // 模型这一轮说了什么 / 要调什么工具 —— 轨迹列表的摘要列
          summary: event.toolCalls.length ? `调用 ${event.toolCalls.join("、")}` : readableAnswer(event.text),
          output: { text: event.text },
          meta: { model: this.modelName, tokens: event.usage },
        });
        break;
      }
      /**
       * 提问：直接下发一张问题卡。
       *
       * 不建步骤、也不进轨迹 —— 它是**等用户**，不是 Agent 干活的进度；
       * 强行塞进时间线会让「此刻在等谁」变得看不出来。
       */
      case "question": {
        const { type, ...rest } = event;
        void type;
        this.emit({ type: "question", ...rest, elapsedMs: this.elapsed() });
        break;
      }
      case "question_closed": {
        const { type, ...rest } = event;
        void type;
        this.emit({ type: "question_closed", ...rest, elapsedMs: this.elapsed() });
        break;
      }
      /**
       * 治理提案：原样转发给前端，让卡片立刻出现。
       *
       * 这一条以前漏了 —— `push` 的 switch 没有 `case "proposal"`，事件落进 `default: break`
       * 被**静默丢弃**。后果不是「卡片晚一点出现」，而是：卡片只存在于数据库里，
       * 前端要等整轮结束（提案在等审批 → 要等 10 分钟超时）或刷新页面才看得到，
       * 用户看到的就是一个一直在转圈的界面。
       *
       * 与 `question` 同理：不建步骤、不进轨迹 —— 它是「等你做事」，不是 Agent 干活的进度。
       */
      case "proposal": {
        this.emit({ type: "proposal", proposalId: event.proposalId, turnId: event.turnId });
        break;
      }
      case "assistant_message":
        this.pushTrace({
          kind: "assistant",
          title: "助手消息",
          status: "ok",
          // 助手消息是模型这次输出**产生的**结果：时间点取模型 span 的结束，而不是当下
          startMs: this.lastLlmEndMs ?? this.elapsed(),
          summary: event.toolCalls.length ? `发起 ${event.toolCalls.join("、")}` : readableAnswer(event.text),
          output: { text: event.text, toolCalls: event.toolCalls },
        });
        break;
      default:
        break;
    }
  }

  /** 工具调用结束：更新步骤终态，并从完整结果里吸收成果 */
  async onToolDone(
    tool: string,
    ok: boolean,
    durationMs: number | undefined,
    resultText: string,
    args?: unknown,
  ): Promise<void> {
    await this.absorb(tool, resultText, args);

    /**
     * 轨迹收尾：按工具名从**进行中**列表里找最早的一条配对（FIFO）。
     * 并行调用同一工具时，模型侧的事件只保证「开始/结束各一次」，
     * 按名字配对能保证不重叠地一一对应（同 pi-worker.ts 里 pendingByTool 的思路）。
     */
    const idx = this.runningTools.findIndex((t) => t.title === tool);
    if (idx >= 0) {
      const item = this.runningTools[idx];
      this.runningTools.splice(idx, 1);
      this.updateTrace({
        ...item,
        status: ok ? "ok" : "error",
        durationMs,
        summary: summarizeToolResult(tool, resultText) || (ok ? "完成" : "失败"),
        input: args ?? item.input,
        output: { raw: parseOrText(resultText) },
      });
    }

    // 折叠的辅助调用：只更新所属阶段的承载步骤，不重复派发
    if (!isStandalone(tool)) {
      const carrier = this.carriedByPhase.get(phaseOf(tool));
      if (!carrier) return;
      if (!ok) carrier.status = "error";
      carrier.durationMs = (carrier.durationMs ?? 0) + (durationMs ?? 0);
      return;
    }

    const step = this.pending.get(tool)?.shift();
    if (!step) return; // 重复的 end 事件：已消费过，直接忽略
    step.status = ok ? "ok" : "error";
    step.durationMs = durationMs;
    step.summary = summarizeToolResult(tool, resultText) || (ok ? "完成" : "失败");
    this.emitStep(step);
  }

  /**
   * 成果抽取：把工具返回里有渲染价值的部分并入 outcome / evidence。
   *
   * `args` 只用来取工具入参（`execute_sql` 的 label）——结果集清单里要靠它区分
   * 「明细」与「核对」，否则用户只能看到一串没有名字的「第 N 次查询」。
   */
  /**
   * 吸收一次工具调用的成果。
   *
   * `execute_sql` 的结果集首屏要回持久化层取（`firstPage`），所以这里**必须是 async**；
   * 调用方必须 await，否则「取首屏」会晚于后续事件落地，前端会先收到空结果再被覆盖。
   */
  async absorb(tool: string, text: string, args?: unknown): Promise<void> {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;
    const d = data as Record<string, unknown>;
    const changed: Partial<TaskOutcome> = {};

    if (tool === "search_assets") {
      /**
       * 检索只是**候选**，此时还不知道 Agent 最终用了哪张表。
       *
       * 旧写法把 10 张候选表全登记成「用到的表」，用户会看到一堆从未出现的表名
       * （issue：holidays 任务里列出了 public_ind_ipsg_channel_deal）。这里只记候选，
       * 「用到的表」以 get_table_detail（真正读了结构）与 SQL 里出现过的表为准。
       */
      // 脏返回（tables 不是数组）不能抛：展示层的问题不该让整个任务挂掉
      const rawTables = Array.isArray(d.tables) ? (d.tables as RawTable[]) : [];
      const candidates = rawTables.filter((t) => t && t.name);
      this.candidates = candidates.map((t) => ({
        objectId: t.objectId,
        datasourceId: t.datasourceId,
        name: t.name!,
        displayName: t.displayName,
        schemaName: t.schemaName,
        certified: t.certified,
        why: t.matchReasons?.length
          ? t.matchReasons.map((r) => (r.field ? `${r.keyword}→${r.field}:${r.matchedTerm}` : `${r.kind}:${r.text}`)).join("、")
          : undefined,
      }));
      /**
       * 候选只作为**线索**记一条（最强的那张），最终「用到的表」由执行过的 SQL 收口。
       * 全量候选留在 candidates 里，供 execute_sql 事后筛选。
       */
      const top = this.candidates[0];
      if (top && this.evidence.tables.length === 0) {
        this.addTable({ ...top, why: top.why ? `候选：${top.why}` : "候选" });
      }
      for (const m of (d.metrics as { id?: string; code?: string; name?: string; agg?: string }[] | undefined) ?? []) {
        if (m.name && !this.evidence.metrics.some((x) => x.id === m.id)) {
          this.evidence.metrics.push({ id: m.id, code: m.code, name: m.name, agg: m.agg });
        }
      }
      const unmatched = (d.unmatchedTokens as string[] | undefined) ?? [];
      if (unmatched.length) this.evidence.unmatchedTokens = unmatched;
      changed.evidence = { ...this.evidence };
    }

    if (tool === "get_table_detail") {
      this.addTable({
        objectId: typeof d.objectId === "string" ? d.objectId : undefined,
        datasourceId: typeof d.datasourceId === "string" ? d.datasourceId : undefined,
        name: String(d.name ?? ""),
        displayName: typeof d.displayName === "string" ? d.displayName : undefined,
        schemaName: typeof d.schemaName === "string" ? d.schemaName : undefined,
        certified: d.certified === true,
        why: "读取过表结构",
      });
      changed.evidence = { ...this.evidence };
    }


    if (tool === "execute_sql" && d.status !== "error") {
      /**
       * 用 SQL 里真实引用到的表**收口**「用到的表」：
       * 候选表再多，也只在查询里出现过的那几张才算依据。
       */
      const executed = typeof d.executedSql === "string" ? d.executedSql : "";
      const used = this.candidates.filter((c) => mentionsTable(executed, c.name));
      if (used.length > 0) {
        this.evidence.tables = used.map((c) => ({ ...c, why: c.why }) );
        changed.evidence = { ...this.evidence };
      }
      /**
       * 数据源来源：只记**实际执行过**的库（入参里的 datasourceId）。
       *
       * `workspace` 是结果工作区，不是物理数据源，不进来源；
       * 名字优先取入参（模型从 list_datasources 拿到的）—— 取不到就只留 id，
       * 前端显示 id 也不影响「这一轮查了哪个库」这个事实。
       */
      const dsId = typeof (args as { datasourceId?: unknown } | undefined)?.datasourceId === "string"
        ? ((args as { datasourceId: string }).datasourceId)
        : "";
      if (dsId && dsId !== "workspace" && !this.executedDatasources.some((x) => x.id === dsId)) {
        const known = this.evidence.tables.find((t) => t.datasourceId === dsId)?.datasourceName;
        this.executedDatasources.push({ id: dsId, ...(known ? { name: known } : {}) });
      }
    }

    if (tool === "execute_sql" && d.status !== "error") {
      const columns = (d.columns as { name: string; type: string }[] | undefined) ?? [];
      const rw = (d.appliedRewrites as RawRewrites | undefined) ?? {};
      const runId = typeof d.runId === "string" && d.runId ? d.runId : undefined;
      const inlineRows = (d.rows as Record<string, unknown>[] | undefined) ?? [];
      /**
       * **两条水管**：`d.rows` 是给模型看的预览（previewRows，默认 20 行），
       * 而结果面板、图表、导出要的是**真实数据**。结果落盘后就是 `run_cache.<runId>`，
       * 这里按 runId 读一页即可 —— 与前端「加载更多」走同一条 `readPage`
       * （归属校验 + RLS + 显式列清单）。
       *
       * 读不到（未落盘 / 已过期 / PG 抖动）就退回内联行：展示层的问题不能影响任务，
       * 而降级路径（cached=false）本来也只有内联这一份数据。
       */
      const page = runId && d.cached === true ? await this.firstPage(runId, columns, inlineRows.length) : [];
      const rows = page.length > 0 ? page : inlineRows;
      const totalRows = typeof d.totalRows === "number" ? d.totalRows : rows.length;
      const isComplete = d.isComplete !== false;
      const expiresAt =
        d.cached === true ? new Date(Date.now() + RESULT_TTL_SECONDS * 1000).toISOString() : undefined;
      const label = typeof (args as { label?: unknown } | undefined)?.label === "string"
        ? String((args as { label: string }).label).trim()
        : "";

      /**
       * 本轮清单：**不覆盖**主结果集，只追加。
       * dataset 仍然是最后一次（旧的展示口径，例如「查看结果 · N 行」的按钮文案），
       * 清单才是「这一轮到底产出过哪些结果」的完整事实。
       */
      this.results.push({
        runId,
        label: label || `第 ${this.results.length + 1} 次查询`,
        columns,
        rows,
        totalRows,
        hasMore: totalRows > rows.length,
        durationMs: typeof d.durationMs === "number" ? d.durationMs : undefined,
        cached: d.cached === true,
        isComplete,
        expiresAt,
        index: this.results.length + 1,
      });
      changed.results = this.results;

      changed.dataset = {
        columns,
        rows,
        totalRows: typeof d.totalRows === "number" ? d.totalRows : rows.length,
        hasMore: totalRows > rows.length,
        durationMs: typeof d.durationMs === "number" ? d.durationMs : undefined,
        /**
         * 资产的**身份**必须一起带走：前端靠 runId 翻页 / 引用 / 判断是否过期。
         * 没有它，前端只能显示「（已截断）」然后无下文（改造前就是这样）。
         */
        runId,
        cached: d.cached === true,
        isComplete,
        expiresAt,
        label: label || undefined,
      };
      changed.query = {
        sql: typeof d.executedSql === "string" ? d.executedSql : "",
        executedSql: typeof d.executedSql === "string" ? d.executedSql : "",
        rowFilters: (rw.rowFilters ?? []).map((f) => ({
          column: f.column ?? "",
          operator: f.operator ?? "in",
          values: f.values ?? [],
          scopeName: f.scopeName ?? "数据范围",
          table: f.table,
        })),
        columnMasks: (rw.columnMasks ?? []).map((m) => ({
          column: m.column ?? "",
          action: m.action ?? "mask",
          scopeName: m.scopeName ?? "数据范围",
        })),
        defaultFilters: (rw.defaultFilters ?? []).map((f) => ({ table: f.table ?? "", sql: f.sql ?? "" })),
        limitAppended: rw.limitAppended === true,
        warnings: (d.warnings as string[] | undefined) ?? [],
      };
    }

    if (tool === "export_data") {
      const entry = toTaskExport(d, args);
      if (entry) {
        const assigned = this.addExport(entry);
        changed.exports = assigned;
      }
    }

    if (tool === "sandbox_load_data" || tool === "sandbox_run_python") {
      // 数据是否只加载了前 1000 行、脚本是否超时/输出截断：这些都必须让用户在回答里看到
      const incoming = tool === "sandbox_load_data" ? d.warnings : d.notes;
      if (Array.isArray(incoming)) {
        const next = [...(this.outcome.warnings ?? [])];
        for (const w of incoming) {
          if (typeof w === "string" && w.trim() && !next.includes(w)) next.push(w);
        }
        if (next.length !== (this.outcome.warnings ?? []).length) {
          this.outcome.warnings = next;
          changed.warnings = next;
        }
      }
    }

    if (tool === "sandbox_publish_artifact") {
      const entry = toTaskArtifact(d);
      if (entry) {
        const assigned = this.addArtifact(entry);
        changed.artifacts = assigned;
      }
    }

    if (Object.keys(changed).length > 0) {
      Object.assign(this.outcome, changed);
      this.emit({ type: "outcome", outcome: changed });
    }
  }

  /**
   * 登记一份导出文件，返回**本轮最新的完整清单**。
   *
   * 去重规则：同一个 runId 只留一条（覆盖成最新的）。模型重试 / 换个 label 再导一次
   * 很常见，同一份数据在界面上排成两行只会让用户以为有两个文件。
   * `index` 跟 runId 绑定而不跟位置走 —— 覆盖时序号保持不变，避免「导出 2」突然跳到「导出 1」。
   */
  private addExport(entry: Omit<TaskExport, "index">): TaskExport[] {
    const at = this.exports.findIndex((e) => e.runId === entry.runId);
    if (at >= 0) {
      this.exports[at] = { ...entry, index: this.exports[at].index };
    } else {
      this.exports.push({ ...entry, index: this.exports.length + 1 });
    }
    return [...this.exports];
  }

  /** 登记一份产物；同一路径重复发布只保留最新一条（服务端也会覆盖同一行） */
  private addArtifact(entry: Omit<TaskArtifact, "index">): TaskArtifact[] {
    const at = this.artifacts.findIndex((a) => a.path === entry.path || a.artifactId === entry.artifactId);
    if (at >= 0) {
      this.artifacts[at] = { ...entry, index: this.artifacts[at].index };
    } else {
      this.artifacts.push({ ...entry, index: this.artifacts.length + 1 });
    }
    return [...this.artifacts];
  }

  /**
   * 结果集首屏：**从持久化层按 runId 读一页**，而不是用工具内联的预览行。
   *
   * 与前端「加载更多」（`/api/query-runs/<runId>`）是同一套：`resolveRunMeta`
   * （归属 / 状态 / 过期）+ `readPage`（runner 只读 + RLS）。前端后续翻页从
   * `rows.length` 接着读，所以这里读多少行就决定了首屏多大。
   *
   * 返回空数组时调用方退回内联行 —— 展示层的失败不能影响 Agent 运行。
   */
  async firstPage(
    runId: string,
    columns: { name: string; type: string }[],
    inlineCount: number,
  ): Promise<Record<string, unknown>[]> {
    try {
      const hit = await resolveRunMeta(runId, this.userId);
      if (!hit.ok || hit.expired) return [];
      // 内联已给到模型的不能反而更少；上限与 /api/query-runs 的 MAX_LIMIT 一致
      const limit = Math.min(Math.max(inlineCount, FIRST_PAGE_ROWS), MAX_PAGE_ROWS);
      // 台账里的 columns 才是落盘建表时的真实列（含 dataType / role），优先用它
      const cols = hit.run.columns.length > 0 ? hit.run.columns : columns.map((c) => ({ ...c, dataType: c.type }));
      return await readPage(runId, cols, this.userId, 0, limit);
    } catch {
      return [];
    }
  }

  /** 增量累积的成果（dataset / results / query / evidence / exports / artifacts），供 runTask 合成最终结果 */
  get accumulated(): Partial<TaskOutcome> {
    return {
      ...this.outcome,
      results: this.results,
      exports: this.exports,
      artifacts: this.artifacts,
      evidence: { ...this.evidence, datasources: [...this.executedDatasources] },
    };
  }

  /** 轨迹快照（供落库） */
  get trace(): TraceItem[] {
    return this.traceItems;
  }

  /** 步骤与阶段快照（供落库：连接断掉的轮次跑完后由 runTask 写库） */
  get snapshot(): { steps: TaskStep[]; phases: TaskPhase[] } {
    return { steps: this.steps, phases: this.phases };
  }

  /** 把仍处于 running 的轨迹项收尾（中断的模型/工具调用不会有结束事件） */
  settleTrace(): void {
    for (const item of this.traceItems) {
      if (item.status !== "running") continue;
      item.status = "error";
      item.durationMs = this.elapsed() - item.startMs;
      item.summary = item.summary || "未完成";
    }
    this.runningModel = null;
    this.runningTools = [];
    this.emit({ type: "trace", items: this.traceItems });
  }

  /** 把仍处于 running 的步骤收尾为 error（被中断的调用不会有结束事件） */
  settle(): void {
    for (const step of this.steps) {
      if (step.status !== "running") continue;
      step.status = "error";
      step.summary = step.summary || "未完成";
      this.emitStep(step);
    }
  }

  /** 最终成果（在 done 时一次性下发，覆盖增量过程中可能缺失的字段） */
  finalize(outcome: TaskOutcome): void {
    this.outcome = outcome;
    this.emit({ type: "outcome", outcome });
  }

  /* ---------------------------------------------------------------- 内部 */

  private onToolStart(tool: string, args: unknown, toolCallId?: string): void {
    /**
     * 工具调用的轨迹项：与步骤互相独立 ——
     * 步骤是「给用户看的主线」（会折叠辅助调用），轨迹是「给排查用的全量记录」（一次不落）。
     */
    const item = this.pushTrace({
      kind: "tool",
      title: tool,
      status: "running",
      startMs: this.elapsed(),
      summary: summarizeArgs(tool, args),
      input: args,
    });
    this.runningTools.push(item);
    void toolCallId;
    const phase = phaseOf(tool);
    this.ensurePhase(phase);

    if (isStandalone(tool)) {
      const placeholder = this.carriedByPhase.get(phase);
      /**
       * 复用本阶段的占位步骤：`get_table_detail ×2 → search_assets` 这种情况里，
       * 查资料是为主步骤铺路的，拆成两行反而看不出「它是同一次定位」。
       */
      const step: TaskStep = placeholder && !placeholder.tool
        ? Object.assign(placeholder, {
            tool,
            status: "running" as const,
            summary: summarizeArgs(tool, args),
          })
        : { id: `s${++this.seq}`, tool, phase, status: "running", summary: summarizeArgs(tool, args) };
      if (!this.steps.includes(step)) this.steps.push(step);
      this.carriedByPhase.set(phase, step);
      this.pendingFor(tool).push(step);
      this.emitStep(step);
      return;
    }

    /**
     * 辅助工具折叠：挂到**本阶段最近的一个主步骤**上，只累加 sideCalls。
     *
     * 本阶段还没有主步骤时，先建一个「占位主步骤」（tool 留空、用阶段名展示），
     * 等该阶段的主步骤真正出现时再复用 —— 否则「读取表结构 ×3」会各占一行。
     */
    let carrier = this.carriedByPhase.get(phase);
    if (!carrier) {
      carrier = {
        id: `s${++this.seq}`,
        tool: "",
        phase,
        status: "ok",
        summary: summarizeArgs(tool, args),
        sideCalls: 0,
      };
      this.steps.push(carrier);
      this.carriedByPhase.set(phase, carrier);
    }
    carrier.sideCalls = (carrier.sideCalls ?? 0) + 1;
    // 摘要只在占位阶段（还没有主步骤）时跟着更新；主步骤一旦就位就保持它的语义
    if (!carrier.tool) carrier.summary = summarizeArgs(tool, args);
    // 不入 pending：结束事件只更新 sideCalls/耗时，不需要「认领」一个步骤
    this.emitStep(carrier);
  }

  private pendingFor(tool: string): TaskStep[] {
    let q = this.pending.get(tool);
    if (!q) {
      q = [];
      this.pending.set(tool, q);
    }
    return q;
  }

  private ensurePhase(phase: StepPhase): void {
    if (this.emittedPhases.has(phase)) return;
    this.emittedPhases.add(phase);
    const full: TaskPhase = { phase, ...PHASE_TEXT[phase] };
    this.phases.push(full);
    this.emit({ type: "phase", phase: full, elapsedMs: this.elapsed() });
  }

  private addTable(t: TaskEvidence["tables"][number]): void {
    /**
     * 去重键必须带 schema：`pd_shanxi.holidays` 与 `default.holidays` 是两张不同的表，
     * 只按表名去重会让它们合并成一条，用户看不出到底用了哪个。
     */
    const key = t.objectId ?? `${t.schemaName ?? ""}.${t.name}`;
    if (!t.name || this.seenTables.has(key)) return;
    this.seenTables.add(key);
    this.evidence.tables.push(t);
  }
}

/* ------------------------------------------------------------------ 辅助 */

type RawTable = {
  objectId?: string;
  datasourceId?: string;
  name?: string;
  displayName?: string;
  schemaName?: string;
  certified?: boolean;
  /**
   * 新结构（search-assets 召回升级）：`keyword` 是输入词条、`field` 是命中的治理资产类型、
   * `matchedTerm` 是资产上配的那个词。旧结构是 `{ kind, text }`，两种都要能读——
   * 历史 turn 的工具返回仍存在库里，`evidence.why` 重新折叠时会经过这里。
   */
  matchReasons?: { kind?: string; text?: string; keyword?: string; field?: string; matchedTerm?: string }[];
};

type RawRewrites = {
  rowFilters?: { column?: string; operator?: string; values?: string[]; scopeName?: string; table?: string }[];
  columnMasks?: { column?: string; action?: string; scopeName?: string }[];
  defaultFilters?: { table?: string; sql?: string }[];
  limitAppended?: boolean;
};

/**
 * `export_data` 的工具返回 → 前端可展示的 `TaskExport`。
 *
 * 三条硬规则（都来自「展示层不能让用户误读数据」这个底线）：
 *   1. **没有 downloadUrl 就不登记**：地址是这份产物的全部价值，缺了就只是一条噪音；
 *   2. 地址只接受站内相对路径：工具返回值理论上来自模型，不能让它渲染成指向外站的链接；
 *   3. runId 缺失时用地址兜底做身份（仍然能去重）。
 */
export function toTaskExport(d: Record<string, unknown>, args?: unknown): Omit<TaskExport, "index"> | null {
  if (d.status !== undefined && d.status !== "success") return null;
  const rawUrl = typeof d.downloadUrl === "string" ? d.downloadUrl.trim() : "";
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) return null;

  const runId = typeof d.runId === "string" && d.runId ? d.runId : rawUrl;
  const label = typeof (args as { label?: unknown } | undefined)?.label === "string"
    ? String((args as { label: string }).label).trim() || undefined
    : undefined;

  return {
    runId,
    downloadUrl: rawUrl,
    filename: typeof d.filename === "string" && d.filename ? d.filename : `${runId}.csv`,
    format: "csv",
    knownRows: typeof d.knownRows === "number" ? d.knownRows : 0,
    truncatedByProbe: d.truncatedByProbe === true,
    aggregated: d.aggregated === true,
    maxRows: typeof d.maxRows === "number" ? d.maxRows : undefined,
    maskedColumns: (d.maskedColumns as string[] | undefined) ?? [],
    warnings: ((d.warnings as string[] | undefined) ?? []).filter((w) => typeof w === "string" && w.length > 0),
    label,
  };
}

/**
 * `sandbox_publish_artifact` 的工具返回 → 前端可展示的 TaskArtifact。
 *
 * 与 toTaskExport 同一条闸口：地址必须是站内相对路径，没有下载地址就不登记。
 */
export function toTaskArtifact(d: Record<string, unknown>): Omit<TaskArtifact, "index"> | null {
  if (d.status !== undefined && d.status !== "success") return null;
  const rawUrl = typeof d.downloadUrl === "string" ? d.downloadUrl.trim() : "";
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) return null;
  const path = typeof d.path === "string" ? d.path : "";
  const artifactId = typeof d.artifactId === "string" ? d.artifactId : rawUrl;
  const filename = typeof d.filename === "string" && d.filename ? d.filename : artifactId;
  const rawPreview = typeof d.previewUrl === "string" ? d.previewUrl.trim() : "";
  const previewUrl = rawPreview.startsWith("/") && !rawPreview.startsWith("//") ? rawPreview : undefined;
  return {
    artifactId,
    path,
    filename,
    mime: typeof d.mime === "string" ? d.mime : "application/octet-stream",
    size: typeof d.size === "number" ? d.size : 0,
    title: typeof d.title === "string" && d.title ? d.title : undefined,
    description: typeof d.description === "string" && d.description ? d.description : undefined,
    downloadUrl: rawUrl,
    previewUrl,
    previewable: d.previewable === true,
    warnings: ((d.warnings as string[] | undefined) ?? []).filter((w) => typeof w === "string" && w.length > 0),
  };
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 开始事件里没有 args 时（sdk 记录过则优先用），给出一句「正在做什么」 */
function summarizeArgs(tool: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  if (tool === "sandbox_load_data") {
    return `加载结果 ${String(a.runId ?? "")}（${a.mode === "full" ? "全量" : "缓存"}）`;
  }
  if (tool === "sandbox_run_python") {
    const lines = typeof a.code === "string" ? a.code.split("\n").length : 0;
    return `运行 Python（${lines} 行代码）`;
  }
  if (tool === "sandbox_publish_artifact") {
    return `发布 ${String(a.path ?? "产物")}`;
  }
  if (tool === "bash") {
    const cmd = typeof a.command === "string" ? a.command.trim().split("\n")[0] : "";
    return cmd ? `$ ${cmd.slice(0, 100)}` : "运行沙箱命令";
  }
  if (tool === "read" || tool === "write" || tool === "edit") {
    const path = typeof a.path === "string" ? a.path : "";
    return path ? `${STEP_LABEL[tool] ?? tool} ${path}` : (STEP_LABEL[tool] ?? tool);
  }
  if (typeof a.query === "string") return `检索「${a.query}」`;
  // tableId 可能是 internal id（obj_xxx），Agent 也会直接给物理表名；只展示像表名的那个
  if (typeof a.tableId === "string") {
    return a.tableId.startsWith("obj_") ? "读取候选表结构" : `表 ${a.tableId}`;
  }
  if (typeof a.assetType === "string" || typeof a.domain === "string") {
    const asset = a.assetType === "metric" ? "指标" : "表";
    const bits = [typeof a.domain === "string" ? `业务域「${a.domain}」` : "", a.certifiedOnly === true ? "已认证" : ""].filter(Boolean);
    return bits.length ? `浏览${asset} · ${bits.join(" · ")}` : `浏览${asset}目录`;
  }
  if (typeof a.metricId === "string") return `指标 ${a.metricId}`;
  if (typeof a.columnName === "string") return `字段 ${String(a.tableName ?? "")}.${a.columnName}`;
  if (typeof a.baseTable === "string") return `${a.baseTable} → ${((a.targetTables as string[]) ?? []).join("、")}`;
  if (typeof a.sql === "string") return "生成并执行 SQL";
  // export_data 的入参只有 runId / label：说「准备导出文件」，不把 runId 当正文展示
  if (tool === "export_data") return typeof a.label === "string" && a.label ? `导出「${a.label}」` : "准备导出文件";
  return STEP_LABEL[tool] ?? tool;
}

/**
 * SQL 里是否引用了这张表（FROM / JOIN 后的标识符，允许带库名与引号）。
 * 只做**包含**判断，不解析语法：这里用于「筛选依据」，漏判只会少显示一张表。
 */
export function mentionsTable(sql: string, tableName: string): boolean {
  if (!sql || !tableName) return false;
  const escaped = tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:from|join)\\s+["\\x60\\[]?(?:[\\w$]+["\\x60\\]]?\\.)?["\\x60\\[]?${escaped}["\\x60\\]]?(?![\\w$])`, "i").test(sql);
}

function truncate(text: string, n: number): string {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** 工具返回原文：能解析就存结构化，否则存字符串 */
function parseOrText(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return truncate(text, 2000);
  }
}

/**
 * 把模型的最终回答转成轨迹列表里的一行可读摘要。
 *
 * 最终回答现在是 Markdown；如果历史模型仍输出旧的 JSON 信封，先取出 summary，
 * 否则把 Markdown 去标记后截断。直接截断 JSON 会把 `{"summary": "..."` 印在轨迹里。
 */
export function readableAnswer(text: string): string {
  const raw = (text ?? "").trim();
  if (!raw) return "（无文本输出）";
  const env = detectAnswerEnvelope(raw);
  if (env) return truncate(env.summary || env.explanation, 120);
  return truncate(plainPreview(raw, 120) || raw, 120);
}
