/**
 * 代码沙箱 / 产物 · 纯函数单测（不连数据库、不连沙箱服务）
 *
 *   npx tsx scripts/test-sandbox.ts
 *
 * 覆盖展示层与工具返回最关键的契约：
 *   - sandbox_publish_artifact 的返回只有站内地址才会被显示；外部地址必须拒绝
 *   - 同一路径重复发布只保留一条产物、序号稳定
 *   - 产物的 MIME / 预览判定 / 文件名清理（下载头里的路径穿越与 XSS 入口）
 */
import assert from "node:assert/strict";
import { TaskFolder, isStandalone, phaseOf, summarizeToolResult, toTaskArtifact, type TaskStreamEvent } from "../src/server/agent/run-stream";
import {
  artifactKindLabel,
  artifactPreviewHref,
  artifactSizeLabel,
  artifactTitle,
  isImageArtifact,
  safeArtifactHref,
} from "../src/app/(console)/chat/artifact-logic";
import {
  basenameOfPath,
  isPreviewableMime,
  mimeForFilename,
  sanitizeArtifactFilename,
} from "../src/server/artifacts/mime";
import { sandboxCsvChunk, sandboxCsvEscape, sandboxCsvHeader } from "../src/server/sandbox/csv";
import { fullCsvStream } from "../src/server/sandbox/data";
import { sandboxWorkspaceKey } from "../src/server/sandbox/session";
import { AGENT_TOKEN_PREFIX, createAgentToken, verifyAgentToken } from "../src/server/agent/agent-token";
import { buildPiSystemPrompt } from "../src/server/agent/pi-prompt";
import { buildAgentToolProfile } from "../src/server/mcp/agent-tools";
import type { ExportTarget } from "../src/server/export/session";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

async function atest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

const payload = {
  status: "success",
  artifactId: "art_abc",
  path: "outputs/chart.png",
  filename: "chart.png",
  mime: "image/png",
  size: 2048,
  title: "月度趋势",
  description: "各品类销售额",
  downloadUrl: "/api/artifacts/art_abc",
  previewUrl: "/api/artifacts/art_abc?inline=1",
  previewable: true,
  warnings: [],
};

console.log("\n[artifact-logic · 展示安全]");

test("只接受站内相对地址", () => {
  assert.equal(safeArtifactHref("/api/artifacts/x"), "/api/artifacts/x");
  assert.equal(safeArtifactHref("//evil.com/x"), null);
  assert.equal(safeArtifactHref("https://evil.com/x"), null);
  assert.equal(safeArtifactHref("javascript:alert(1)"), null);
});

test("大小 / 标题 / 类型标签", () => {
  assert.equal(artifactSizeLabel(0), "0 B");
  assert.equal(artifactSizeLabel(2048), "2.0 KB");
  assert.equal(artifactSizeLabel(2 * 1024 * 1024), "2.0 MB");
  assert.equal(artifactTitle({ title: "  ", filename: "a.png" }), "a.png");
  assert.equal(artifactKindLabel("text/html"), "HTML 报表");
  assert.equal(artifactKindLabel("image/png"), "图片");
  assert.equal(isImageArtifact("image/png"), true);
  assert.equal(isImageArtifact("application/pdf"), false);
});

test("预览地址非法时返回 null", () => {
  assert.equal(artifactPreviewHref({ previewUrl: "/api/artifacts/x?inline=1" }), "/api/artifacts/x?inline=1");
  assert.equal(artifactPreviewHref({ previewUrl: "//evil.com" }), null);
  assert.equal(artifactPreviewHref({}), null);
});

console.log("\n[mime · 文件类型]");

test("扩展名 → MIME（大小写无关）", () => {
  assert.equal(mimeForFilename("report.HTML"), "text/html");
  assert.equal(mimeForFilename("chart.png"), "image/png");
  assert.equal(mimeForFilename("data.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.equal(mimeForFilename("unknown.bin"), "application/octet-stream");
});

test("只有安全类型允许内联预览", () => {
  assert.equal(isPreviewableMime("image/png"), true);
  assert.equal(isPreviewableMime("application/pdf"), true);
  assert.equal(isPreviewableMime("text/html"), true);
  assert.equal(isPreviewableMime("application/zip"), false);
  assert.equal(isPreviewableMime("text/csv"), false);
});

test("文件名清理会去掉路径与控制字符", () => {
  assert.equal(sanitizeArtifactFilename("a/b:c\\d.png"), "abcd.png");
  assert.equal(sanitizeArtifactFilename("  "), "artifact");
  assert.equal(basenameOfPath("outputs/report.html"), "report.html");
});

console.log("\n[sandbox CSV · 数据必须原样进入 pandas]");

test("不会给 - + = @ 开头的值加单引号（那是导出给 Excel 的防护）", () => {
  assert.equal(sandboxCsvEscape("-5"), "-5");
  assert.equal(sandboxCsvEscape("+86"), "+86");
  assert.equal(sandboxCsvEscape("=SUM(A1)"), "=SUM(A1)");
  assert.equal(sandboxCsvEscape("@user"), "@user");
});

test("含逗号 / 引号 / 换行的值按 RFC 4180 加引号", () => {
  assert.equal(sandboxCsvEscape('a,b'), '"a,b"');
  assert.equal(sandboxCsvEscape('a"b'), '"a""b"');
  assert.equal(sandboxCsvEscape("a\nb"), '"a\nb"');
  assert.equal(sandboxCsvEscape(null), "");
  assert.equal(sandboxCsvEscape({ a: 1 }), '"{""a"":1}"');
});

test("CSV 文件头与数据行", () => {
  const cols = [{ name: "region" }, { name: "note" }];
  assert.equal(sandboxCsvHeader(cols), "region,note\r\n");
  assert.equal(
    sandboxCsvChunk(cols, [{ region: "华东", note: "-5" }, { region: "华北", note: "a,b" }]),
    '华东,-5\r\n华北,"a,b"\r\n',
  );
});

console.log("\n[fullCsvStream · 全量导出进入沙箱]");

await atest("不写 BOM、不写截断标记；表头 + 数据行原样写出", async () => {
  const rows = [
    { region: "华东", sales: 100, note: "-5" },
    { region: "华北", sales: 200, note: "=SUM(A1)" },
    { region: "华东", sales: 150, note: "a,b" },
  ];
  const cols = [
    { name: "region", dataType: "TEXT" },
    { name: "sales", dataType: "BIGINT" },
    { name: "note", dataType: "TEXT" },
  ];
  const target: ExportTarget = {
    runId: "run_fake",
    datasourceId: "ds_fake",
    datasourceName: "fake",
    sql: "SELECT region, sales, note FROM sales",
    dialect: "sqlite",
    handle: {
      sqliteClient: {
        execute: async () => ({
          columns: cols.map((c) => c.name),
          rows: rows.map((r) => [r.region, r.sales, r.note]),
        }),
      },
    },
    columns: cols,
    aggregated: false,
    isComplete: false,
    maskedColumns: [],
    filename: "x.csv",
    timeoutMs: 10_000,
  };
  const { stream, stats } = fullCsvStream(target, 1024 * 1024);
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  assert.equal(text, "region,sales,note\r\n华东,100,-5\r\n华北,200,=SUM(A1)\r\n华东,150,\"a,b\"\r\n");
  assert.equal(stats.rows, 3);
  assert.equal(stats.truncated, false);
  assert.equal(stats.failed, null);
});

console.log("\n[workspaceKey · 跨容器/重启恢复同一工作区]");

test("同一用户同一会话得到稳定 key；不同会话/用户不同", () => {
  const a = sandboxWorkspaceKey({ userId: "u1", conversationId: "conv_1" });
  const a2 = sandboxWorkspaceKey({ userId: "u1", conversationId: "conv_1", turnId: "turn_should_not_matter" });
  const b = sandboxWorkspaceKey({ userId: "u1", conversationId: "conv_2" });
  const c = sandboxWorkspaceKey({ userId: "u2", conversationId: "conv_1" });
  assert.match(a, /^[a-f0-9]{32}$/);
  assert.equal(a, a2);
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  // 没有 conversationId 时按轮次隔离
  assert.notEqual(
    sandboxWorkspaceKey({ userId: "u1", turnId: "turn_1" }),
    sandboxWorkspaceKey({ userId: "u1", turnId: "turn_2" }),
  );
});

console.log("\n[agent token · 沙箱内 Pi worker 的短时能力令牌]");

test("签发后可验证，且绑定用户 / 会话 / 模式", () => {
  const t = createAgentToken({ userId: "u1", conversationId: "conv_1", mode: "ask" });
  assert.ok(t.startsWith(AGENT_TOKEN_PREFIX));
  const c = verifyAgentToken(t);
  assert.ok(c);
  assert.equal(c.sub, "u1");
  assert.equal(c.conv, "conv_1");
  assert.equal(c.mode, "ask");
  assert.ok(c.exp > Math.floor(Date.now() / 1000));
  // 建图是第三种模式，同样需要能签发/校验会话级令牌
  const chartToken = createAgentToken({ userId: "u1", conversationId: "conv_1", mode: "chart" });
  const chartClaims = verifyAgentToken(chartToken);
  assert.equal(chartClaims?.mode, "chart");
});

test("篡改签名 / 过期 / 错误前缀都会被拒绝", () => {
  const t = createAgentToken({ userId: "u1", conversationId: "conv_1", mode: "govern" });
  assert.ok(verifyAgentToken(`${t.slice(0, -1)}x`) === null);
  assert.ok(verifyAgentToken(t.replace(AGENT_TOKEN_PREFIX, "abi_pat_")) === null);
  const expired = createAgentToken({ userId: "u1", conversationId: "conv_1", mode: "ask", ttlSeconds: -1 });
  assert.equal(verifyAgentToken(expired), null);
});

console.log("\n[toTaskArtifact · 工具返回到前端]");

test("合法返回被折叠成 TaskArtifact", () => {
  const a = toTaskArtifact(payload)!;
  assert.equal(a.artifactId, "art_abc");
  assert.equal(a.path, "outputs/chart.png");
  assert.equal(a.downloadUrl, "/api/artifacts/art_abc");
  assert.equal(a.previewUrl, "/api/artifacts/art_abc?inline=1");
  assert.equal(a.previewable, true);
});

test("外部下载地址 / 非成功状态不登记", () => {
  assert.equal(toTaskArtifact({ ...payload, downloadUrl: "//evil.com/x" }), null);
  assert.equal(toTaskArtifact({ ...payload, downloadUrl: "https://evil.com/x" }), null);
  assert.equal(toTaskArtifact({ ...payload, status: "error" }), null);
});

test("外部预览地址被丢掉而不是原样传给前端", () => {
  const a = toTaskArtifact({ ...payload, previewUrl: "//evil.com/p" })!;
  assert.equal(a.previewUrl, undefined);
});

console.log("\n[TaskFolder · 沙箱工具折叠]");

test("run_python 独立成行且属于 analyze 阶段", () => {
  assert.equal(phaseOf("sandbox_run_python"), "analyze");
  assert.equal(phaseOf("sandbox_load_data"), "analyze");
  assert.equal(phaseOf("sandbox_publish_artifact"), "deliver");
  assert.equal(isStandalone("sandbox_run_python"), true);
  assert.equal(isStandalone("sandbox_publish_artifact"), true);
  assert.equal(isStandalone("sandbox_load_data"), false);
  assert.equal(phaseOf("bash"), "analyze");
  assert.equal(isStandalone("bash"), true);
});

test("工具摘要包含行数/文件名，不把 JSON 全量塞给用户", () => {
  const s = summarizeToolResult("sandbox_load_data", JSON.stringify({ status: "success", rows: 42, file: "data/a.csv" }));
  assert.ok(s.includes("42 行"));
  assert.ok(s.includes("data/a.csv"));
  const p = summarizeToolResult("sandbox_publish_artifact", JSON.stringify(payload));
  assert.ok(p.includes("chart.png"));
});

await atest("产物进入 outcome.artifacts，同路径重复发布覆盖且序号稳定", async () => {
  const events: TaskStreamEvent[] = [];
  const folder = new TaskFolder((e) => events.push(e));
  folder.push({ type: "tool_start", tool: "sandbox_publish_artifact", args: { path: "outputs/chart.png" } });
  await folder.onToolDone("sandbox_publish_artifact", true, 10, JSON.stringify(payload));
  const first = events.filter((e) => e.type === "outcome").pop() as Extract<TaskStreamEvent, { type: "outcome" }>;
  assert.equal(first.outcome.artifacts?.length, 1);
  assert.equal(first.outcome.artifacts?.[0].index, 1);

  folder.push({ type: "tool_start", tool: "sandbox_publish_artifact", args: { path: "outputs/chart.png" } });
  await folder.onToolDone(
    "sandbox_publish_artifact",
    true,
    12,
    JSON.stringify({ ...payload, artifactId: "art_new", title: "更新后的标题" }),
  );
  const last = events.filter((e) => e.type === "outcome").pop() as Extract<TaskStreamEvent, { type: "outcome" }>;
  assert.equal(last.outcome.artifacts?.length, 1);
  assert.equal(last.outcome.artifacts?.[0].artifactId, "art_new");
  assert.equal(last.outcome.artifacts?.[0].index, 1);
  assert.equal(folder.accumulated.artifacts?.length, 1);
});

console.log("\n[Pi worker · 系统提示词]");

test("平台工具名统一加 mcp__abi__ 前缀；sandbox:use 才出现本地代码节", () => {
  const oldUrl = process.env.ABI_SANDBOX_URL;
  const oldToken = process.env.ABI_SANDBOX_TOKEN;
  process.env.ABI_SANDBOX_URL = "http://sandbox";
  process.env.ABI_SANDBOX_TOKEN = "test";
  try {
    const withSandbox = {
      id: "u1",
      email: "u1@example.com",
      name: "测试",
      isAdmin: false,
      roleIds: [],
      permissions: ["ask:use", "sandbox:use"],
    } as never;
    const ask = buildPiSystemPrompt({ user: withSandbox, mode: "ask" });
    assert.ok(ask.includes("mcp__abi__execute_sql"));
    assert.ok(!/(?<!mcp__abi__)execute_sql/.test(ask));
    assert.ok(ask.includes("## 本地代码与产物"));
    assert.ok(ask.includes("mcp__abi__sandbox_publish_artifact"));

    const withoutSandbox = { ...(withSandbox as Record<string, unknown>), permissions: ["ask:use"] } as never;
    const askNoSandbox = buildPiSystemPrompt({ user: withoutSandbox, mode: "ask" });
    assert.ok(!askNoSandbox.includes("## 本地代码与产物"));

    const govern = buildPiSystemPrompt({ user: withSandbox, mode: "govern" });
    assert.ok(govern.includes("mcp__abi__govern_inspect"));
    assert.ok(!govern.includes("## 本地代码与产物"));

    const chart = buildPiSystemPrompt({
      user: withSandbox,
      mode: "chart",
      queryMaxRows: 250,
      dashboardDefaultDatePreset: "last_7d",
      dashboardMaxDateSpanDays: 30,
    });
    assert.ok(chart.includes("mcp__abi__create_chart"));
    assert.ok(!/(?<!mcp__abi__)create_chart/.test(chart));
    assert.ok(chart.includes("单图最多 250 行"));
    assert.ok(chart.includes("看板默认日期范围为 last_7d"));
    assert.ok(chart.includes("日期筛选一次跨度最长 30 天"));
    assert.ok(!chart.includes("## 本地代码与产物"));
  } finally {
    if (oldUrl === undefined) delete process.env.ABI_SANDBOX_URL;
    else process.env.ABI_SANDBOX_URL = oldUrl;
    if (oldToken === undefined) delete process.env.ABI_SANDBOX_TOKEN;
    else process.env.ABI_SANDBOX_TOKEN = oldToken;
  }
});

test("内部 MCP 工具池：ask 带数据桥、govern 带治理工具、chart 带建图工具，且都不暴露 ask_user / run_python", () => {
  const oldUrl = process.env.ABI_SANDBOX_URL;
  const oldToken = process.env.ABI_SANDBOX_TOKEN;
  process.env.ABI_SANDBOX_URL = "http://sandbox";
  process.env.ABI_SANDBOX_TOKEN = "test";
  try {
    const askUser = {
      id: "u1",
      email: "u1@example.com",
      name: "测试",
      isAdmin: false,
      roleIds: [],
      permissions: ["ask:use", "sandbox:use"],
    } as never;
    const ask = buildAgentToolProfile({ user: askUser, mode: "ask" }).tools.map((t) => t.name);
    assert.ok(ask.includes("execute_sql"));
    assert.ok(ask.includes("sandbox_load_data"));
    assert.ok(ask.includes("sandbox_publish_artifact"));
    assert.ok(!ask.includes("sandbox_run_python"));
    assert.ok(!ask.includes("ask_user"));
    assert.ok(!ask.includes("govern_inspect"));

    const askNoSandbox = {
      ...(askUser as Record<string, unknown>),
      permissions: ["ask:use"],
    } as never;
    const askTools = buildAgentToolProfile({ user: askNoSandbox, mode: "ask" }).tools.map((t) => t.name);
    assert.ok(!askTools.includes("sandbox_load_data"));

    const governUser = {
      ...(askUser as Record<string, unknown>),
      permissions: ["ask:use", "catalog:write"],
    } as never;
    const govern = buildAgentToolProfile({ user: governUser, mode: "govern" }).tools.map((t) => t.name);
    assert.ok(govern.includes("govern_inspect"));
    assert.ok(govern.includes("govern_submit"));
    assert.ok(!govern.includes("execute_sql"));
    assert.ok(!govern.includes("sandbox_load_data"));
    assert.ok(!govern.includes("ask_user"));

    const chartTools = buildAgentToolProfile({ user: askUser, mode: "chart" }).tools.map((t) => t.name);
    assert.ok(chartTools.includes("execute_sql"));
    assert.ok(chartTools.includes("get_table_detail"));
    assert.ok(chartTools.includes("create_chart"));
    assert.ok(chartTools.includes("update_chart"));
    assert.ok(chartTools.includes("list_charts"));
    assert.ok(chartTools.includes("get_query_run"));
    assert.ok(!chartTools.includes("sandbox_load_data"));
    assert.ok(!chartTools.includes("export_data"));
    assert.ok(!chartTools.includes("govern_inspect"));
    assert.ok(!chartTools.includes("ask_user"));
  } finally {
    if (oldUrl === undefined) delete process.env.ABI_SANDBOX_URL;
    else process.env.ABI_SANDBOX_URL = oldUrl;
    if (oldToken === undefined) delete process.env.ABI_SANDBOX_TOKEN;
    else process.env.ABI_SANDBOX_TOKEN = oldToken;
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
