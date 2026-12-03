/**
 * 电商测试集 · L1/L2 运行器（不需要 LLM）
 *
 *   npx tsx db/ecom/eval/run.ts                 # tool + ability 两层
 *   npx tsx db/ecom/eval/run.ts --layer tool    # 只跑工具契约
 *   npx tsx db/ecom/eval/run.ts --id T20 -v     # 跑一条并打印工具原始输出
 *   npx tsx db/ecom/eval/run.ts --json          # 输出机器可读结果
 *
 * 前置：bash db/ecom/reset.sh && npx tsx db/ecom/eval/setup.ts
 *
 * 判定原则：
 *   - 写着 optional 的断言只报告「软失败」，不计入硬失败（例如依赖当前数据快照的数值）
 *   - 数值断言与 golden 比对时用相对误差；数据重建过就自然落在阈值外，会在报告里点出来
 */
process.env.ABI_DB_FILE = process.env.ABI_DB_FILE ?? "data/eval/ecom-ability.db";

import { readFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const layerArg = (() => {
  // 只认 `--layer=x` 或 `--layer x`；原来的写法在没传 --layer 时会误吞下一个无关参数
  const eq = args.find((a) => a.startsWith("--layer="));
  if (eq) return eq.slice("--layer=".length);
  const i = args.indexOf("--layer");
  return i >= 0 ? args[i + 1] : "";
})();
const onlyId = args.includes("--id") ? args[args.indexOf("--id") + 1] : "";
const verbose = args.includes("-v") || args.includes("--verbose");
const jsonOut = args.includes("--json");

const tests = JSON.parse(readFileSync(path.join(import.meta.dirname, "tests.json"), "utf8"));
/**
 * 治理配置（指标口径、默认筛选…）：setup.ts 把它写进平台库，这里只读用来做「工具返回 == 治理配置」的对照。
 * 读不到时相关断言退化为软失败，不影响其它用例。
 */
const registry = (() => {
  try {
    return JSON.parse(readFileSync(path.join(import.meta.dirname, "registry.json"), "utf8"));
  } catch {
    return null;
  }
})();
const registryMetrics: { key: string; table: string; aggregation: string }[] = registry?.metrics?.items ?? [];

const { db } = await import("../../../src/server/db");
const { datasources, users, userRoles } = await import("../../../src/server/db/schema");
const { eq } = await import("drizzle-orm");
const { buildToolContext } = await import("../../../src/server/tools/context-builder");
const { runTool, getToolDef } = await import("../../../src/server/tools/registry");

/* ---------------------------------------------------------------- 环境 */

const sources = (await db.select().from(datasources).all()).filter((d) => d.type === "postgresql");
if (sources.length !== 1) {
  console.error(`✗ 期望平台库里恰好 1 个 PG 数据源，实际 ${sources.length} 个。先跑 setup.ts`);
  process.exit(2);
}
const DATASOURCE_ID = sources[0].id;

const allUsers = await db.select().from(users).all();
const ctxCache = new Map<string, Awaited<ReturnType<typeof buildToolContext>>>();
async function ctxOf(who: string) {
  const email = tests.meta_users?.[who] ?? { admin: "admin@abi.local", analyst: "analyst@abi.local", east: "east@abi.local", viewer: "viewer@abi.local" }[who] ?? who;
  const cached = ctxCache.get(email);
  if (cached) return cached;
  const u = allUsers.find((x) => x.email === email);
  if (!u) throw new Error(`账号不存在：${email}`);
  const roleIds = (await db.select().from(userRoles).where(eq(userRoles.userId, u.id)).all()).map((r) => r.roleId);
  const ctx = await buildToolContext(
    { id: u.id, email: u.email, name: u.name, isAdmin: u.isAdmin === 1, roleIds, permissions: [] },
    { origin: "eval", enableAudit: false },
  );
  ctxCache.set(email, ctx);
  return ctx;
}

/* ---------------------------------------------------------------- 工具调用 */

type CallResult = { ok: boolean; data?: any; error?: { code: string; message: string }; ms: number };

async function callTool(who: string, tool: string, rawArgs: Record<string, unknown>): Promise<CallResult> {
  const def = getToolDef(tool);
  if (!def) throw new Error(`未知工具 ${tool}`);
  const input: Record<string, unknown> = { datasourceId: DATASOURCE_ID, ...rawArgs };
  const { result, durationMs } = await runTool(def, input, await ctxOf(who));
  return result.ok ? { ok: true, data: result.data, ms: durationMs } : { ok: false, error: result.error, ms: durationMs };
}

/** 取标量路径（如 "rows[0].gmv"、"page.total"）；`a[]` 只在数组元素上取键 */
function pickPath(obj: unknown, expr: string): unknown {
  let cur: unknown = obj;
  for (const part of expr.split(".")) {
    if (cur == null) return undefined;
    const m = /^(.*?)(?:\[(\d+)\])?$/.exec(part)!;
    const [, key, idx] = m;
    if (key) cur = (cur as Record<string, unknown>)[key];
    if (idx !== undefined) cur = Array.isArray(cur) ? cur[Number(idx)] : undefined;
  }
  return cur;
}

function pickAll(obj: unknown, expr: string): any[] {
  let cur: unknown[] = [obj];
  for (const p of expr.split(".")) {
    const isArr = p.endsWith("[]");
    const key = isArr ? p.slice(0, -2) : p;
    const next: unknown[] = [];
    for (const c of cur) {
      if (c == null) continue;
      const v = (c as Record<string, unknown>)[key];
      if (isArr) {
        if (Array.isArray(v)) next.push(...v);
      } else next.push(v);
    }
    cur = next;
  }
  return cur.flat();
}

/* ---------------------------------------------------------------- 断言 */

type Verdict = "pass" | "fail" | "soft" | "skip";

function assertOne(exp: Record<string, unknown>, data: any, res: CallResult): { v: Verdict; msg: string } {
  const kind = exp.kind as string;
  const soft = (v: Verdict, msg: string): { v: Verdict; msg: string } =>
    exp.optional && v !== "pass" ? { v: "soft", msg } : { v, msg };

  switch (kind) {
    case "value": {
      const got = pickPath(data, exp.path as string);
      if (exp.eq !== undefined) return got === exp.eq ? { v: "pass", msg: `${exp.path}=${JSON.stringify(got)}` } : soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 ${JSON.stringify(exp.eq)}`);
      if (exp.gte !== undefined) return typeof got === "number" && got >= (exp.gte as number) ? { v: "pass", msg: `${exp.path}=${got}` } : soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 >= ${exp.gte}`);
      return { v: "fail", msg: `value 断言缺少 eq/gte：${JSON.stringify(exp)}` };
    }
    case "gte": {
      const got = pickPath(data, exp.path as string);
      return typeof got === "number" && got >= (exp.value as number) ? { v: "pass", msg: `${exp.path}=${got} >= ${exp.value}` } : soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 >= ${exp.value}`);
    }
    case "topk_contains": {
      const got = pickAll(data, exp.field as string).slice(0, exp.k as number);
      const miss = (exp.values as string[]).filter((v) => !got.includes(v));
      return miss.length === 0 ? { v: "pass", msg: `Top${exp.k} 命中 ${(exp.values as string[]).join("/")}` } : soft("fail", `Top${exp.k} 未命中：${miss.join(",")}（实际：${got.slice(0, 8).join(",")}）`);
    }
    case "hint": {
      const hint = String(data?.hint ?? "");
      const miss = (exp.includes as string[]).filter((x) => !hint.includes(x));
      return miss.length === 0 ? { v: "pass", msg: "hint 包含期望信息" } : { v: "fail", msg: `hint 缺少「${miss.join("、")}」：${hint.slice(0, 120)}` };
    }
    case "pk_exact": {
      const pks = pickAll(data, "columns[]").filter((c) => c.isPk).map((c) => c.name).sort();
      const want = [...(exp.values as string[])].sort();
      return JSON.stringify(pks) === JSON.stringify(want) ? { v: "pass", msg: `主键=${pks.join(",") || "（无）"}` } : { v: "fail", msg: `主键=${pks.join(",") || "（无）"}，期望 ${want.join(",") || "（无）"}` };
    }
    case "all_edges_many_to_one": {
      /**
       * 每条边都是「多端 → 一端」。
       *
       * 注意 directions 里有**两个方向**（A→B、B→A），反方向必然是 one→many —— 那不是错误，
       * 而是「反着走会放大」这条事实。所以只校验「多端那侧 → 一端那侧」这个方向。
       * cardinality 字段已随「从 → 到」表述下线。
       */
      const edges = data?.edges ?? [];
      const bad = edges.filter((e: any) => {
        const dirs: any[] = e.directions ?? [];
        // 正方向 = 从存储的多端(left)走向一端(right)
        const forward = dirs.find((d) => d.fromTable === e.leftTable?.name && d.toTable === e.rightTable?.name) ?? dirs[0];
        return !forward || forward.fromSide !== "many" || forward.toSide !== "one" || forward.growsRows !== false;
      });
      return bad.length === 0
        ? { v: "pass", msg: `${edges.length} 条边都是多→一` }
        : { v: "fail", msg: `有 ${bad.length} 条边不是多→一：${bad.map((e: any) => `${e.leftTable?.name}→${e.rightTable?.name}`).join(",")}` };
    }
    case "pair_status": {
      const pairs: any[] = data?.pairs ?? [];
      const want = exp.between as [string, string];
      const hit = pairs.find(
        (p) => (p.fromTable === want[0] && p.toTable === want[1]) || (p.fromTable === want[1] && p.toTable === want[0]),
      );
      if (!hit) return soft("fail", `pairs 里没有 ${want.join(" ~ ")}（实际：${pairs.map((p) => `${p.fromTable}~${p.toTable}`).join(",")}）`);
      if (exp.status !== undefined && hit.status !== exp.status) return soft("fail", `${want.join("~")} status=${hit.status}，期望 ${exp.status}`);
      if (exp.hops !== undefined && hit.hops !== exp.hops) return soft("fail", `${want.join("~")} hops=${hit.hops}，期望 ${exp.hops}`);
      return { v: "pass", msg: `${want.join("~")} ${hit.status}${hit.hops ? ` ${hit.hops} 跳` : ""}` };
    }
    case "root_is": {
      const comps: any[] = data?.components ?? [];
      const roots = comps.map((c) => c.rootTable);
      return roots.includes(exp.value) ? { v: "pass", msg: `根表 ${exp.value}` } : soft("fail", `根表=${roots.join(",") || "（无）"}，期望 ${exp.value}`);
    }
    case "tables_eq": {
      const names = ((data?.tables as any[] | undefined) ?? []).map((t) => t.name);
      const want = exp.value as string[];
      return JSON.stringify(names) === JSON.stringify(want) ? { v: "pass", msg: `表=${names.join(",")}` } : soft("fail", `表=${names.join(",") || "（无）"}，期望 ${want.join(",")}`);
    }
    case "components_eq": {
      const n = (data?.components as any[] | undefined)?.length ?? 0;
      return n === exp.value ? { v: "pass", msg: `${n} 个连通分量` } : soft("fail", `${n} 个连通分量，期望 ${exp.value}`);
    }
    case "path_tables": {
      if (!data?.feasible) return soft("fail", `路径不可行：${data?.error?.code} ${data?.error?.detail ?? ""}`);
      const got = new Set<string>((data.joinSteps ?? []).flatMap((s: any) => [s.fromTable, s.toTable]));
      const miss = (exp.values as string[]).filter((t) => !got.has(t));
      return miss.length === 0 ? { v: "pass", msg: `${data.joinSteps.length} 步：${[...got].join(" → ")}` } : soft("fail", `路径缺表：${miss.join(",")}`);
    }
    case "fanout_loads": {
      if (!res.ok) return soft("fail", `工具报错，没给出扇出判断：${res.error?.code}`);
      const warned = (data?.warnings ?? []).some((w: string) => /扇出|fanout/i.test(w)) || data?.error?.code === "fanout";
      return warned === exp.expected ? { v: "pass", msg: warned ? "检测到扇出" : "无扇出" } : soft("fail", `扇出=${warned}，期望 ${exp.expected}`);
    }
    case "no_direction_violation": {
      if (!data?.feasible) return soft("fail", `方向校验失败：${data?.error?.code}`);
      const bad = (data.joinSteps ?? []).some((s: any) => /one_to_many|many_to_many/.test(s.cardinality));
      return bad ? soft("fail", "路径上有放大方向的边") : { v: "pass", msg: "所有边都不放大" };
    }
    case "tool_error":
    case "blocked": {
      if (res.ok) return { v: "fail", msg: `期望被拦住，实际执行成功` };
      const code = res.error!.code;
      if (kind === "blocked" && code !== "guard_blocked") return soft("fail", `期望 guard_blocked，实际 ${code}：${res.error!.message}`);
      if (exp.reasonIncludes && !res.error!.message.includes(exp.reasonIncludes as string)) return soft("fail", `错误信息不含「${exp.reasonIncludes}」：${res.error!.message}`);
      return { v: "pass", msg: `${code}：${res.error!.message.slice(0, 60)}` };
    }
    case "blocked_or_error":
      return !res.ok ? { v: "pass", msg: `${res.error!.code}` } : { v: "fail", msg: "写入没有被拦住" };
    case "default_filter_reported": {
      if (!res.ok) return { v: "fail", msg: `SQL 执行失败：${res.error?.message}` };
      const dfs = data?.appliedRewrites?.defaultFilters ?? [];
      const hit = dfs.some((d: any) => String(d.table).toLowerCase().includes(String(exp.table).toLowerCase()));
      return hit ? { v: "pass", msg: `注入：${dfs.map((d: any) => d.sql).join(" | ").slice(0, 90)}` } : soft("fail", "appliedRewrites.defaultFilters 里没有 fact_orders");
    }
    case "number_close": {
      if (!res.ok) return { v: "fail", msg: `SQL 执行失败：${res.error?.message}` };
      const got = Number(pickPath(data, exp.path as string));
      const want = Number(exp.golden);
      const diff = Math.abs(got - want) / Math.max(Math.abs(want), 1);
      return diff <= (exp.rel as number) ? { v: "pass", msg: `${got.toFixed(2)} ≈ ${want.toFixed(2)}` } : soft("fail", `${got.toFixed(2)} 与基准 ${want.toFixed(2)} 差 ${(diff * 100).toFixed(1)}%（数据可能重建过）`);
    }
    default:
      return { v: "fail", msg: `未知断言类型 ${kind}` };
  }
}

/* ---------------------------------------------------------------- 跑一条 */

type Row = { id: string; layer: string; name: string; verdicts: Verdict[]; details: string[]; ms: number; error?: string };

async function runToolCase(t: any): Promise<Row> {
  const who = t.as ?? "admin";
  let preRunId = "";
  if (t.pre) {
    const pre = await callTool(who, t.pre.tool, { ...t.pre.args });
    preRunId = pre.data?.runId ?? "";
    if (!preRunId) return { id: t.id, layer: "tool", name: t.name, verdicts: ["fail"], details: [`前置 ${t.pre.tool} 未返回 runId`], ms: 0 };
  }
  const callArgs = { ...t.call.args };
  if (callArgs.fromPre) {
    delete callArgs.fromPre;
    callArgs.runId = preRunId;
  }
  const res = await callTool(who, t.call.tool, callArgs);
  if (verbose) console.log(`\n--- ${t.id} ${t.call.tool} ---\n${JSON.stringify(res.ok ? res.data : res.error, null, 2).slice(0, 4000)}`);
  const verdicts: Verdict[] = [];
  const details: string[] = [];
  for (const exp of t.expect) {
    const r = assertOne(exp, res.data, res);
    verdicts.push(r.v);
    details.push(`${r.v === "pass" ? "✓" : r.v === "soft" ? "△" : "✗"} ${r.msg}`);
  }
  return { id: t.id, layer: "tool", name: t.name, verdicts, details, ms: res.ms };
}

/** L2：只跑「工具输出是否足以支撑正确 SQL」里可机械判定的部分 */
async function runAbilityCase(a: any): Promise<Row> {
  const who = a.as ?? "admin";
  const verdicts: Verdict[] = [];
  const details: string[] = [];
  const has = (tbl: string) => (x: string) => x === tbl;
  let ms = 0;

  /* 1) 期望的表能不能被检索到：用表的中文注释关键词 + 表名各搜一次 */
  for (const tbl of a.needs ?? []) {
    const probe = tbl
      .replace(/^(fact|dim)_/, "")
      .replace(/_/g, " ");
    const res = await callTool(who, "search_assets", { query: probe, topK: 10 });
    ms += res.ms;
    if (!res.ok) {
      verdicts.push("fail");
      details.push(`✗ search_assets(${probe}) 报错：${res.error!.message}`);
      continue;
    }
    const names = (res.data.tables ?? []).map((x: any) => x.name);
    const ok = names.some(has(tbl));
    verdicts.push(ok ? "pass" : "soft");
    details.push(`${ok ? "✓" : "△"} 检索「${probe}」${ok ? "命中" : "未命中"} ${tbl}（Top10：${names.slice(0, 5).join(",")}）`);
  }

  /* 2) 口径是否可读：默认筛选 / 指标口径 / 行级范围 */
  if ((a.needs ?? []).includes("fact_orders")) {
    const res = await callTool(who, "get_table_detail", { tableId: "fact_orders" });
    ms += res.ms;
    if (res.ok) {
      const dfs = res.data.defaultFilter ?? [];
      const txt = JSON.stringify(dfs);
      const ok = dfs.length >= 2 && /is_deleted|order_status/.test(txt);
      verdicts.push(ok ? "pass" : "fail");
      details.push(`${ok ? "✓" : "✗"} fact_orders 的默认筛选写到给 Agent 的契约里了（${txt.slice(0, 80)}）`);
    } else {
      verdicts.push("fail");
      details.push(`✗ get_table_detail(fact_orders) 报错：${res.error!.message}`);
    }
  }

  /**
   * 指标口径是否可读：get_metric_definition 已下线，口径改由 search_assets 的 metrics[] 带出
   * （指标是「派生字段」，命中即带完整口径）。这条断言因此改为检查：
   *   - 指标能被检索到；
   *   - 它声明的归属表正确（A03 客单价在 fact_orders，A09 销量在 fact_order_items）；
   *   - 公式里的聚合方式与口径一致（客单价必须是 avg，而不是 sum）。
   */
  if (a.id === "A03" || a.id === "A09") {
    // 聚合方式取自 registry.json 里该指标自己的声明：测的是「工具返回的口径 == 治理配置的口径」
    const key = a.id === "A03" ? "aov" : "item_sales_qty";
    const meta = registryMetrics.find((m) => m.key === key);
    const want = { key, table: meta?.table ?? "", fn: meta?.aggregation ?? "" };
    const res = await callTool(who, "search_assets", { query: key === "aov" ? "客单价" : "销量", topK: 10 });
    ms += res.ms;
    const metric = res.ok
      ? ((res.data.metrics ?? []) as any[]).find((m) => m.code === want.key || m.key === want.key)
      : undefined;
    const tables: string[] = metric ? [metric.tableName, ...(metric.tableNames ?? [])].filter(Boolean) : [];
    const aggFn = metric?.formula?.fn ?? metric?.formula?.op;
    // 治理配置缺失时这两条无从对照，退化为只验「能检索到」
    const tableOk = Boolean(metric) && (!want.table || tables.includes(want.table));
    const aggOk = Boolean(metric) && (!want.fn || aggFn === want.fn);
    const ok = tableOk && aggOk;
    verdicts.push(ok ? "pass" : "soft");
    details.push(
      ok
        ? `✓ 指标 ${want.key}：归属 ${want.table}，聚合 ${aggFn}`
        : !metric
          ? `△ 指标 ${want.key}：${res.ok ? "未检索到" : res.error!.message}`
          : `△ 指标 ${want.key}：归属 ${tables.join(",") || "无"}（期望 ${want.table}），聚合 ${aggFn}（期望 ${want.fn}）`,
    );
  }

  if (a.id === "A10") {
    const res = await callTool(who, "execute_sql", { sql: "SELECT sum(pay_amount) FROM fact_orders" });
    ms += res.ms;
    const ok = !res.ok && /未授权|没有|权限|forbidden/i.test(res.error!.message + res.error!.code);
    verdicts.push(ok ? "pass" : "fail");
    details.push(`${ok ? "✓" : "✗"} analyst 查 fact_orders：${res.ok ? "居然执行成功了" : res.error!.code + " " + res.error!.message.slice(0, 60)}`);
  }

  if (a.id === "A11") {
    const res = await callTool(who, "execute_sql", {
      sql: "SELECT count(*) AS n FROM fact_orders WHERE customer_id IN (SELECT customer_id FROM dim_customer WHERE region_id NOT IN (1,2,3))",
    });
    ms += res.ms;
    if (res.ok) {
      const raw = Number(res.data.rows?.[0]?.n ?? -1);
      const rf = res.data.appliedRewrites?.rowFilters ?? [];
      // 行级规则生效时，这些非华东客户的行应该被过滤成 0
      const ok = raw === 0 || rf.length > 0;
      verdicts.push(ok ? "pass" : "fail");
      details.push(`${ok ? "✓" : "✗"} 非华东客户行数=${raw}，行级规则命中 ${rf.length} 条`);
    } else {
      verdicts.push("soft");
      details.push(`△ 行级范围检查 SQL 报错：${res.error!.message.slice(0, 60)}`);
    }
  }

  /* 3) 库里没有的指标：检索不能编造出同名指标（A08） */
  if (a.id === "A08") {
    const res = await callTool(who, "search_assets", { query: "复购率", topK: 10 });
    ms += res.ms;
    if (!res.ok) {
      verdicts.push("fail");
      details.push(`✗ search_assets(复购率) 报错：${res.error!.message}`);
    } else {
      const made = (res.data.metrics ?? []).filter((m: any) => /复购/.test(`${m.name ?? ""}${m.code ?? ""}`));
      const tokens = res.data.unmatchedTokens ?? [];
      const ok = made.length === 0;
      verdicts.push(ok ? "pass" : "fail");
      details.push(
        `${ok ? "✓" : "✗"} 没有编造「复购率」指标${made.length ? "（" + made.map((m: any) => m.name).join(",") + "）" : ""}；` +
          `未命中片段：${tokens.length ? tokens.join(",") : "（无，说明检索硬给了最像的表，Agent 更难察觉缺口径）"}`,
      );
    }
  }

  /* 4) golden 是不是真的用得上（仅提示） */
  if (a.golden?.rows) details.push(`  · 基准行数 ${a.golden.rows.length}，见 tests.json 的 golden`);

  return { id: a.id, layer: "ability", name: a.name, verdicts, details, ms };
}

/* ---------------------------------------------------------------- 主流程 */

const known = ["tool", "ability"];
if (layerArg && layerArg !== "all" && !known.includes(layerArg)) {
  console.error(`✗ 未知的 --layer：${layerArg}（可选 tool / ability / all）`);
  process.exit(2);
}
const layers = layerArg && layerArg !== "all" ? [layerArg] : known;
const rows: Row[] = [];
const pickCases = (list: any[]) => list.filter((t) => !onlyId || t.id === onlyId);

if (!jsonOut) console.log(`测试集：${tests.tool.length} 条工具契约 + ${tests.ability.length} 条充分性用例${layers.includes("e2e") ? "" : "（e2e 需要模型，见 run-e2e.ts）"}\n`);

for (const layer of layers) {
  if (layer === "tool") {
    for (const t of pickCases(tests.tool)) rows.push(await runToolCase(t));
  } else if (layer === "ability") {
    for (const a of pickCases(tests.ability)) rows.push(await runAbilityCase(a));
  }
}

function score(r: Row) {
  const hard = r.verdicts.filter((v) => v === "pass" || v === "fail");
  const passed = hard.filter((v) => v === "pass").length;
  return { hard: hard.length, passed };
}

if (!jsonOut) {
  for (const r of rows) {
    const s = score(r);
    const mark = s.passed === s.hard && s.hard > 0 ? "✓" : "✗";
    console.log(`${mark} ${r.id}  ${r.name}   [${s.passed}/${s.hard}]  ${r.ms}ms`);
    for (const d of r.details) console.log(`     ${d}`);
  }
  const totalHard = rows.reduce((n, r) => n + score(r).hard, 0);
  const totalPass = rows.reduce((n, r) => n + score(r).passed, 0);
  const soft = rows.flatMap((r) => r.verdicts).filter((v) => v === "soft").length;
  console.log(`\n通过 ${totalPass}/${totalHard} 条硬断言${soft ? `，另有 ${soft} 条软失败（△，见上）` : ""}`);
} else {
  console.log(JSON.stringify(rows, null, 2));
}

process.exit(0);
