/**
 * 会话式问数前端契约
 *
 * 与 `src/server/agent/run-stream.ts` / `turns.ts` 的形状一致，但**不 import 服务端模块**：
 * 前端包不该把 drizzle / Pi SDK 拖进来。两边改字段必须在同一提交里同步。
 *
 * 组织方式：**会话是最外层**，一个会话里有多轮（turn），每轮是一问一答。
 */

export type StepPhase = "env" | "discover" | "inspect" | "execute" | "analyze" | "deliver";

export type TaskStep = {
  id: string;
  /** 主工具名；空串表示该阶段还没有主步骤，是聚合行 */
  tool: string;
  phase: StepPhase;
  status: "running" | "ok" | "error";
  summary: string;
  sideCalls?: number;
  durationMs?: number;
};

export type TaskPhase = {
  phase: StepPhase;
  title: string;
  note: string;
};

export type TaskDataset = {
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  totalRows: number;
  hasMore: boolean;
  durationMs?: number;
  /** 结果集在 run_cache 里的 id（资产身份）：有它才能翻页 / 被 abi:// 引用 */
  runId?: string;
  /** 是否已落盘；false 时只是一份死快照 */
  cached?: boolean;
  /** 是否未被 maxRows 截断 */
  isComplete?: boolean;
  /** 结果表到期时间（ISO）；过期后应标注「历史快照，结果表已过期」 */
  expiresAt?: string;
  /** 模型给这次查询写的备注（探查 / 明细 / 核对…） */
  label?: string;
};

/**
 * 一轮里一次 `execute_sql` 的产出。
 *
 * 一轮追问会跑很多次查询，`dataset` 只留最后一份；清单把**全部**都留下，
 * 由用户在右栏切换查看（哪一份是「我要的」由用户自己认，不靠规则猜）。
 */
export type TurnResult = {
  runId?: string;
  /** 模型给的备注；没给时是「第 N 次查询」 */
  label: string;
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  totalRows: number;
  hasMore: boolean;
  durationMs?: number;
  cached?: boolean;
  isComplete?: boolean;
  expiresAt?: string;
  /** 在本轮成功查询里的序号（从 1 开始） */
  index: number;
};

/**
 * 一份已就绪的导出文件（服务端 `TaskExport` 的前端镜像）。
 *
 * 它来自 `export_data` 的工具返回，但**不是**从轨迹里解析出来的：
 * `TaskFolder` 在 `absorb` 时把它折叠进 `outcome.exports`，前端直接渲染成下载链接。
 * 让用户为了找一个 downloadUrl 去展开轨迹 JSON，是把工具的内部结构当成 UI 了。
 */
export type TaskExport = {
  /** 本轮里 export_data 的序号（从 1 开始） */
  index: number;
  runId: string;
  downloadUrl: string;
  filename: string;
  format: "csv";
  /** 台账已知行数（下限，配合 truncatedByProbe 解释） */
  knownRows: number;
  truncatedByProbe: boolean;
  aggregated: boolean;
  maxRows?: number;
  maskedColumns: string[];
  warnings: string[];
  /** 模型给这次导出起的名字 */
  label?: string;
};

/**
 * 一份 Agent 产物（服务端 TaskArtifact 的前端镜像）。
 *
 * 来自 sandbox_publish_artifact 的工具返回，由 TaskFolder 折叠进 outcome.artifacts；
 * 前端直接渲染成预览/下载卡，不需要用户展开轨迹找文件。
 */
export type TaskArtifact = {
  /** 本轮 sandbox_publish_artifact 的序号，从 1 开始 */
  index: number;
  artifactId: string;
  /** 沙箱工作区里的相对路径 */
  path: string;
  filename: string;
  mime: string;
  size: number;
  title?: string;
  description?: string;
  downloadUrl: string;
  previewUrl?: string;
  previewable?: boolean;
  warnings?: string[];
};

export type TaskQuery = {
  sql: string;
  executedSql: string;
  rowFilters: { column: string; operator: string; values: string[]; scopeName: string; table?: string }[];
  columnMasks: { column: string; action: string; scopeName: string }[];
  defaultFilters: { table: string; sql: string }[];
  limitAppended: boolean;
  warnings: string[];
};

export type TaskEvidence = {
  tables: {
    objectId?: string;
    datasourceId?: string;
    /** 数据源名字：会话里「必要时显示来源」用它，缺省时只显示表名 */
    datasourceName?: string;
    name: string;
    displayName?: string;
    schemaName?: string;
    certified?: boolean;
    why?: string;
  }[];
  metrics: { id?: string; code?: string; name: string; agg?: string; expression?: string }[];
  unmatchedTokens: string[];
  /** 本轮**实际**在哪些数据源上查过数（execute_sql 收口），跨库时会有多个 */
  datasources?: { id: string; name?: string }[];
};

export type TaskOutcome = {
  /** 最终回答正文（Markdown）；旧数据没有它，回退 render 时合并 summary / explanation */
  answer?: string;
  summary: string;
  /** 旧协议字段：新回答不再使用，保留给历史数据回放 */
  explanation: string;
  /** 主结果集（最终答复所依据的那一次） */
  dataset?: TaskDataset;
  /** 本轮所有成功查询的结果集，按执行顺序（含 dataset 那一个） */
  results?: TurnResult[];
  /** 本轮通过 export_data 交付的文件（按调用顺序，同一 runId 只留最新一条） */
  exports?: TaskExport[];
  /** 本轮通过 sandbox_publish_artifact 发布的产物（图表 / 报表 / 文件） */
  artifacts?: TaskArtifact[];
  query?: TaskQuery;
  evidence?: TaskEvidence;
  warnings: string[];
};

/**
 * 一轮的状态。
 *
 * `waiting` 不是独立的终态：它是「这一轮还没完，但正卡在等用户回答」——
 * 前端据此把输入框切成作答态、把「执行中」显示成「等你回答」。
 */
export type TaskStatus = "running" | "waiting" | "success" | "error" | "aborted";

/**
 * `GET /api/conversations/turn?conversationId=` 的返回：
 * 这个会话里有没有还在跑的轮次、是不是在等用户回答（刷新后重新接上用）。
 */
export type TurnStreamInfo = {
  running: boolean;
  turnId: string | null;
  input: TaskInput | null;
  awaitingAnswer: boolean;
  question: Omit<TurnQuestion, "answer" | "closedReason"> | null;
  /** 本会话的治理提案（重连 / 回放时据此把卡片挂回对应轮次） */
  proposals?: ProposalView[];
};

/* ------------------------------------------------------------------ 治理提案 */

/** 会话模式：智能问数 / 资产治理 */
export type ConversationMode = "ask" | "govern" | "chart";

/** 与 `server/govern/proposal-types.ts` 的 ProposalPatch 对齐（值是标量或字符串数组） */
export type ProposalValue = string | number | boolean | string[] | null;

export type ProposalDiff = { field: string; before: ProposalValue; after: ProposalValue };

export type ProposalItem = {
  itemId: string;
  tableName: string;
  schemaName?: string;
  datasourceName?: string;
  columnName?: string;
  diffs: ProposalDiff[];
  conflict?: { level: "warn"; reasons: string[] };
};

export type ProposalOp = {
  opIndex: number;
  op: string;
  label: string;
  target?: {
    targetId: string;
    entityType?: string;
    label?: string;
    before: Record<string, ProposalValue>;
    after: Record<string, ProposalValue>;
    diffs: ProposalDiff[];
  };
  /** 资源专用预览：删除影响面、口径绑定等 */
  detail?: {
    note?: string;
    items?: string[];
    definitionText?: string;
    beforeDefinitionText?: string;
    inputBindings?: { alias: string; path: string; resolved: boolean }[];
    [key: string]: unknown;
  };
  items: ProposalItem[];
  skippedAlreadyMatched: number;
};

export type ProposalPreview = {
  headline: string;
  counts: { tables: number; columns: number; domains: number; datasources: number };
  conflictCount: number;
  skippedAlreadyMatchedCount: number;
  warnings: string[];
};

export type ProposalStatus = "draft" | "pending" | "applying" | "applied" | "rejected" | "reverted";

export type ProposalView = {
  id: string;
  conversationId: string;
  turnId: string;
  title: string;
  summary: string;
  status: ProposalStatus;
  operations: ProposalOp[];
  preview: ProposalPreview;
  userEdits: {
    excludedItemIds?: string[];
    overrides?: Record<string, Record<string, ProposalValue>>;
    /** 已逐个确认应用 / 取消的操作（按 opIndex） */
    appliedOpIndexes?: number[];
    rejectedOpIndexes?: number[];
    reason?: string;
  };
  errorMessage: string;
  createdAt: number;
  resolvedAt: number | null;
  revertedAt: number | null;
  canApprove: boolean;
  /** 草稿是否可由当前用户提交（仅 draft 有意义） */
  canSubmit?: boolean;
};

/** Agent 通过 ask_user 提出的问题（本轮暂停等用户） */
export type TurnQuestion = {
  id: string;
  turnId: string | null;
  question: string;
  options?: string[];
  allowCustom: boolean;
  kind: "clarify" | "confirm";
  context?: string;
  /** 用户已答的内容；有它就不再接受作答 */
  answer?: string;
  /** 问题已失效（超时 / 本轮结束 / 用户停止） */
  closedReason?: "timeout" | "aborted" | "run_ended" | "unavailable";
};

/**
 * 一轮提问的**可选范围**：缺省 = 全部可问范围，由 Agent 自己按域和问题定位数据。
 *
 * 用户明确知道要查哪个库 / 哪个域时才收窄；它不是「执行落在哪个库」的指令。
 */
export type TaskScope = {
  datasourceId?: string;
  datasourceName?: string;
  domain?: string;
};

export type TaskInput = {
  question: string;
  scope?: TaskScope;
  /** 会话模式（续跑时沿用）；不落库，权威是 conversations.mode */
  mode?: ConversationMode;
};

/* ------------------------------------------------------------------ 会话 / 轮次 */

export type Conversation = {
  id: string;
  title: string;
  /** 会话模式：左侧列表按它分组，两种模式的历史互不混在一起 */
  mode: ConversationMode;
  /** 会话级可选范围（首次提问时确定） */
  scope: TaskScope;
  /** 最近一轮用到的数据源名 */
  datasourceName: string | null;
  turnCount: number;
  lastSummary: string;
  createdAt: number;
  updatedAt: number;
};

/** 服务端持久化的轮次（回放用） */
export type TurnRecord = {
  id: string;
  conversationId: string;
  seq: number;
  question: string;
  scope: TaskScope;
  /** 本轮**实际用到**的数据源（可能多个，也可能是空：只是聊天没查数） */
  datasourceIds: string[];
  /** 主数据源（= datasourceIds[0]） */
  datasourceId: string;
  datasourceName: string;
  status: TaskStatus;
  summary: string;
  explanation: string;
  steps: TaskStep[];
  phases: TaskPhase[];
  outcome: TaskOutcome | null;
  error: string;
  durationMs: number;
  createdAt: number;
};

/** 轨迹项（与 server/agent/run-stream.ts 的 TraceItem 对齐） */
export type TraceItem = {
  id: string;
  kind: "model" | "tool" | "assistant" | "thought" | "error";
  title: string;
  status: "running" | "ok" | "error";
  startMs: number;
  durationMs?: number;
  summary?: string;
  input?: unknown;
  output?: unknown;
  meta?: { model?: string; tokens?: { input?: number; output?: number } };
};

/** 对话流里的一条（user 提问 + assistant 回答） */
export type TurnItem = {
  turnId: string;
  seq: number;
  question: string;
  status: TaskStatus;
  phases: TaskPhase[];
  steps: TaskStep[];
  outcome: Partial<TaskOutcome>;
  /** 模型与工具调用的完整轨迹 */
  trace: TraceItem[];
  streamText: string;
  error?: string;
  durationMs: number;
  /** 本轮开始时刻（ms），用于计算「已运行多久」 */
  startedAt: number;
  /** 模型提出的问题（可能多次，按提出顺序） */
  questions?: TurnQuestion[];
  /** 本轮提交的治理提案（治理模式） */
  proposals?: ProposalView[];
};

/* ------------------------------------------------------------------ 事件 */

export type TurnStreamEvent =
  | {
      type: "turn_start";
      conversationId: string;
      turnId: string;
      seq: number;
      question: string;
      input: TaskInput;
      startedAt: number;
    }
  | { type: "step"; step: TaskStep; elapsedMs: number }
  | { type: "phase"; phase: TaskPhase; elapsedMs: number }
  | { type: "trace"; items: TraceItem[] }
  | { type: "text"; delta: string }
  | { type: "outcome"; outcome: Partial<TaskOutcome> }
  /**
   * 模型提问：本轮**暂停**等用户回答，不是新的一轮。
   *
   * 答复走后端 `/api/conversations/turn/answer`，它返回的是继续执行这个同一轮的另一条 SSE 流。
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
  | {
      type: "question_closed";
      id: string;
      answer?: string;
      reason?: "timeout" | "aborted" | "run_ended" | "unavailable";
      elapsedMs: number;
    }
  /** 模型提交了一份治理提案：前端立刻拉取并渲染卡片 */
  | { type: "proposal"; proposalId: string; turnId: string | null }
  | { type: "done"; status: TaskStatus; taskId: string; durationMs: number; error?: string }
  | { type: "failed"; taskId: string; message: string; durationMs: number };

/* ------------------------------------------------------------------ 展示元数据 */

/** 工具 → 展示名 */
export const TOOL_LABEL: Record<string, string> = {
  list_datasources: "列出数据源",
  search_assets: "检索治理资产",
  browse_catalog: "浏览资产目录",
  get_table_detail: "读取表结构",
  get_table_relations: "分析关联子图",
  // 已取消注册（软删除）；保留映射是为了历史对话回放时仍显示当时的工具名
  check_join_path: "验证关联路径",
  probe_column_values: "探测字段取值",
  execute_sql: "执行查询",
  list_query_runs: "查看历史结果",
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
  // 资源族工具（P0）；propose_governance 仅历史回放用
  govern_domain: "暂存业务域变更",
  govern_table: "暂存表配置",
  govern_column: "暂存字段配置",
  govern_tag: "暂存标签变更",
  govern_definition: "暂存业务口径",
  govern_relation: "暂存关联关系",
  govern_submit: "提交治理提案",
  propose_governance: "生成治理提案（旧）",
};

export function stepLabel(step: TaskStep): string {
  if (step.tool) return TOOL_LABEL[step.tool] ?? step.tool;
  const phaseName: Record<StepPhase, string> = {
    env: "核对环境",
    discover: "定位资产",
    inspect: "查资料",
    execute: "执行查询",
    analyze: "沙箱分析",
    deliver: "交付文件",
  };
  return phaseName[step.phase];
}

/** 轮次的一句话状态 */
export function turnStatusLabel(status: TaskStatus, running: boolean): string {
  if (status === "waiting") return "等你回答";
  if (running) return "执行中";
  switch (status) {
    case "success":
      return "已完成";
    case "error":
      return "失败";
    case "aborted":
      return "已停止";
    default:
      return "执行中";
  }
}
