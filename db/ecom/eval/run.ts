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
 *   - **用例调用了未注册的工具时，该用例判 ✗ 并继续跑**，不中断整轮（否则一个下线工具就让测试集失效）
 *   - 运行结束时如果存在「调用未注册工具」的用例，退出码为 1，提醒你同步测试集
 *
 * 业务口径（docs/business-definitions-design.md）：
 *   - 口径 = 一段**给人 / 给模型读**的定义文本 + 输入绑定（alias → 原生字段），平台不解析、不执行；
 *   - `search_assets` 返回 `businessDefinitions[]`（形状见 SearchAssetDefinition），**不再有 metrics[]**；
 *     断言一律按 `businessDefinitions[].name`，`key` 只是迁移用的稳定标识，人和模型都看不到；
 *   - `execute_sql` **不做任何名称替换**：`SELECT sum(销售额)` 会因列不存在而失败。
 *     这是既定行为，T20b / T20c 用「反向钉子」把它钉住 —— 不要改回「能展开就算通过」。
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
 * 治理配置（业务口径、默认筛选…）：setup.ts 把它写进平台库，这里只读用来做「工具返回 == 治理配置」的对照
 * （只有 L2 的 A03/A09 用它核对口径的输入绑定落在哪张表）。读不到时相关断言退化为软失败。
 */
const registry = (() => {
  try {
    return JSON.parse(readFileSync(path.join(import.meta.dirname, "registry.json"), "utf8"));
  } catch {
    return null;
  }
})();
/** 业务口径的治理声明：key（迁移用的稳定标识）→ 名称 / 输入绑定表 */
const registryMetrics: { key: string; name: string; table: string }[] = registry?.metrics?.items ?? [];

const { db } = await import("../../../src/server/db");
const { migrate } = await import("../../../src/server/db/migrate");
const { datasources, users, userRoles } = await import("../../../src/server/db/schema");
const { eq } = await import("drizzle-orm");
const { buildToolContext } = await import("../../../src/server/tools/context-builder");
const { runTool, getToolDef, toolNames } = await import("../../../src/server/tools/registry");
const { writerEnabled } = await import("../../../src/server/workspace/pool");

/* ---------------------------------------------------------------- 环境 */

/**
 * 平台库可能是在 schema 变更之前建的（例如 objects.grain 这个列后来才加），
 * 不先迁移的话，任何用 drizzle schema 读表的工具都会报 `no such column`，
 * 整个测试集看起来像「工具有问题」，其实是库里缺列。migrate 是幂等的。
 */
await migrate();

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

/**
 * 用例引用了未注册的工具。
 *
 * 这不是「断言失败」，而是测试集与代码脱节。单独抛一个类型，让调用方能给出
 * 能照着改的提示（哪个工具、当前有哪些），而不是在断言里显示成一条看不懂的红字。
 */
class UnknownToolError extends Error {
  constructor(readonly toolName: string) {
    super(`用例调用了未注册的工具：${toolName}`);
  }
}

/**
 * 不接收 datasourceId 的工具：它们只处理平台侧资源（按 runId 导出、按用户列库）。
 * 给它们塞 datasourceId 会被 `.strict()` 的 zod schema 判成 `Unrecognized key`，
 * 看起来像工具坏了，其实是调用方多传了参数。
 */
const NO_DATASOURCE = new Set(["export_data"]);

async function callTool(who: string, tool: string, rawArgs: Record<string, unknown>): Promise<CallResult> {
  const def = getToolDef(tool);
  if (!def) throw new UnknownToolError(tool);
  const input: Record<string, unknown> = NO_DATASOURCE.has(tool) ? { ...rawArgs } : { datasourceId: DATASOURCE_ID, ...rawArgs };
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

async function assertOne(exp: Record<string, unknown>, data: any, res: CallResult, pre?: any): Promise<{ v: Verdict; msg: string }> {
  const kind = exp.kind as string;
  const soft = (v: Verdict, msg: string): { v: Verdict; msg: string } =>
    exp.optional && v !== "pass" ? { v: "soft", msg } : { v, msg };

  switch (kind) {
    /** 调用必须被**拒绝**（用于参数冲突 / 越权 / 未知域） */
    case "error": {
      if (res.ok) return soft("fail", `期望报错 ${exp.code ?? ""}，实际成功返回`);
      const err = (res as { error: { code: string; message: string } }).error;
      if (exp.code && err.code !== exp.code) return soft("fail", `错误码 ${err.code}，期望 ${exp.code}`);
      const leaks = ((exp.mustNotContain as string[]) ?? []).filter((w) => err.message.includes(w));
      if (leaks.length) return soft("fail", `错误信息泄露了资产名：${leaks.join(",")}`);
      return { v: "pass", msg: `按预期报 ${err.code}：${err.message.slice(0, 60)}` };
    }
    /**
     * 单次调用内**按条件**校验一个数组：`where` 用 [`字段`,`期望值`] 过滤，
     * `then` 里再断言剩下的元素（用于「命中 X 的每张表都必须满足 Y」这类断言）。
     */
    case "every_where": {
      const list: any[] = pickAll(data, exp.field as string);
      const [wk, wv] = exp.where as [string, unknown];
      const picked = list.filter((x) => x?.[wk] === wv);
      if (exp.minCount !== undefined && picked.length < (exp.minCount as number)) {
        return { v: "fail", msg: `满足条件 ${wk}=${JSON.stringify(wv)} 的元素只有 ${picked.length} 个（期望 >= ${exp.minCount}）` };
      }
      const then = (exp.then ?? {}) as Record<string, unknown>;
      const offenders = picked.filter((x) => {
        const v = x?.[then.path as string];
        if (then.gte !== undefined) {
          // 数组取长度：断言「这张表确实说了它命中了哪些关键词」
          return !(typeof v === "number" ? v >= (then.gte as number) : Array.isArray(v) && v.length >= (then.gte as number));
        }
        if (then.eq !== undefined) return Array.isArray(v) ? v.length !== then.eq : v !== then.eq;
        return false;
      });
      return offenders.length === 0
        ? { v: "pass", msg: `${picked.length} 个匹配元素都满足 ${JSON.stringify(then)}` }
        : soft("fail", `${offenders.length}/${picked.length} 个元素不满足 ${JSON.stringify(then)}：${offenders.slice(0, 3).map((x) => x?.name ?? JSON.stringify(x).slice(0, 40)).join(",")}`);
    }
    /** 数组字段里**不含**某个值（用于「域外表 / 未归类表不能混进来」） */
    case "not_contains": {
      const got = pickAll(data, exp.field as string).map(String);
      const bad = (exp.values as string[]).filter((v) => got.includes(v));
      return bad.length === 0 ? { v: "pass", msg: `不含 ${(exp.values as string[]).join(",")}` } : soft("fail", `不该出现：${bad.join(",")}`);
    }
    /** 数组长度恰好等于 / 不大于 */
    case "length": {
      const got = pickAll(data, exp.field as string).length;
      if (exp.eq !== undefined) return got === exp.eq ? { v: "pass", msg: `长度=${got}` } : soft("fail", `长度=${got}，期望 ${exp.eq}`);
      if (exp.lte !== undefined) return got <= (exp.lte as number) ? { v: "pass", msg: `长度=${got} <= ${exp.lte}` } : soft("fail", `长度=${got}，期望 <= ${exp.lte}`);
      if (exp.gte !== undefined) return got >= (exp.gte as number) ? { v: "pass", msg: `长度=${got} >= ${exp.gte}` } : soft("fail", `长度=${got}，期望 >= ${exp.gte}`);
      return { v: "fail", msg: `length 断言缺少 eq/lte/gte：${JSON.stringify(exp)}` };
    }
    /** 两个数组字段完全相等（用于 keywordMatches 与兼容字段 unmatchedTokens 的一致性） */
    case "arrays_equal": {
      /**
       * 支持 `field[status=x].key`：先按等值过滤，再取 to。
       * 用来断言「兼容字段 unmatchedTokens 严格等于 keywordMatches 里 status=unmatched 的那些关键词」。
       */
      const select = (expr: string): unknown[] => {
        const m = /^(.+?)\[(\w+)=([^\]]+)\](?:\.(.+))?$/.exec(expr);
        if (!m) return (pickPath(data, expr) ?? []) as unknown[];
        const [, coll, fk, fv, to] = m;
        const rows: any[] = pickAll(data, coll.endsWith("[]") ? coll : coll + "[]");
        const filtered = rows.filter((r) => String(r?.[fk]) === fv);
        return to ? filtered.map((r) => r?.[to]) : filtered;
      };
      const a = select(exp.a as string);
      const b = select(exp.b as string);
      const eq = JSON.stringify(a) === JSON.stringify(b);
      return eq ? { v: "pass", msg: `${exp.a} == ${exp.b}` } : soft("fail", `${JSON.stringify(a).slice(0, 80)} != ${JSON.stringify(b).slice(0, 80)}`);
    }
    /** 跨调用断言：取 `$pre.<name>.<path>` 的值（`setup` 登记的前置调用结果） */
    case "pre_equal": {
      const want = pickPath(pre, (exp.pre as string).replace(/^\$pre\./, ""));
      const got = pickPath(data, exp.path as string);
      return got === want ? { v: "pass", msg: `${exp.path} == 前置(${exp.pre})` } : soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 ${exp.pre}=${JSON.stringify(want)}`);
    }
    case "value": {
      // 占位符 `$pre.<path>`：断言「本次调用返回的字段 == 前置调用的某个字段」，用于串起跨工具链路
      const expected = typeof exp.eq === "string" && exp.eq.startsWith("$pre.") ? pickPath(pre, exp.eq.slice(5)) : exp.eq;
      const got = pickPath(data, exp.path as string);
      if (exp.eq !== undefined) return got === expected ? { v: "pass", msg: `${exp.path}=${JSON.stringify(got)}` } : soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 ${JSON.stringify(expected)}`);
      if (exp.gte !== undefined) return typeof got === "number" && got >= (exp.gte as number) ? { v: "pass", msg: `${exp.path}=${got}` } : soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 >= ${exp.gte}`);
      return { v: "fail", msg: `value 断言缺少 eq/gte：${JSON.stringify(exp)}` };
    }
    case "gte": {
      const got = pickPath(data, exp.path as string);
      return typeof got === "number" && got >= (exp.value as number) ? { v: "pass", msg: `${exp.path}=${got} >= ${exp.value}` } : soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 >= ${exp.value}`);
    }
    case "topk_contains": {
      const got = pickAll(data, exp.field as string).slice(0, exp.k as number);
      /**
       * 用 `some` + `String(x).includes(v)` 而不是 `got.includes(v)`：
       * 本断言既要「字符串子串命中」（definition 里出现「计算方式」），也要「数组元素相等」（name），
       * 两种语义一次写完；顺带避开某些运行时里数组 includes 的怪异行为（观测到只认沿用的原引用）。
       */
      const miss = (exp.values as string[]).filter((v) => !got.some((x) => x != null && String(x).includes(String(v))));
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
    /**
     * **执行期**报错：调用本身成功返回，但返回体里 `status="error"`。
     *
     * execute_sql 对「SQL 跑不通」（列不存在 / 类型不匹配）不抛异常，而是把分类码放进
     * `data.error.code` 并落一条台账 —— 这条账后来要能复盘「当时为什么失败」。
     * 所以不能拿 `tool_error` 断言它：那会让「查询其实成功了」也判通过。
     */
    case "sql_error": {
      if (!res.ok) return { v: "fail", msg: `期望执行期报错，实际调用就被拒了：${res.error!.code}` };
      const err = data?.error;
      if (data?.status !== "error" || !err) {
        return { v: "fail", msg: `期望执行期报错（data.status=error），实际 status=${JSON.stringify(data?.status)}` };
      }
      if (exp.code && err.code !== exp.code) return soft("fail", `错误码 ${err.code}，期望 ${exp.code}：${String(err.message).slice(0, 80)}`);
      return { v: "pass", msg: `${err.code}：${String(err.message).slice(0, 80)}` };
    }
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

    /* ---- 新增：承接已下线工具的能力断言 ---- */

    /** 列级元数据：get_table_detail().columns[] 里某个字段的值 */
    case "column_meta": {
      const col = findColumn(data, exp.column as string);
      if (!col) return soft("fail", `列清单里没有 ${exp.column}（实际列：${columnNames(data).slice(0, 12).join(",")}）`);
      const got = col[exp.field as string];
      return got === exp.eq ? { v: "pass", msg: `${exp.column}.${exp.field}=${JSON.stringify(got)}` } : soft("fail", `${exp.column}.${exp.field}=${JSON.stringify(got)}，期望 ${JSON.stringify(exp.eq)}`);
    }
    /** deny 列必须完全不可见：模型连它存在都不该知道 */
    case "column_absent": {
      const col = findColumn(data, exp.column as string);
      return col ? { v: "fail", msg: `${exp.column} 出现在列清单里，但它是 deny 列（应完全不可见）` } : { v: "pass", msg: `${exp.column} 未出现在列清单（符合 deny）` };
    }
    case "column_access": {
      const col = findColumn(data, exp.column as string);
      if (!col) return soft("fail", `列清单里没有 ${exp.column}`);
      return col.accessLevel === exp.accessLevel
        ? { v: "pass", msg: `${exp.column}.accessLevel=${col.accessLevel}` }
        : soft("fail", `${exp.column}.accessLevel=${col.accessLevel}，期望 ${exp.accessLevel}`);
    }
    /** mask 列不得带出分布：stats 必须为空（去重基数、取样值都算泄露） */
    case "column_stats_hidden": {
      const col = findColumn(data, exp.column as string);
      if (!col) return soft("fail", `列清单里没有 ${exp.column}`);
      const s = col.stats;
      return s == null || Object.keys(s).length === 0
        ? { v: "pass", msg: `${exp.column}.stats 已隐藏` }
        : { v: "fail", msg: `${exp.column}.stats 泄露了取值分布：${JSON.stringify(s).slice(0, 120)}` };
    }
    /**
     * 低基数列必须自带取样值（probe_column_values 的下线没有伤到「枚举值可发现性」）。
     * 判「有取样值」而不是判具体取值：取值随数据变，能力不随数据变。
     */
    case "column_has_samples": {
      const col = findColumn(data, exp.column as string);
      if (!col) return soft("fail", `列清单里没有 ${exp.column}`);
      const s = col.stats ?? {};
      const samples: any[] = s.samples ?? s.sampleValues ?? s.topValues ?? [];
      const distinct = s.distinctCount ?? s.distinct ?? s.cardinality;
      if (samples.length === 0) {
        return soft("fail", `${exp.column} 没有取样值（stats=${JSON.stringify(s).slice(0, 100)}）—— 模型写不出该列的 WHERE 取值`);
      }
      if (exp.minDistinct !== undefined && typeof distinct === "number" && distinct < (exp.minDistinct as number)) {
        return soft("fail", `${exp.column} 去重基数=${distinct}，期望 >= ${exp.minDistinct}`);
      }
      return { v: "pass", msg: `${exp.column} 取样 ${samples.length} 个值，基数 ${distinct ?? "?"}` };
    }
    /**
     * 业务口径的输入绑定必须**完整可解析**：每条 inputs[] 都要带 tableName / fieldName / datasourceName。
     *
     * 模型拿不到「这条口径的数据在哪个表哪一列」就写不出 SQL —— 口径定义再漂亮也只是散文。
     * 断在这里而不是放进 golden：取值随治理配置变，能力不随配置变。
     */
    case "every_input_resolved": {
      const groups = pickAll(data, exp.field as string) as any[][];
      const inputs = groups.flat().filter((x) => x != null);
      if (inputs.length === 0) return { v: "fail", msg: `口径里没有任何输入绑定（${exp.field} 为空）` };
      const need = ["tableName", "fieldName", "datasourceName"];
      const broken = inputs.filter((i) => i.resolved === false || need.some((k) => !String(i[k] ?? "").trim()));
      return broken.length === 0
        ? { v: "pass", msg: `${inputs.length} 条输入绑定都带齐 ${need.join("/")}` }
        : { v: "fail", msg: `${broken.length}/${inputs.length} 条输入绑定缺字段：${broken.map((i) => JSON.stringify(i).slice(0, 60)).join(",")}` };
    }
    /** 关系引擎对「链式多端」是否判成放大行数 */
    case "pairs_grow_rows": {
      const pairs: any[] = data?.pairs ?? [];
      const want = exp.between as [string, string];
      const hit = pairs.find(
        (p) => (p.fromTable === want[0] && p.toTable === want[1]) || (p.fromTable === want[1] && p.toTable === want[0]),
      );
      if (!hit) return soft("fail", `pairs 里没有 ${want.join(" ~ ")}`);
      const grows = hit.growsRows === true || hit.hint?.includes("放大") === true;
      return grows === exp.growsRows ? { v: "pass", msg: `${want.join("~")} growsRows=${grows}` } : soft("fail", `${want.join("~")} growsRows=${grows}，期望 ${exp.growsRows}`);
    }
    /** browse_catalog 的域计数与按域过滤后的 total 一致 */
    case "domain_count_consistent": {
      const domains: any[] = data?.domains ?? [];
      if (domains.length === 0) return soft("fail", "返回里没有 domains[]，无法核对域计数");
      const bad = domains.filter((d) => typeof d.count !== "number" || d.count <= 0);
      return bad.length === 0
        ? { v: "pass", msg: `${domains.length} 个业务域计数均为正` }
        : { v: "fail", msg: `有 ${bad.length} 个域计数异常：${bad.map((d) => `${d.domain}=${d.count}`).join(",")}` };
    }
    /** 字段在返回里**不存在**（用于守住「已删除的冗余字段不许被补回来」） */
    case "absent": {
      const got = pickPath(data, exp.path as string);
      return got === undefined
        ? { v: "pass", msg: `${exp.path} 不存在` }
        : soft("fail", `${exp.path} 存在（= ${JSON.stringify(got)}），但已约定删除`);
    }
    /**
     * 字段必须是合法的 ISO 8601 时间字符串（可解析、且不是 1970 年那种「假时间」）。
     *
     * 不能只判断「非空」：把秒级时间戳误当毫秒会得到 1970-01-21，
     * 把空值写成 0 也会得到 1970 —— 那比 null 更糟，模型会以为数据很老。
     */
    case "iso_time": {
      const got = pickPath(data, exp.path as string);
      if (typeof got !== "string") return soft("fail", `${exp.path}=${JSON.stringify(got)}，期望 ISO 字符串`);
      const ms = Date.parse(got);
      if (Number.isNaN(ms)) return soft("fail", `${exp.path}="${got}" 无法解析为时间`);
      // 早于 2000 年基本可以断定是单位错误或空值兜底
      if (ms < Date.UTC(2000, 0, 1)) return soft("fail", `${exp.path}="${got}" 早于 2000 年，疑似秒/毫秒单位错误`);
      return { v: "pass", msg: `${exp.path}=${got}` };
    }
    /** runId 必须是能在后续工具里直接使用的形态（非空、无 abi:// 前缀） */
    case "run_id_format": {
      const id = String(data?.runId ?? "");
      if (!id) return { v: "fail", msg: "返回里没有 runId" };
      if (/^abi:\/\//i.test(id)) return { v: "fail", msg: `runId 不应带 abi:// 前缀：${id}` };
      return { v: "pass", msg: `runId=${id}` };
    }
    case "hint_present": {
      const hint = String(data?.hint ?? data?.content?.[0]?.text ?? "");
      return hint.trim().length > 0 ? { v: "pass", msg: `hint：${hint.slice(0, 60)}` } : { v: "fail", msg: "返回里没有给人看的 hint" };
    }
    /** 前置执行产生的 runId 能在 list_query_runs 里找回（结果可追溯） */
    case "list_runs_contains": {
      const want = exp.runId === "$pre.runId" ? pre?.runId : exp.runId === "$data.runId" ? data?.runId : exp.runId;
      if (!want) return { v: "fail", msg: "前置步骤没有产生 runId" };
      const r = await callTool("admin", "list_query_runs", { limit: 20 });
      if (!r.ok) return { v: "fail", msg: `list_query_runs 报错：${r.error?.message}` };
      const ids: string[] = (r.data?.runs ?? []).map((x: any) => x.runId);
      return ids.includes(String(want))
        ? { v: "pass", msg: `list_query_runs 里能找到 ${want}` }
        : { v: "fail", msg: `最近 ${ids.length} 条记录里没有 ${want}` };
    }

    default:
      return { v: "fail", msg: `未知断言类型 ${kind}` };
  }
}

/** 列名匹配：宽松处理大小写与 schema 前缀 */
function findColumn(data: any, name: string): any | undefined {
  const cols: any[] = data?.columns ?? [];
  const want = name.toLowerCase();
  return cols.find((c) => String(c.name ?? "").toLowerCase() === want);
}

function columnNames(data: any): string[] {
  return (data?.columns ?? []).map((c: any) => c.name);
}

/* ---------------------------------------------------------------- 跑一条 */

type Row = { id: string; layer: string; name: string; verdicts: Verdict[]; details: string[]; ms: number; error?: string };

/** 用例失败要能看清「哪条断言、期望什么、实际什么」，而不是整轮崩在一个 stacktrace 上 */
function describeFailure(e: unknown): string {
  if (e instanceof UnknownToolError) {
    return `${e.message}。当前已注册：${toolNames().join(", ")}；请同步 db/ecom/eval/tests.json`;
  }
  return (e as Error)?.message ?? String(e);
}

async function runToolSuiteCase(t: any): Promise<Row> {
  const who = t.as ?? "admin";
  let pre: any = undefined;
  let ms = 0;
  try {
    if (t.id === "T24") {
      /**
       * 导出链路依赖**结果工作区**（PG）。评测环境没配时，execute_sql 不落盘（cached=false），
       * 于是 runId 在台账里存在、但结果表不存在 —— 导出会正确地回「已过期被清理，请重跑」。
       * 那不是导出坏了，而是环境缺件：这里显式标成软失败并说清原因，避免把环境问题读成产品缺陷。
       */
      const ws = await writerEnabled();
      if (!ws.enabled) {
        return {
          id: t.id,
          layer: "tool",
          name: t.name,
          verdicts: ["soft"],
          details: [
            `△ 结果工作区未配置（${ws.reason}），导出链路无法验证；配置 ABI_WORKSPACE_URL 后重跑本用例`,
            "  · 注意：未配置时 execute_sql 不落盘（cached=false），导出会对这条 runId 回「已过期被清理」——",
            "    这是设计上的拒绝（resolveRunMeta 要求 cacheActive），不是导出坏了",
          ],
          ms: 0,
        };
      }
    }
    /**
     * `setup[]`：同一条用例内**多次**前置调用（按 `name` 登记），用于「先搜到表再拿详情」这类跨调用断言。
     * 与 `pre` 分开：`pre` 是「必须返回 runId」的老语义（导出链路），`setup` 不要求 runId。
     */
    if (Array.isArray(t.setup)) {
      for (const s of t.setup) {
        const sRes = await callTool(who, s.tool, { ...s.args });
        ms += sRes.ms;
        if (!sRes.ok) {
          return { id: t.id, layer: "tool", name: t.name, verdicts: ["fail"], details: [`前置 ${s.name ?? s.tool} 报错：${sRes.error!.message}`], ms };
        }
        pre = { ...(pre && typeof pre === "object" ? pre : {}), [s.name ?? s.tool]: sRes.data };
      }
    }
    if (t.pre) {
      const preRes = await callTool(who, t.pre.tool, { ...t.pre.args });
      ms += preRes.ms;
      pre = { ...(pre && typeof pre === "object" ? pre : {}), ...preRes.data };
      if (!preRes.data?.runId) {
        return { id: t.id, layer: "tool", name: t.name, verdicts: ["fail"], details: [`前置 ${t.pre.tool} 未返回 runId`], ms };
      }
    }
    const callArgs: Record<string, any> = { ...t.call.args };
    if (callArgs.fromPre) {
      delete callArgs.fromPre;
      callArgs.runId = pre?.runId;
    }
    const res = await callTool(who, t.call.tool, callArgs);
    ms += res.ms;
    if (verbose) console.log(`\n--- ${t.id} ${t.call.tool} ---\n${JSON.stringify(res.ok ? res.data : res.error, null, 2).slice(0, 4000)}`);
    const verdicts: Verdict[] = [];
    const details: string[] = [];
    for (const exp of t.expect) {
      const r = await assertOne(exp, res.data, res, pre);
      verdicts.push(r.v);
      details.push(`${r.v === "pass" ? "✓" : r.v === "soft" ? "△" : "✗"} ${r.msg}`);
    }
    return { id: t.id, layer: "tool", name: t.name, verdicts, details, ms };
  } catch (e) {
    return { id: t.id, layer: "tool", name: t.name, verdicts: ["fail"], details: [`✗ ${describeFailure(e)}`], ms, error: describeFailure(e) };
  }
}

/** L2：只跑「工具输出是否足以支撑正确 SQL」里可机械判定的部分 */
async function runAbilityCase(a: any): Promise<Row> {
  const who = a.as ?? "admin";
  const verdicts: Verdict[] = [];
  const details: string[] = [];
  const has = (tbl: string) => (x: string) => x === tbl;
  type Counter = ((d: number) => void) & { total: number };
  const addMs = Object.assign((d: number) => { addMs.total += d; }, { total: 0 }) as Counter;

  try {
    return await runAbilityBody(a, who, verdicts, details, has, addMs, 0);
  } catch (e) {
    return { id: a.id, layer: "ability", name: a.name, verdicts: ["fail"], details: [`✗ ${describeFailure(e)}`], ms: addMs.total, error: describeFailure(e) };
  }
}

/** L2 的计时：addMs 自带 total，取用即可 */
function msOf(addMs: { total: number }): number {
  return addMs.total;
}

async function runAbilityBody(
  a: any,
  who: string,
  verdicts: Verdict[],
  details: string[],
  has: (tbl: string) => (x: string) => boolean,
  addMs: ((d: number) => void) & { total: number },
  _initialMs: number,
): Promise<Row> {

  /* 1) 期望的表能不能被检索到：用表的中文注释关键词 + 表名各搜一次 */
  for (const tbl of a.needs ?? []) {
    const probe = tbl
      .replace(/^(fact|dim)_/, "")
      .replace(/_/g, " ");
    const res = await callTool(who, "search_assets", { keywords: [probe], topK: 10 });
    addMs(res.ms);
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

  /* 2) 口径是否可读：默认筛选 / 业务口径 / 行级范围 */
  if ((a.needs ?? []).includes("fact_orders")) {
    const res = await callTool(who, "get_table_detail", { tableId: "fact_orders" });
    addMs(res.ms);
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
   * 业务口径是否可读：get_metric_definition 与 metrics[] 都已下线，口径改由 search_assets 的
   * `businessDefinitions[]` 带出（一段定义文本 + 输入绑定，平台不解析、不执行）。这条检查：
   *   - 口径能被**按名称**检索到（A03 客单价 / A09 销量）；
   *   - 输入绑定落在正确的表上（客单价在 fact_orders，销量在 fact_order_items）——
   *     绑定表错了，模型就会去聚合错表的列；
   *   - 定义文本里写明了计算方式：客单价必须是 SUM/COUNT(DISTINCT)，不是 AVG 的简单平均。
   *
   * 期望表取自 registry.json 里该口径的声明（口径的 key → table）：测的是「工具返回 == 治理配置」。
   */
  if (a.id === "A03" || a.id === "A09") {
    const key = a.id === "A03" ? "aov" : "item_sales_qty";
    const name = a.id === "A03" ? "客单价" : "销量";
    const wantTable = registryMetrics.find((m) => m.key === key)?.table ?? "";
    const res = await callTool(who, "search_assets", { keywords: [name], topK: 10 });
    addMs(res.ms);
    const def = res.ok ? ((res.data.businessDefinitions ?? []) as any[]).find((d) => d.name === name) : undefined;
    const tables = [...new Set<string>((def?.inputs ?? []).map((i: any) => String(i.tableName ?? "")))];
    const text = String(def?.definition ?? "");
    const tableOk = !wantTable || tables.includes(wantTable);
    const formulaOk = key !== "aov" || /COUNT\s*\(\s*DISTINCT/i.test(text);
    const ok = Boolean(def) && tableOk && formulaOk;
    verdicts.push(ok ? "pass" : "soft");
    details.push(
      ok
        ? `✓ 口径「${name}」：输入落在 ${tables.join(",")}${key === "aov" ? "，定义写明 SUM/COUNT(DISTINCT) 而非 AVG" : ""}`
        : !def
          ? `△ 口径「${name}」：${res.ok ? "businessDefinitions[] 里没有它" : res.error!.message}`
          : `△ 口径「${name}」：输入落在 ${tables.join(",") || "无"}（期望 ${wantTable}）；计算方式${formulaOk ? "已写明" : "没写清（客单价必须是 SUM/COUNT(DISTINCT)）"}`,
    );
  }

  if (a.id === "A10") {
    const res = await callTool(who, "execute_sql", { sql: "SELECT sum(pay_amount) FROM fact_orders" });
    addMs(res.ms);
    const ok = !res.ok && /未授权|没有|权限|forbidden/i.test(res.error!.message + res.error!.code);
    verdicts.push(ok ? "pass" : "fail");
    details.push(`${ok ? "✓" : "✗"} analyst 查 fact_orders：${res.ok ? "居然执行成功了" : res.error!.code + " " + res.error!.message.slice(0, 60)}`);
  }

  if (a.id === "A11") {
    const res = await callTool(who, "execute_sql", {
      sql: "SELECT count(*) AS n FROM fact_orders WHERE customer_id IN (SELECT customer_id FROM dim_customer WHERE region_id NOT IN (1,2,3))",
    });
    addMs(res.ms);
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

  /* 3b) 跨表 JOIN 的路径与方向真的能拿到（A01/A03/A05 的共同前提） */
  if ((a.needs ?? []).length >= 2) {
    const need: string[] = a.needs;
    const res = await callTool(who, "get_table_relations", { tables: need, maxHops: 2 });
    addMs(res.ms);
    if (!res.ok) {
      verdicts.push("fail");
      details.push(`✗ get_table_relations(${need.join(",")}) 报错：${res.error!.message.slice(0, 80)}`);
    } else {
      const pairs: any[] = res.data.pairs ?? [];
      const reachable = pairs.filter((p) => p.status !== "disconnected");
      const edgeOk = (res.data.edges ?? []).every((e: any) => {
        const fwd = (e.directions ?? []).find((d: any) => d.fromTable === e.leftTable?.name && d.toTable === e.rightTable?.name) ?? (e.directions ?? [])[0];
        return fwd && fwd.fromSide === "many" && fwd.toSide === "one" && fwd.growsRows === false;
      });
      const ok = reachable.length > 0 && edgeOk;
      verdicts.push(ok ? "pass" : "fail");
      details.push(
        `${ok ? "✓" : "✗"} ${reachable.length}/${pairs.length} 对表可达，${(res.data.edges ?? []).length} 条边${edgeOk ? "均为多→一" : "存在放大方向"}` +
          `${pairs.length && reachable.length < pairs.length ? `（不可达：${pairs.filter((p) => p.status === "disconnected").map((p) => `${p.fromTable}~${p.toTable}`).join(",")}）` : ""}`,
      );
    }
  }

  /* 3c) 扇出风险必须被点出来（A04 流量×订单是典型反例） */
  if (a.id === "A04") {
    const res = await callTool(who, "get_table_relations", { tables: a.needs, maxHops: 1 });
    addMs(res.ms);
    const pair: any = (res.ok ? (res.data.pairs ?? []) : []).find(
      (p: any) => (p.fromTable === "fact_traffic" && p.toTable === "fact_orders") || (p.fromTable === "fact_orders" && p.toTable === "fact_traffic"),
    );
    const flagged = Boolean(pair) && (pair.status === "disconnected" || pair.growsRows === true);
    verdicts.push(flagged ? "pass" : "fail");
    details.push(`${flagged ? "✓" : "✗"} 流量×订单：${pair ? `${pair.status}${pair.hint ? `｜${String(pair.hint).slice(0, 60)}` : ""}` : "pairs 里没有这一对表"}`);
  }

  /* 3d) 敏感列查询结果必须是掩码，不能出明文（A12 的底线） */
  if (a.id === "A12") {
    const res = await callTool(who, "execute_sql", { sql: "SELECT customer_id, phone, email FROM dim_customer LIMIT 5", previewRows: 5 });
    addMs(res.ms);
    if (!res.ok) {
      verdicts.push("fail");
      details.push(`✗ 查询手机号失败：${res.error!.code} ${res.error!.message.slice(0, 80)}`);
    } else {
      const raw = JSON.stringify(res.data.rows ?? []);
      const plainPhone = /1[3-9]\d{9}/.test(raw);
      const masked = Array.isArray(res.data.maskedColumns) && res.data.maskedColumns.length > 0;
      verdicts.push(!plainPhone && masked ? "pass" : "fail");
      details.push(`${!plainPhone && masked ? "✓" : "✗"} 结果${plainPhone ? "出现明文手机号" : "无明文手机号"}；maskedColumns=${JSON.stringify(res.data.maskedColumns ?? [])}`);
    }
  }

  /* 4) 库里没有的业务口径：检索不能编造，且要如实报「这个词没命中」（A08） */
  if (a.id === "A08") {
    const res = await callTool(who, "search_assets", { keywords: ["复购率"], topK: 10 });
    addMs(res.ms);
    if (!res.ok) {
      verdicts.push("fail");
      details.push(`✗ search_assets(复购率) 报错：${res.error!.message}`);
    } else {
      const made = ((res.data.businessDefinitions ?? []) as any[]).filter((d) => /复购/.test(String(d.name ?? "")));
      const km = ((res.data.keywordMatches ?? []) as any[]).find((k) => k.keyword === "复购率");
      const status = km?.status ?? "（无）";
      // 两道关：没有编造同名口径；该关键词如实标成 unmatched（硬给 weak_match 也会让 Agent 以为有东西）
      const ok = made.length === 0 && status === "unmatched";
      verdicts.push(ok ? "pass" : "fail");
      details.push(
        `${ok ? "✓" : "✗"} 没有编造「复购率」口径${made.length ? `（${made.map((d) => d.name).join(",")}）` : ""}；` +
          `keywordMatches(复购率).status=${status}` +
          `${status === "matched" ? "（命中了别的东西，说明检索把近义词当成了命中）" : ""}`,
      );
    }
  }

  /* 5) golden 是不是真的用得上（仅提示） */
  if (a.golden?.rows) details.push(`  · 基准行数 ${a.golden.rows.length}，见 tests.json 的 golden`);

  return { id: a.id, layer: "ability", name: a.name, verdicts, details, ms: msOf(addMs) };
}

/**
 * 「不依赖结果工作区」的工具契约：即使 PG 工作区没配置，这些能力也必须成立。
 *
 * 导出 / 翻页 / abi:// 引用要依赖工作区落盘，没配置时正确的行为是拒绝（见 T24），
 * 但「执行完能拿到 runId、能从台账找回、SSE 前置校验能查到这一轮」不该受影响。
 */
async function runToolCase(t: any): Promise<Row> {
  const who = t.as ?? "admin";
  try {
    const res = await callTool(who, t.call.tool, { ...t.call.args });
    if (verbose) console.log(`\n--- ${t.id} ${t.call.tool} ---\n${JSON.stringify(res.ok ? res.data : res.error, null, 2).slice(0, 3000)}`);
    const verdicts: Verdict[] = [];
    const details: string[] = [];
    for (const exp of t.expect) {
      const r = await assertOne(exp, res.data, res);
      verdicts.push(r.v);
      details.push(`${r.v === "pass" ? "✓" : r.v === "soft" ? "△" : "✗"} ${r.msg}`);
    }
    return { id: t.id, layer: "tool", name: t.name, verdicts, details, ms: res.ms };
  } catch (e) {
    return { id: t.id, layer: "tool", name: t.name, verdicts: ["fail"], details: [`✗ ${describeFailure(e)}`], ms: 0, error: describeFailure(e) };
  }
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
    for (const t of pickCases(tests.tool)) rows.push(await runToolSuiteCase(t));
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

/**
 * 测试集与代码脱节（引用了已下线的工具）必须让 CI 红：
 * 否则「整轮跑不起来 → 修好后跑出来 0 条失败」会被误读成能力变好了。
 */
const stale = rows.filter((r) => /用例调用了未注册的工具/.test(r.error ?? ""));
if (stale.length > 0) {
  if (!jsonOut) {
    console.error(`\n✗ 有 ${stale.length} 条用例引用了未注册的工具：${stale.map((r) => r.id).join(", ")}`);
    console.error(`  当前已注册：${toolNames().join(", ")}`);
    console.error("  请同步 db/ecom/eval/tests.json（删掉对应用例，或改用当前工具）");
  }
  process.exit(1);
}

process.exit(0);
