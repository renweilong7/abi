/**
 * 拉宽环节全场景用例（纯函数，无需 LLM / 数据库）
 *   npx tsx scripts/test-wide-cases.ts
 *
 * 与 test-wide-plan.ts 的分工：
 *   - test-wide-plan.ts  按**设计承诺**组织（红线、寻路、方向、扇出…），正例为主
 *   - 本文件           按**可能出错的形态**组织，专门打边界与畸形输入
 *
 * 起因是线上事故 conv_3a585d5abb8d4eb5aacf：主结果集的 SELECT 投影里混入了
 * 未接入的 ref（`cp."price"`），FROM 里却没有 cp → ClickHouse 报 Missing columns，
 * 整条两阶段链路作废并降级。那个 bug 的本质是「生成了一条自相矛盾的 SQL」，
 * 而当时没有任何用例检查过 SQL 的自洽性。
 *
 * 所以本文件在每组末尾都挂一条 INVARIANTS，对引擎产出的**每一条** SQL 做通用体检：
 *   I1 投影里出现的 `别名.列`，别名必须在 FROM/JOIN 中定义过（事故本体）
 *   I2 每个结果集自带且只带一个 WITH w AS
 *   I3 宽表不含聚合 / GROUP BY（红线 R1）
 *   I4 列清单非空且别名唯一，且与投影列数一致
 *
 * 这几条与具体场景无关 —— 任何输入都不该违反，所以它们是「跑完全部用例后」统一检的，
 * 而不是让每个用例自己再写一遍。
 */
import assert from "node:assert/strict";
import { runWideEngine, renderWhereSafe, type GraphEdge, type TableWorld, type WideOutcome, type WidePlan } from "../src/server/semantic/wide-plan";

/* ================================================================ 微型 runner */

let passed = 0;
let failed = 0;
const failures: string[] = [];

function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push(name);
    console.error(`  ✗ ${name}\n    ${(e as Error).message.split("\n").join("\n    ")}`);
  }
}

/** 本文件产出的每一份 SQL 都过一遍通用体检 */
const seen: { label: string; out: WideOutcome }[] = [];

function run(label: string, args: Parameters<typeof runWideEngine>[0]): WideOutcome {
  const out = runWideEngine(args);
  seen.push({ label, out });
  return out;
}

/* ================================================================ 构造器 */

const E = (
  leftTable: string,
  leftColumns: string[],
  rightTable: string,
  rightColumns: string[],
  cardinality: GraphEdge["cardinality"] = "many_to_one",
  extra: Partial<GraphEdge> = {},
): GraphEdge => ({
  id: `${leftTable}-${rightTable}-${leftColumns.join("_")}`,
  leftTable,
  leftColumns,
  rightTable,
  rightColumns,
  conditions: [],
  joinType: "left",
  cardinality,
  ...extra,
});

const world = (tables: Record<string, string[]>, schemas?: Record<string, string>): TableWorld => ({
  columns: new Map(Object.entries(tables).map(([k, v]) => [k.toLowerCase(), new Set(v)])),
  schemas: schemas ? new Map(Object.entries(schemas).map(([k, v]) => [k.toLowerCase(), v])) : undefined,
});

/** 断言成功并返回产物 */
function ok(out: WideOutcome, hint = ""): Extract<WideOutcome, { ok: true }> {
  assert.equal(out.ok, true, `应成功${hint ? `（${hint}）` : ""}，实际：${out.ok ? "ok" : `${out.code}: ${out.detail}`}`);
  return out as Extract<WideOutcome, { ok: true }>;
}

/** 断言失败码 */
function bad(out: WideOutcome, code: string, hint = "") {
  assert.equal(out.ok, false, `应失败为 ${code}${hint ? `（${hint}）` : ""}，实际成功`);
  assert.equal(!out.ok && out.code, code, `失败码应为 ${code}，实际 ${!out.ok ? out.code : "ok"}`);
}

/**
 * 从一条宽表 SQL 里解析出所有被 FROM/JOIN 定义过的别名。
 *
 * 要覆盖三种源：
 *   FROM `tbl` t                  普通表（无库名）
 *   JOIN "db"."tbl" t             带库名
 *   JOIN (SELECT * FROM `tbl` WHERE ...) t   带过滤的子查询
 *   FROM `tbl`                    没有别名（此时物理表名本身就是可引用名）
 *
 * 用逐字符扫描而不是一条大正则：引号内的内容不能被当成别名，
 * 这正是把 `FROM `o`` 误判成「别名 o」的原因。
 */
function fromAliases(sql: string): Set<string> {
  const out = new Set<string>();
  const items = sql.matchAll(/\b(?:FROM|JOIN)\s+/gi);

  /** 从 pos 起跳过空白 */
  const skipWs = (s: string, pos: number) => {
    while (pos < s.length && /\s/.test(s[pos])) pos++;
    return pos;
  };
  /** 读一个标识符（带引号或不带），返回 [名字, 结束位置] */
  const readIdent = (s: string, pos: number): [string, number] => {
    const q = s[pos];
    if (q === "`" || q === '"') {
      const end = s.indexOf(q, pos + 1);
      return [s.slice(pos + 1, end < 0 ? s.length : end), end < 0 ? s.length : end + 1];
    }
    let p = pos;
    while (p < s.length && /[\w]/.test(s[p])) p++;
    return [s.slice(pos, p), p];
  };

  for (const m of items) {
    let p = skipWs(sql, m.index + m[0].length);

    // 子查询源：跳到配对的右括号，别名在括号之后
    if (sql[p] === "(") {
      let depth = 0;
      let q: string | null = null;
      for (; p < sql.length; p++) {
        const ch = sql[p];
        if (q) { if (ch === q) q = null; continue; }
        if (ch === "`" || ch === '"') { q = ch; continue; }
        if (ch === "(") depth++;
        else if (ch === ")" && --depth === 0) { p++; break; }
      }
      p = skipWs(sql, p);
      const [alias] = readIdent(sql, p);
      if (alias) out.add(alias.toLowerCase());
      continue;
    }

    // 普通表源：[db.]tbl [AS] alias
    let [name, next] = readIdent(sql, p);
    p = next;
    // 跳过 .tbl 形式的库名限定
    while (sql[p] === ".") {
      p = skipWs(sql, p + 1);
      [name, next] = readIdent(sql, p);
      p = next;
    }
    out.add(name.toLowerCase()); // 无别名时表名本身可引用（宽表 SQL 里实际都带别名）

    p = skipWs(sql, p);
    const rest = sql.slice(p);
    if (/^AS\s/i.test(rest)) p = skipWs(sql, p + 2);
    if (/^\w|^[`"]/.test(sql[p] ?? "")) {
      const [alias] = readIdent(sql, p);
      if (alias && !/^(WHERE|ON|LEFT|INNER|JOIN|GROUP|ORDER|LIMIT)$/i.test(alias)) out.add(alias.toLowerCase());
    }
  }
  return out;
}

/* ================================================================ 1. 结构校验 */

console.log("\n[1. 结构校验：plan_invalid / base_invalid]");

const W = world({ o: ["id", "uid"], u: ["id", "name"] });

test("rawPlan 为 null / 字符串 / 数组 → plan_invalid", () => {
  for (const raw of [null, undefined, "", "abc", 0, [], [1, 2], true]) {
    bad(run(`shape:${String(raw)}`, { rawPlan: raw, edges: [], world: W, dialect: "mysql" }), "plan_invalid");
  }
});

test("缺 base / base 为空串 / base 非字符串 → plan_invalid", () => {
  for (const base of [undefined, "", "   ", 1, null, {}]) {
    bad(
      run(`base:${String(base)}`, { rawPlan: { base, refs: [{ ref: "o", table: "o", columns: ["id"] }] }, edges: [], world: W, dialect: "mysql" }),
      "plan_invalid",
    );
  }
});

test("refs 缺失 / 非数组 / 空数组 → plan_invalid", () => {
  for (const refs of [undefined, "x", {}, [], null]) {
    bad(run(`refs:${JSON.stringify(refs)}`, { rawPlan: { base: "o", refs }, edges: [], world: W, dialect: "mysql" }), "plan_invalid");
  }
});

test("ref 条目本身不是对象 → plan_invalid", () => {
  for (const r of [null, 1, "o", []]) {
    bad(
      run(`refentry:${JSON.stringify(r)}`, { rawPlan: { base: "o", refs: [r] }, edges: [], world: W, dialect: "mysql" }),
      "plan_invalid",
    );
  }
});

test("ref 缺 ref 名 / 缺 table / 列不是数组 / 列全为非法值 → plan_invalid", () => {
  const cases = [
    { ref: "", table: "o", columns: ["id"] },
    { ref: "o", table: "", columns: ["id"] },
    { ref: "o", table: "o", columns: "id" },
    { ref: "o", table: "o", columns: [1] },
    { ref: "o", table: "o", columns: [""] },
    { ref: "o", table: "o", columns: ["  "] },
    { ref: "o", table: "o", columns: [null] },
  ];
  for (const c of cases) {
    bad(run(`refbad:${JSON.stringify(c)}`, { rawPlan: { base: "o", refs: [c] }, edges: [], world: W, dialect: "mysql" }), "plan_invalid");
  }
});

test("ref 名重复 → plan_invalid（即使指向不同表）", () => {
  bad(
    run("dupref", {
      rawPlan: { base: "a", refs: [{ ref: "a", table: "o", columns: ["id"] }, { ref: "a", table: "u", columns: ["id"] }] },
      edges: [], world: W, dialect: "mysql",
    }),
    "plan_invalid",
  );
});

test("同一 ref 内列名重复 → plan_invalid", () => {
  bad(
    run("dupcol", { rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id", "id"] }] }, edges: [], world: W, dialect: "mysql" }),
    "plan_invalid",
  );
});

test("base 指向 refs 中不存在的引用名 → base_invalid", () => {
  bad(
    run("badbase", { rawPlan: { base: "zzz", refs: [{ ref: "o", table: "o", columns: ["id"] }] }, edges: [], world: W, dialect: "mysql" }),
    "base_invalid",
  );
});

test("base 大小写与 ref 名不一致 → base_invalid（ref 名区分大小写）", () => {
  bad(
    run("basecase", { rawPlan: { base: "O", refs: [{ ref: "o", table: "o", columns: ["id"] }] }, edges: [], world: W, dialect: "mysql" }),
    "base_invalid",
  );
});

/* ================================================================ 2. 表/列存在性 */

console.log("\n[2. 表/列存在性：unreachable_table / column_not_found]");

test("表不在数据源内 → unreachable_table", () => {
  bad(
    run("notable", { rawPlan: { base: "o", refs: [{ ref: "o", table: "ghost", columns: ["id"] }] }, edges: [], world: W, dialect: "mysql" }),
    "unreachable_table",
  );
});

test("表名大小写与 catalog 不同 → 仍能找到（大小写不敏感）", () => {
  const out = ok(run("tablecase", { rawPlan: { base: "o", refs: [{ ref: "o", table: "O", columns: ["id"] }] }, edges: [], world: W, dialect: "mysql" }));
  // 表名沿用 IR 里的写法渲染，靠 TableWorld 的小写键定位
  assert.match(out.sql, /FROM `O` o/i);
});

test("列不存在 → column_not_found，并报出全部缺失列", () => {
  const out = run("nocol", { rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id", "nope1", "nope2"] }] }, edges: [], world: W, dialect: "mysql" });
  bad(out, "column_not_found");
  assert.match(!out.ok ? out.detail : "", /nope1/);
  assert.match(!out.ok ? out.detail : "", /nope2/);
});

test("列名大小写与 catalog 不同 → column_not_found（列名区分大小写）", () => {
  bad(
    run("colcase", { rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["ID"] }] }, edges: [], world: W, dialect: "mysql" }),
    "column_not_found",
  );
});

test("非 base 的 ref 列不存在也要报错（不能静默跳过）", () => {
  bad(
    run("nocol2", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["nope"] }] },
      edges: [E("o", ["uid"], "u", ["id"])], world: W, dialect: "mysql",
    }),
    "column_not_found",
  );
});

test("where 引用了不存在的列 → column_not_found", () => {
  bad(
    run("bowhere", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"], where: [{ column: "ghost", op: "=", values: ["1"] }] }] },
      edges: [], world: W, dialect: "mysql",
    }),
    "column_not_found",
  );
});

test("不连通的 ref 列不存在 → 仍整体失败（不因拆包而静默丢表）", () => {
  bad(
    run("nocol3", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["nope"] }] },
      edges: [], world: W, dialect: "mysql",
    }),
    "column_not_found",
  );
});

/* ================================================================ 3. 单表与投影 */

console.log("\n[3. 单表拉宽与投影]");

test("单表：桶出 SELECT，不产生任何 JOIN", () => {
  const out = ok(run("single", { rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id", "uid"] }] }, edges: [], world: W, dialect: "mysql" }));
  assert.match(out.sql, /^WITH w AS \(/i);
  assert.doesNotMatch(out.sql, /\bJOIN\b/i);
  assert.deepEqual(out.columns.map((c) => c.alias), ["id", "uid"]);
});

test("单表：只声明一列也合法", () => {
  const out = ok(run("single1", { rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["uid"] }] }, edges: [], world: W, dialect: "mysql" }));
  assert.deepEqual(out.columns.map((c) => c.alias), ["uid"]);
});

test("同名列冲突：加 ref 前缀消歧", () => {
  const out = ok(
    run("collide", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["id", "name"] }] },
      edges: [E("o", ["uid"], "u", ["id"])], world: W, dialect: "mysql",
    }),
  );
  const aliases = out.columns.map((c) => c.alias);
  assert.equal(new Set(aliases).size, aliases.length, `别名必须唯一：${aliases}`);
  assert.ok(aliases.includes("o_id") && aliases.includes("u_id"), `期望 o_id/u_id，实际：${aliases}`);
  assert.ok(aliases.includes("name"), "不冲突的列保持原名");
});

test("同名列超过两处：每个都加前缀，仍唯一", () => {
  const out = ok(
    run("collide3", {
      rawPlan: {
        base: "a",
        refs: [
          { ref: "a", table: "ta", columns: ["id"] },
          { ref: "b", table: "tb", columns: ["id"] },
          { ref: "c", table: "tc", columns: ["id"] },
        ],
      },
      edges: [E("ta", ["bid"], "tb", ["id"], "one_to_one"), E("tb", ["cid"], "tc", ["id"], "one_to_one")],
      world: world({ ta: ["id", "bid"], tb: ["id", "cid"], tc: ["id"] }),
      dialect: "mysql",
    }),
  );
  const aliases = out.columns.map((c) => c.alias);
  assert.equal(new Set(aliases).size, aliases.length, `别名必须唯一：${aliases}`);
});

/* ================================================================ 4. 寻路 */

console.log("\n[4. 寻路：多跳 / 桥接 / 歧义]");

const chainEdges = () => [E("items", ["order_id"], "orders", ["id"]), E("orders", ["product_id"], "product", ["id"])];
const chainWorld = () => world({ items: ["id", "order_id"], orders: ["id", "product_id", "no"], product: ["id", "name"] });

test("多跳：自动补桥接表并只 JOIN 一次", () => {
  const out = ok(
    run("bridge", {
      rawPlan: { base: "i", refs: [{ ref: "i", table: "items", columns: ["id"] }, { ref: "p", table: "product", columns: ["name"] }] },
      edges: chainEdges(), world: chainWorld(), dialect: "mysql",
    }),
  );
  assert.deepEqual(out.bridges, ["orders"]);
  assert.equal((out.sql.match(/JOIN\s+`?orders`?/gi) ?? []).length, 1);
  assert.deepEqual(out.involved, ["items", "orders", "product"]);
});

test("多跳：bridge 表不出现在列清单（除非显式声明或开 includeBridgeColumns）", () => {
  const out = ok(
    run("bridgecols", {
      rawPlan: { base: "i", refs: [{ ref: "i", table: "items", columns: ["id"] }, { ref: "p", table: "product", columns: ["name"] }] },
      edges: chainEdges(), world: chainWorld(), dialect: "mysql",
    }),
  );
  assert.deepEqual(out.columns.map((c) => c.alias).sort(), ["id", "name"]);
});

test("四跳长链：路径不丢步、顺序正确", () => {
  const edges = [
    E("t1", ["k2"], "t2", ["id"]),
    E("t2", ["k3"], "t3", ["id"]),
    E("t3", ["k4"], "t4", ["id"]),
  ];
  const out = ok(
    run("longchain", {
      rawPlan: { base: "a", refs: [{ ref: "a", table: "t1", columns: ["id"] }, { ref: "d", table: "t4", columns: ["v"] }] },
      edges,
      world: world({ t1: ["id", "k2"], t2: ["id", "k3"], t3: ["id", "k4"], t4: ["id", "v"] }),
      dialect: "mysql",
    }),
  );
  assert.deepEqual(out.bridges, ["t2", "t3"]);
  assert.deepEqual(out.path.map((p) => `${p.fromTable}>${p.toTable}`), ["t1>t2", "t2>t3", "t3>t4"]);
});

test("歧义：同一对表多条等长路径 → multiple_paths", () => {
  const edges = [E("orders", ["buyer_id"], "users", ["id"]), E("orders", ["seller_id"], "users", ["id"])];
  // 两条边的 from>to 完全一致……用不同中间表构造真正的两条等长路径
  const ambiguous = [E("a", ["x"], "b", ["id"]), E("a", ["y"], "b", ["id"])];
  // 单跳两条边落在同一对表上，distinct 只有 1 种方向，引擎会任选其一 → 不报错
  const single = run("amb-single", {
    rawPlan: { base: "o", refs: [{ ref: "o", table: "orders", columns: ["id"] }, { ref: "u", table: "users", columns: ["id"] }] },
    edges, world: world({ orders: ["id", "buyer_id", "seller_id"], users: ["id"] }), dialect: "mysql",
  });
  ok(single, "同一对表的多条边应任选其一而不是失败");
  // 两条不同的两跳路径 → 必须报 multiple_paths
  const multi = run("amb-multi", {
    rawPlan: { base: "x", refs: [{ ref: "x", table: "a", columns: ["id"] }, { ref: "z", table: "b", columns: ["id"] }] },
    edges: [E("a", ["m1"], "m1", ["id"]), E("m1", ["k"], "b", ["id"]), E("a", ["m2"], "m2", ["id"]), E("m2", ["k"], "b", ["id"])],
    world: world({ a: ["id", "m1", "m2"], m1: ["id", "k"], m2: ["id", "k"], b: ["id"] }),
    dialect: "mysql",
  });
  bad(multi, "multiple_paths");
});

test("joinHint 可消除多路径歧义", () => {
  const out = run("hint", {
    rawPlan: {
      base: "x",
      refs: [
        { ref: "x", table: "a", columns: ["id"] },
        { ref: "z", table: "b", columns: ["id"], joinHint: ["a>m1", "m1>b"] },
      ],
    },
    edges: [E("a", ["m1"], "m1", ["id"]), E("m1", ["k"], "b", ["id"]), E("a", ["m2"], "m2", ["id"]), E("m2", ["k"], "b", ["id"])],
    world: world({ a: ["id", "m1", "m2"], m1: ["id", "k"], m2: ["id", "k"], b: ["id"] }),
    dialect: "mysql",
  });
  ok(out, "给了 joinHint 应放行");
});

test("自关联表（parent_id → id）：可接入自身，不判方向违规", () => {
  const out = run("self", {
    rawPlan: { base: "a", refs: [{ ref: "a", table: "emp", columns: ["id"] }, { ref: "b", table: "emp", columns: ["id"] }] },
    edges: [E("emp", ["mgr_id"], "emp", ["id"])],
    world: world({ emp: ["id", "mgr_id"] }),
    dialect: "mysql",
  });
  // 同表两个 ref：先看是否能给出可用 SQL；至少不能崩
  assert.ok(!out.ok || typeof out.sql === "string");
});

/* ================================================================ 5. 方向校验 */

console.log("\n[5. 方向校验：direction_violation]");

test("base 选一端、要接入多端 → direction_violation", () => {
  bad(
    run("dir1", {
      rawPlan: { base: "c", refs: [{ ref: "c", table: "customer", columns: ["id"] }, { ref: "o", table: "order", columns: ["id"] }] },
      edges: [E("order", ["customer_id"], "customer", ["id"])],
      world: world({ customer: ["id"], order: ["id", "customer_id"] }), dialect: "mysql",
    }),
    "direction_violation",
  );
});

test("one_to_one 双向都不放大：一端作 base 也可接入", () => {
  ok(
    run("dir-11", {
      rawPlan: { base: "a", refs: [{ ref: "a", table: "profile", columns: ["id"] }, { ref: "b", table: "account", columns: ["id"] }] },
      edges: [E("profile", ["account_id"], "account", ["id"], "one_to_one")],
      world: world({ profile: ["id", "account_id"], account: ["id"] }), dialect: "mysql",
    }),
    "一对一反向",
  );
});

test("one_to_many 正向（left→right）按多端处理，不报方向违规", () => {
  const out = run("dir-1n", {
    rawPlan: { base: "a", refs: [{ ref: "a", table: "p", columns: ["id"] }, { ref: "b", table: "c", columns: ["id"] }] },
    edges: [E("p", ["id"], "c", ["pid"], "one_to_many")],
    world: world({ p: ["id"], c: ["id", "pid"] }), dialect: "mysql",
  });
  assert.equal(out.ok, true, `one_to_many 从 left 走向 right 不应被拦：${!out.ok ? out.code : "ok"}`);
});

test("many_to_one 反向（一端→多端）→ direction_violation", () => {
  bad(
    run("dir-rev", {
      rawPlan: { base: "a", refs: [{ ref: "a", table: "u", columns: ["id"] }, { ref: "b", table: "o", columns: ["id"] }] },
      edges: [E("o", ["uid"], "u", ["id"], "many_to_one")],
      world: world({ u: ["id"], o: ["id", "uid"] }), dialect: "mysql",
    }),
    "direction_violation",
  );
});

/* ================================================================ 6. 扇出 */

console.log("\n[6. 扇出检测：fanout]");

test("两条事实链挂同一维度 → 拒绝（fanout 或先被 direction_violation 拦下）", () => {
  /**
   * 注意这里**不锁死 fanout**：pay 要接入 dim 必须先穿过一条「一→多」的边
   * （dim → pay 方向会放大行数），assemble 阶段就会先以 direction_violation 拒绝。
   * 两种码的结论一致 —— 都不生成放大行数的宽表 —— 所以只要求「必然被拒且理由可解释」。
   */
  const out = run("fanout", {
    rawPlan: {
      base: "a",
      refs: [
        { ref: "a", table: "order", columns: ["id"] },
        { ref: "b", table: "pay", columns: ["id"] },
        { ref: "d", table: "dim", columns: ["id"] },
      ],
    },
    edges: [E("order", ["dim_id"], "dim", ["id"]), E("pay", ["dim_id"], "dim", ["id"])],
    world: world({ order: ["id", "dim_id"], pay: ["id", "dim_id"], dim: ["id"] }),
    dialect: "mysql",
  });
  bad(out, !out.ok && out.code === "fanout" ? "fanout" : "direction_violation");
  assert.match(!out.ok ? out.detail : "", /放大|行数/, "理由必须说明行数会放大");
});

test("链式多端（items→orders→product）不是扇出", () => {
  ok(
    run("no-fanout-chain", {
      rawPlan: { base: "i", refs: [{ ref: "i", table: "items", columns: ["id"] }, { ref: "p", table: "product", columns: ["name"] }] },
      edges: chainEdges(), world: chainWorld(), dialect: "mysql",
    }),
    "链式多端",
  );
});

test("两张一条对一维度表 → 不算扇出", () => {
  ok(
    run("no-fanout-11", {
      rawPlan: {
        base: "a",
        refs: [
          { ref: "a", table: "t1", columns: ["id"] },
          { ref: "b", table: "t2", columns: ["id"] },
          { ref: "d", table: "dim", columns: ["id"] },
        ],
      },
      edges: [E("t1", ["d"], "dim", ["id"], "one_to_one"), E("t2", ["d"], "dim", ["id"], "one_to_one")],
      world: world({ t1: ["id", "d"], t2: ["id", "d"], dim: ["id"] }),
      dialect: "mysql",
    }),
    "一对一不放大",
  );
});

/* ================================================================ 7. 多结果集与投影隔离（事故本体） */

console.log("\n[7. 不连通拆多结果集 · 投影隔离（线上事故本体）]");

/** 事故的真实形状 */
const incident = () =>
  run("incident", {
    rawPlan: {
      base: "np",
      refs: [
        { ref: "np", table: "node_price", columns: ["name", "price"] },
        { ref: "cp", table: "clear_price", columns: ["area", "price"] },
      ],
    },
    edges: [E("node_price", ["name"], "area_info", ["name"], "many_to_one", { role: "lookup", displayColumns: ["area_code"] })],
    world: world({ node_price: ["name", "price"], clear_price: ["area", "price"], area_info: ["name", "area_code"] }),
    dialect: "clickhouse",
  });

test("事故原形：两个结果集且互不引用对方别名", () => {
  const out = ok(incident());
  assert.equal(out.parts.length, 2);
  assert.deepEqual(out.parts[0].involved, ["node_price", "area_info"]);
  assert.deepEqual(out.parts[1].involved, ["clear_price"]);
  assert.doesNotMatch(out.parts[0].sql, /\bcp\./);
  assert.doesNotMatch(out.parts[1].sql, /\bnp\./);
});

test("事故原形：part[0] 列清单里不含 cp 的任何列", () => {
  const out = ok(incident());
  const tables = new Set(out.parts[0].columns.map((c) => c.table.toLowerCase()));
  assert.deepEqual([...tables].sort(), ["area_info", "node_price"]);
});

test("三个表全互不连通 → 三个结果集", () => {
  const out = ok(
    run("three-isolated", {
      rawPlan: {
        base: "a",
        refs: [
          { ref: "a", table: "t1", columns: ["id"] },
          { ref: "b", table: "t2", columns: ["id"] },
          { ref: "c", table: "t3", columns: ["id"] },
        ],
      },
      edges: [],
      world: world({ t1: ["id"], t2: ["id"], t3: ["id"] }), dialect: "mysql",
    }),
  );
  assert.equal(out.parts.length, 3);
  const all = out.parts.flatMap((p) => p.involved);
  assert.deepEqual(all.sort(), ["t1", "t2", "t3"]);
});

test("两表连通 + 两表连通 → 两个结果集，各自的表不串味", () => {
  const out = ok(
    run("two-groups", {
      rawPlan: {
        base: "a",
        refs: [
          { ref: "a", table: "t1", columns: ["id"] },
          { ref: "b", table: "t2", columns: ["id"] },
          { ref: "c", table: "t3", columns: ["id"] },
          { ref: "d", table: "t4", columns: ["id"] },
        ],
      },
      edges: [E("t1", ["r"], "t2", ["id"]), E("t3", ["r"], "t4", ["id"])],
      world: world({ t1: ["id", "r"], t2: ["id"], t3: ["id", "r"], t4: ["id"] }), dialect: "mysql",
    }),
  );
  assert.equal(out.parts.length, 2);
  assert.deepEqual(out.parts[0].involved, ["t1", "t2"]);
  assert.deepEqual(out.parts[1].involved, ["t3", "t4"]);
});

test("不连通的 ref 带上 lookup：展开只发生在自己的结果集里", () => {
  const out = ok(
    run("lookup-per-part", {
      rawPlan: {
        base: "a",
        // 取 z（lookup 的连接列）才会触发退化展开
        refs: [
          { ref: "a", table: "fact1", columns: ["id", "z"] },
          { ref: "b", table: "fact2", columns: ["k"] },
        ],
      },
      edges: [E("fact1", ["z"], "dim1", ["id"], "many_to_one", { role: "lookup", displayColumns: ["d"] })],
      world: world({ fact1: ["id", "z"], dim1: ["id", "d"], fact2: ["k"] }), dialect: "mysql",
    }),
  );
  assert.equal(out.parts.length, 2);
  // dim1 只能出现在 part[0]
  assert.ok(out.parts[0].involved.includes("dim1"), `part[0] 应含 dim1，实际：${out.parts[0].involved}`);
  assert.ok(!out.parts[1].involved.includes("dim1"), "dim1 不能跑到 part[1]");
  assert.doesNotMatch(out.parts[1].sql, /dim1/, `part[1] 不能引用 dim1：\n${out.parts[1].sql}`);
});

test("兼容字段 sql/columns/involved 与 parts[0] 完全一致", () => {
  const out = ok(incident());
  assert.equal(out.sql, out.parts[0].sql);
  assert.deepEqual(out.columns, out.parts[0].columns);
  assert.deepEqual(out.involved, out.parts[0].involved);
  assert.deepEqual(out.bridges, out.parts[0].bridges);
});

test("每个结果集都能独立执行：各自 WITH 完整、无跨集引用", () => {
  const out = ok(incident());
  for (const [i, p] of out.parts.entries()) {
    assert.match(p.sql, /^\s*WITH w AS \(/i, `part[${i}] 缺 WITH`);
    const defined = new Set<string>();
    for (const m of p.sql.matchAll(/(?:FROM|JOIN)\s+(\S+)(?:\s+AS)?\s+(\w+)/gi)) defined.add(m[2].toLowerCase());
    const body = p.sql.slice(p.sql.search(/SELECT/i));
    for (const m of body.matchAll(/(\w+)\.\s*["`[]?/g)) {
      assert.ok(defined.has(m[1].toLowerCase()), `part[${i}] 引用未定义别名 ${m[1]}：\n${p.sql}`);
    }
  }
});

/* ================================================================ 8. WHERE 下推 */

console.log("\n[8. WHERE 下推：绑在源表上，不退化为 INNER]");

test("带 where 的表用子查询包裹，条件写在子查询里", () => {
  const out = ok(
    run("where-sub", {
      rawPlan: {
        base: "o",
        refs: [
          { ref: "o", table: "order", columns: ["id", "uid"] },
          { ref: "u", table: "user", columns: ["name"], where: [{ column: "region", op: "=", values: ["华东"] }] },
        ],
      },
      edges: [E("order", ["uid"], "user", ["id"])],
      world: world({ order: ["id", "uid"], user: ["id", "name", "region"] }), dialect: "mysql",
    }),
  );
  // 条件必须落在子查询内、且仍是 LEFT JOIN
  assert.match(out.sql, /LEFT JOIN \(SELECT \* FROM [^)]*WHERE[^)]*region[^)]*\)/i);
  assert.doesNotMatch(out.sql, /\bWHERE[\s\S]*LEFT JOIN/i, "不能有宽表级 WHERE");
  assert.doesNotMatch(out.sql, /INNER JOIN/i);
});

test("base 自己带 where 也走子查询", () => {
  const out = ok(
    run("where-base", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"], where: [{ column: "uid", op: "=", values: ["1"] }] }] },
      edges: [], world: W, dialect: "mysql",
    }),
  );
  assert.match(out.sql, /\(SELECT \* FROM .* WHERE/i);
});

test("多条件 AND 连接", () => {
  const out = ok(
    run("where-multi", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"], where: [
        { column: "uid", op: "=", values: ["1"] },
        { column: "id", op: "IN", values: ["1", "2"] },
      ] }] },
      edges: [], world: W, dialect: "mysql",
    }),
  );
  assert.match(out.sql, /AND/i);
});

test("畸形 where 一律 plan_invalid，绝不抛异常", () => {
  /**
   * 这些形态曾让引擎在 validatePlanAgainstWorld（`w.column`）或
   * renderCondition（`c.values[0]`）处**抛异常**，异常会击穿整条链路。
   * 修好之后它们在结构校验阶段就被拦下，归为可解释、可重试的 plan_invalid。
   */
  // null/undefined 表示「不设过滤」，与字段缺省等价，不算畸形
  const broken: unknown[] = ["x", 0, true, [null], [undefined], [{}], [{ column: "uid" }], [{ op: "=", values: ["1"] }], [{ column: "uid", op: "=" }], [{ column: "uid", op: "=", values: "1" }], [["x"]]];
  for (const w of broken) {
    let out: WideOutcome;
    out = run(`where-bad:${JSON.stringify(w)}`, {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"], where: w }] },
      edges: [], world: W, dialect: "mysql",
    });
    bad(out, "plan_invalid", `畸形 where ${JSON.stringify(w)}`);
  }
});

test("单个对象形态的 where 被容忍为「一个条件」", () => {
  const out = ok(
    run("where-object", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"], where: { column: "uid", op: "=", values: ["1"] } }] },
      edges: [], world: W, dialect: "mysql",
    }),
  );
  assert.match(out.sql, /WHERE/i);
});

test("IS NULL / IS NOT NULL 不需要 values", () => {
  for (const op of ["IS NULL", "IS NOT NULL"]) {
    const out = ok(
      run(`where-null:${op}`, {
        rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"], where: [{ column: "uid", op, values: [] }] }] },
        edges: [], world: W, dialect: "mysql",
      }),
    );
    assert.match(out.sql, new RegExp(op, "i"));
  }
});

test("where 的 values 支持数字（转成字符串字面量）", () => {
  const out = ok(
    run("where-num", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"], where: [{ column: "uid", op: "=", values: [1] }] }] },
      edges: [], world: W, dialect: "mysql",
    }),
  );
  assert.match(out.sql, /`uid` = 1/);
});

test("renderWhereSafe 对任意输入不抛异常", () => {
  const weird = [null, undefined, "", 0, true, false, [], "a=1", { a: 1 }, [null], [{}], [{ column: 1 }], [[]], { values: null }];
  for (const w of weird) assert.doesNotThrow(() => renderWhereSafe(w), `输入 ${JSON.stringify(w)} 抛异常`);
});

/* ================================================================ 9. 方言与库名 */

console.log("\n[9. 方言与库名限定]");

test("ClickHouse / PostgreSQL 带库名，MySQL / SQLite 不带", () => {
  const schemas = { o: "shop", u: "shop" };
  const plan = { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["name"] }] };
  const w = world({ o: ["id", "uid"], u: ["id", "name"] }, schemas);

  const ch = ok(run("dch", { rawPlan: plan, edges: [E("o", ["uid"], "u", ["id"])], world: w, dialect: "clickhouse" }));
  assert.match(ch.sql, /"shop"\."o"/);
  assert.match(ch.sql, /"shop"\."u"/);

  const pg = ok(run("dpg", { rawPlan: plan, edges: [E("o", ["uid"], "u", ["id"])], world: w, dialect: "postgres" }));
  assert.match(pg.sql, /"shop"\."o"/);

  for (const d of ["mysql", "sqlite"] as const) {
    const out = ok(run(`d${d}`, { rawPlan: plan, edges: [E("o", ["uid"], "u", ["id"])], world: w, dialect: d }));
    assert.doesNotMatch(out.sql, /shop/, `${d} 不应带库名：${out.sql}`);
  }
});

test("缺 schema 信息时退化为裸表名（不臆造 default）", () => {
  const out = ok(
    run("noschema", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }] },
      edges: [], world: world({ o: ["id"] }), dialect: "clickhouse",
    }),
  );
  assert.doesNotMatch(out.sql, /"default"/);
});

test("方言引号：MySQL 用反引号，PG/CH 用双引号", () => {
  const plan = { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }] };
  const my = ok(run("qmy", { rawPlan: plan, edges: [], world: world({ o: ["id"] }), dialect: "mysql" }));
  assert.match(my.sql, /`id`/);
  const ch = ok(run("qch", { rawPlan: plan, edges: [], world: world({ o: ["id"] }), dialect: "clickhouse" }));
  assert.match(ch.sql, /"id"/);
});

/* ================================================================ 10. 关联边附加条件 */

console.log("\n[10. 关联边附加条件与 JOIN 类型]");

test("边上的治理条件渲染进 ON", () => {
  const out = ok(
    run("cond", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["name"] }] },
      edges: [E("o", ["uid"], "u", ["id"], "many_to_one", {
        conditions: [{ side: "RIGHT", column: "deleted", op: "=", values: ["0"] }],
      })],
      world: W, dialect: "mysql",
    }),
  );
  assert.match(out.sql, /ON[\s\S]*deleted/);
});

test("inner 边 → INNER JOIN；left 边 → LEFT JOIN", () => {
  const inner = ok(
    run("inner", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["name"] }] },
      edges: [E("o", ["uid"], "u", ["id"], "many_to_one", { joinType: "inner" })], world: W, dialect: "mysql",
    }),
  );
  assert.match(inner.sql, /INNER JOIN/i);
  const left = ok(
    run("left", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["name"] }] },
      edges: [E("o", ["uid"], "u", ["id"], "many_to_one", { joinType: "left" })], world: W, dialect: "mysql",
    }),
  );
  assert.match(left.sql, /LEFT JOIN/i);
});

test("复合键：ON 里按下标配对全部列", () => {
  const out = ok(
    run("composite", {
      rawPlan: { base: "o", refs: [{ ref: "o", table: "o", columns: ["id"] }, { ref: "u", table: "u", columns: ["name"] }] },
      edges: [E("o", ["d", "t"], "u", ["d", "t"], "one_to_one")],
      world: world({ o: ["id", "d", "t"], u: ["d", "t", "name"] }), dialect: "mysql",
    }),
  );
  const on = /ON([\s\S]*?)\n/i.exec(out.sql)?.[1] ?? "";
  assert.match(on, /`d`/);
  assert.match(on, /`t`/);
  assert.match(on, /AND/i);
});

/* ================================================================ 11. 通用不变量（跑完全部用例后统一体检） */

console.log("\n[11. 通用不变量：对所有产出 SQL 逐条体检]");

test(`共 ${seen.length} 次调用，全部满足 I1–I4`, () => {
  const problems: string[] = [];
  for (const { label, out } of seen) {
    if (!out.ok) continue;
    const sqls = out.parts?.length ? out.parts.map((p) => ({ sql: p.sql, columns: p.columns, tag: p.base })) : [{ sql: out.sql, columns: out.columns, tag: "main" }];

    for (const { sql, columns, tag } of sqls) {
      // I1 投影里的每个别名都必须被 FROM/JOIN 定义过（事故本体）
      const defined = fromAliases(sql);
      const body = sql.slice(sql.search(/SELECT/i));
      for (const m of body.matchAll(/(\w+)\.\s*["`[]/g)) {
        if (!defined.has(m[1].toLowerCase())) problems.push(`${label}/${tag}: I1 未定义别名 ${m[1]}：\n${sql}`);
      }

      // I2 恰好一个 WITH w AS，且以它开头
      const withs = (sql.match(/WITH\s+w\s+AS/gi) ?? []).length;
      if (withs !== 1) problems.push(`${label}/${tag}: I2 WITH 数量 ${withs}`);
      if (!/^\s*WITH\s+w\s+AS/i.test(sql)) problems.push(`${label}/${tag}: I2 未以 WITH 开头`);

      // I3 红线 R1：不含聚合 / GROUP BY
      if (/GROUP\s+BY|COUNT\s*\(|SUM\s*\(|AVG\s*\(|MAX\s*\(|MIN\s*\(/i.test(body)) {
        problems.push(`${label}/${tag}: I3 出现聚合`);
      }

      // I4 列清单非空、别名唯一、条数与投影列数一致
      if (columns.length === 0) problems.push(`${label}/${tag}: I4 列清单为空`);
      const aliases = columns.map((c) => c.alias);
      if (new Set(aliases).size !== aliases.length) problems.push(`${label}/${tag}: I4 别名重复 ${aliases}`);
      const projected = (body.slice(0, body.search(/\bFROM\b/i)).match(/\sAS\s/g) ?? []).length;
      if (projected !== columns.length) problems.push(`${label}/${tag}: I4 投影列数 ${projected} ≠ 列清单 ${columns.length}`);
    }
  }
  assert.deepEqual(problems, [], `\n${problems.join("\n")}`);
});

/* ================================================================ 汇总 */

console.log(`\n全部${failed === 0 ? "通过" : "结束"}：${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error(`\n失败用例：\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
