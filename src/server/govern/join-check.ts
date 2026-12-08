/**
 * SQL 关联校验 · JOIN 是否在治理关系内
 *
 * 把「这条 SQL 里的 JOIN 是否与治理配置的关联一致」作为 `execute_sql` 的 **warning** 下发。
 *
 * ## 为什么是 warning 而不是拦截
 *
 * 治理关系的覆盖率永远不是 100%（视图、跨库、临时 UNION、合理的业务特例）。硬拦截会把正常
 * 查询打死；而作为 warning，模型每次写 SQL 都能看到差异，覆盖「模型根本没问过路径」的那条路
 * —— 这正是 check_join_path（只在你主动来问时生效）的盲区。
 *
 * ## 三条判定纪律
 *
 * 1. **规范化后再比较**：连接列解析到真实表名（去掉别名）、忽略左右顺序、忽略大小写、
 *    复合键忽略列顺序。否则会产生大量误报，而模型学会的第一件事就是忽略 warning。
 * 2. **只陈述差异，不判对错**：措辞统一用「不同于治理配置」，由模型结合问题判断。
 * 3. **同一个偏离只报一次**：一条 SQL 里相同的偏离合并成一条，避免淹没上下文。
 *
 * ## 观测价值
 *
 * 「配置才是对的」是 untested assumption。同一类偏离被反复触发、而用户反馈结果正确时，
 * 往往说明治理配置缺失。这类事件经 `audit()` 落库（action=`join_rule_deviation`），反哺治理。
 */
import { db } from "@/server/db";
import { objects, semanticRelations } from "@/server/db/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import { parseCols } from "@/server/govern/relation-cols";
import { scanFromTables, cteNames } from "@/server/policy/scope";
import { parseSql } from "@/server/sql/ast";
import type { Dialect } from "@/server/connectors";

/** 一条 JOIN 校验结论 */
export type JoinCheck = {
  /** 参与 JOIN 的两张表（物理表名） */
  left: string;
  right: string;
  /**
   * - governed       ：治理关系覆盖了这对表，且 SQL 的连接键与之吻合
   * - key_mismatch   ：有治理关系，但 SQL 用的连接键与配置不同
   * - multi_edge     ：这对表之间有多条治理关系，SQL 的连接键对应其中一条（不算偏离）
   * - indirect       ：没有直接关联，但治理图里能经中转表连上（中转表不在本 SQL 里）
   * - ungoverned     ：两表之间完全没有治理关联路径
   */
  status: "governed" | "multi_edge" | "key_mismatch" | "indirect" | "ungoverned";
  /** SQL 里实际使用的连接键（已规范化：真实表名 + 列名，左侧表的在前） */
  sqlKeys: string[];
  /** 治理配置的连接键（多跳时按路径逐跳展开） */
  governedKeys: string[];
  /** 是否经中转表（多跳）才连上 */
  via?: string[];
  /** grows_rows：该 JOIN 方向会放大行数（仅对 ungoverned/multi_edge 的路径结论给出） */
  growsRows?: boolean;
};

export type JoinCheckResult = {
  checks: JoinCheck[];
  /** 去重后的 warning 文案（这一条 SQL 的偏离逐条列在这里） */
  warnings: string[];
};

/**
 * 工作区里有中间结果翻译不出物理表时的提示。
 *
 * 必须明说「没有校验」而不是静默返回空 warnings——空 warnings 会被理解成通过。
 * 触发场景：中间结果为老数据（升级前产生，没有 source_tables），或结果表已过期。
 */
function unresolvedWarning(raws: string[]): string {
  const names = [...new Set(raws)].slice(0, 3).join("、");
  return (
    `有 ${raws.length} 个中间结果（${names}${raws.length > 3 ? " 等" : ""}）查不到来源表，` +
    `它们参与的 JOIN **未做治理校验**。若要校验，请重新从物理数据源执行一次以生成带血统的结果。`
  );
}

/** 规范化「表.列」：去引号、小写 */
function norm(name: string): string {
  return name.replace(/["`\[\]]/g, "").trim().toLowerCase();
}

/**
 * 表引用 → 「表名的小写形式」（去 schema、去引号）。
 * 返回的是**表名**而不是 objectId：它要出现在给模型看的 warning 里，id 对模型没有意义。
 * 不是目录里的表（CTE / 子查询别名）返回 null。
 */
function resolveTable(raw: string, byName: Map<string, string>): string | null {
  const n = norm(raw);
  /** ① 整串命中：SQL 里写了 `ds_id.table` 这种限定名（跨库场景的写法） */
  if (byName.has(n)) {
    const v = byName.get(n)!;
    // 限定名条目直接返回自身；裸名条目返回它映射到的节点
    return v;
  }
  /** ② 退化为最后一段：同库场景的裸表名（含 schema 前缀时取表名） */
  const bare = n.split(".").pop() ?? "";
  return byName.has(bare) ? byName.get(bare)! : null;
}

/**
 * 把复合键规范化成「与顺序无关的集合」：
 *   左表列 → 右表列 的配对按 (左列, 右列) 排序后拼串。
 * 另外保证左表在前（忽略 a.x=b.y 与 b.y=a.x 的写法差异）。
 */
function canonKeyPairs(pairs: [string, string][]): string {
  return [...pairs]
    .map(([a, b]) => `${a}=${b}`)
    .sort()
    .join("&");
}

/**
 * 从 SQL 的 ON 子句里抠出「a.col = b.col」形式的等值连接。
 *
 * 只认最朴素的相等连接：函数、表达式、常量一律不收（宁可不判，也不误报）。
 * @param aliasToTable 别名/表名（小写）→ 物理表名
 */
export function extractOnKeys(sql: string, aliasToTable: Map<string, string>): [string, string][] {
  const out: [string, string][] = [];
  const code = stripStringsAndComments(sql);
  // 只要 ON / USING 之后、到下一个子句之前的片段（粗切即可：后续用严格的正则提取）
  const eq = /(?<![\w.])("?[A-Za-z_][\w$]*"?)\s*\.\s*("?[A-Za-z_][\w$]*"?)\s*=\s*("?[A-Za-z_][\w$]*"?)\s*\.\s*("?[A-Za-z_][\w$]*"?)(?![\w.])/g;
  let m: RegExpExecArray | null;
  while ((m = eq.exec(code))) {
    const lt = aliasToTable.get(norm(m[1]));
    const rt = aliasToTable.get(norm(m[3]));
    // 两侧都必须是本 SQL 里出现的表，才可能是连接键（否则是普通条件）
    if (!lt || !rt || lt === rt) continue;
    out.push([`${lt}.${norm(m[2])}`, `${rt}.${norm(m[4])}`]);
  }
  return out;
}

/** 把字符串、注释替换成等长空白（保持下标不变），避免把字符串里的 = 当成连接 */
function stripStringsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") {
          j++;
          break;
        } else j++;
      }
      out += " ".repeat(j - i);
      i = j;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const e = sql.indexOf("\n", i);
      const end = e === -1 ? sql.length : e;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const e = sql.indexOf("*/", i + 2);
      const end = e === -1 ? sql.length : e + 2;
      out += " ".repeat(end - i);
      i = end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/* ---------------------------------------------------------------- 治理图 */

type GovEdge = {
  id: string;
  /** 表名（小写） */
  leftId: string;
  rightId: string;
  /** 左表列 ↔ 右表列 */
  pairs: [string, string][];
  cardinality: string;
};

/**
 * 治理关联图。**所有结点一律用「表名小写」做键**（不用 objectId）：
 * 图最终要落到给模型看的 warning 文案里，表名对它才有意义，也避免了两个键空间来回转换的错。
 */
export type JoinGovernance = {
  /** 表名（小写）→ 是否存在（用于判断 SQL 里的引用是不是一张真表） */
  /** 可解析的表名（限定名 + 裸名）→ 节点名 */
  byName: Map<string, string>;
  adj: Map<string, { edge: GovEdge; otherId: string }[]>;
  /**
   * 可选的**表名预解析**：把 SQL 里的原始引用翻译成一个或多个治理表名。
   *
   * 用于工作区模式：那里的 SQL 只出现 `run_cache.<runId>`，而 `byName` / `adj` 里
   * 只有物理表名。没有这层映射，工作区里的 JOIN 既不会报警也不会被记录——
   * 是「静默跳过」而不是「校验通过」，模型会误以为安全。
   *
   * 返回数组是因为一个中间结果可能由多张表算出来（血统是集合）；
   * 这种情况下该引用与其余表**逐一**成立候选对，交给上层按治理边过滤。
   * 返回空数组 = 这个引用不参与治理校验（例如它来自一个没有血统的老结果）。
   */
  resolve?: (raw: string) => string[];
};

/** 载入某数据源的全部启用关联（只含未删除的表） */
export async function loadJoinGovernance(datasourceId: string): Promise<JoinGovernance> {
  return loadGovernanceForDatasources([datasourceId]);
}

/**
 * 载入**一组**数据源的关联图，并提供一个把「工作区中间结果」翻译成物理表的 `resolve`。
 *
 * 用于工作区模式：那里的 SQL 只出现 `run_cache.<runId>`。`runIdToTables` 由调用方
 * 从 `query_runs.source_tables`（血统）构造——血统是集合，所以一个 runId 可能对应多张表。
 *
 * 关联边仍然按数据源只取**该数据源内部**的（`semantic_relations.datasource_id`）；
 * 跨库关联尚未建模，等第 1 层（跨库关联配置）落地后这里再扩展。
 */
export async function loadWorkspaceJoinGovernance(
  datasourceIds: string[],
  runIdToTables: Map<string, string[]>,
): Promise<JoinGovernance> {
  const gov = await loadGovernanceForDatasources(datasourceIds);
  gov.resolve = (raw: string) => {
    /** SQL 里可能写成 `run_x` 或 `run_cache."run_x"`，统一取最后一段 */
    const bare = norm(raw).split(".").pop() ?? "";
    return runIdToTables.get(bare) ?? [];
  };
  return gov;
}

/** 按一组数据源建关联图（`loadJoinGovernance` 与工作区版本共用） */
async function loadGovernanceForDatasources(datasourceIds: string[]): Promise<JoinGovernance> {
  if (datasourceIds.length === 0) return { byName: new Map(), adj: new Map() };
  const [objs, rels] = await Promise.all([
    db.select().from(objects).where(and(inArray(objects.datasourceId, datasourceIds), eq(objects.missing, 0))),
    db
      .select()
      .from(semanticRelations)
      .where(
        and(
          or(
            inArray(semanticRelations.leftDatasourceId, datasourceIds),
            inArray(semanticRelations.rightDatasourceId, datasourceIds),
          ),
          eq(semanticRelations.enabled, 1),
        ),
      ),
  ]);
  /**
   * 节点命名：**多库场景用「库.表」限定名**，单库场景保持裸表名。
   *
   * 为什么区分：`byName` / `adj` 都以表名为键。若两个库都有 `orders`，
   * 裸名会把它们合并成同一个节点——跨库边 A.orders ↔ B.orders 会被当成自关联
   * 直接跳过，无关的边也可能张冠李戴。
   *
   * 只在**确实涉及多个数据源**时才加前缀：同库场景 SQL 写裸表名，
   * 加前缀会让 `keysBetween` 的前缀匹配全部失效。
   */
  const qualified = new Set(objs.map((o) => o.datasourceId)).size > 1;
  const nodeName = (o: { datasourceId: string; name: string }) =>
    qualified ? `${o.datasourceId}.${o.name.toLowerCase()}` : o.name.toLowerCase();
  const idToName = new Map(objs.map((o) => [o.id, nodeName(o)]));
  /**
   * 可解析的节点名 → 节点名（值就是节点名本身）。
   *
   * 同时登记**限定名**与**裸名**：多库时裸名可能对应多个节点，
   * 只保留第一个作为兜底（真正精确的解析走限定名，见 `resolveTable`）。
   */
  const byName = new Map<string, string>();
  for (const o of objs) {
    const full = nodeName(o);
    byName.set(full, full);
    if (!byName.has(o.name.toLowerCase())) byName.set(o.name.toLowerCase(), full);
  }
  const adj = new Map<string, { edge: GovEdge; otherId: string }[]>();
  const link = (a: string, b: string, e: GovEdge) => {
    const list = adj.get(a) ?? [];
    list.push({ edge: e, otherId: b });
    adj.set(a, list);
  };
  for (const r of rels) {
    const left = idToName.get(r.leftTableId);
    const right = idToName.get(r.rightTableId);
    // 判「同一张表」而非「同名」：多库模式下 A.orders ↔ B.orders 是合法的跨库边
    if (!left || !right || r.leftTableId === r.rightTableId) continue;
    const leftCols = parseCols(r.leftColumn);
    const rightCols = parseCols(r.rightColumn);
    const edge: GovEdge = {
      id: r.id,
      leftId: left,
      rightId: right,
      pairs: leftCols.map((c, i) => [c.toLowerCase(), (rightCols[i] ?? "").toLowerCase()] as [string, string]),
      cardinality: r.cardinality,
    };
    link(left, right, edge);
    link(right, left, edge);
  }
  return { byName, adj };
}

/** 单跳：这对表之间的全部治理边 */
function directEdges(gov: JoinGovernance, a: string, b: string): { edge: GovEdge; aIsLeft: boolean }[] {
  return (gov.adj.get(a) ?? [])
    .filter((x) => x.otherId === b)
    .map((x) => ({ edge: x.edge, aIsLeft: x.edge.leftId === a }));
}

/**
 * 多跳：找 a → b 的最短路径（最多 3 跳）。
 * 注意只用于「这对表在治理图里能不能连上」，不替代 JOIN 排序。
 */
function pathEdges(gov: JoinGovernance, a: string, b: string, maxHops = 3): { edges: GovEdge[]; nodes: string[] } | null {
  const seen = new Set<string>([a]);
  let frontier: { id: string; edges: GovEdge[]; nodes: string[] }[] = [{ id: a, edges: [], nodes: [a] }];
  for (let depth = 0; depth < maxHops && frontier.length > 0; depth++) {
    const next: { id: string; edges: GovEdge[]; nodes: string[] }[] = [];
    for (const node of frontier) {
      for (const { edge, otherId } of gov.adj.get(node.id) ?? []) {
        const walked = { id: otherId, edges: [...node.edges, edge], nodes: [...node.nodes, otherId] };
        if (otherId === b) return { edges: walked.edges, nodes: walked.nodes };
        if (seen.has(otherId)) continue;
        seen.add(otherId);
        next.push(walked);
      }
    }
    frontier = next;
  }
  return null;
}

/** 把某段路径的键展开成「表.列 = 表.列」字符串（用于展示） */
function renderEdgeKeys(edge: GovEdge): string[] {
  const l = edge.leftId;
  const r = edge.rightId;
  return edge.pairs.map(([a, b]) => `${l}.${a} = ${r}.${b}`);
}

/* ---------------------------------------------------------------- 主逻辑 */

/**
 * 校验一条 SQL 里的 JOIN 是否落在治理关系内。
 *
 * 只看 SQL 里**真正成对出现**的表（FROM a JOIN b），不做全图遍历。
 * @param sql 已经过 schema 限定 / 派生字段展开的 SQL（表名最干净）
 */
export function checkJoins(sql: string, gov: JoinGovernance, dialect: Dialect = "postgres"): JoinCheckResult {
  /**
   * 优先用 AST 拿表引用：它能确定性地区分「CTE 名」与「同名物理表」，也能认出子查询里的表。
   * 解析失败（ClickHouse / 罕见语法）回退到 `scanFromTables` 正则路径 —— 与闸门的策略一致。
   */
  const ast = parseSql(sql, dialect);
  const refs: { raw: string; alias: string }[] = ast
    ? ast.tables.filter((t) => !ast.ctes.has(t.table.toLowerCase())).map((t) => ({ raw: t.table, alias: t.alias }))
    : scanFromTables(sql).map((r) => ({ raw: r.raw, alias: r.alias }));

  if (refs.length < 2) return { checks: [], warnings: [] };

  const ctes = ast ? ast.ctes : cteNames(sql);
  /** 别名（小写）→ 物理表名（小写）；CTE 与未知引用不参与 */
  const aliasToTable = new Map<string, string>();
  /** 本 SQL 里出现的物理表（去重，保持出现顺序） */
  const present: string[] = [];
  /** 有引用但翻译不出治理表的（工作区里血统缺失的中间结果），用于给出诚实提示 */
  const unresolved: string[] = [];
  for (const r of refs) {
    const alias = norm(r.alias);
    if (ctes.has(alias)) continue;

    /**
     * 一个引用可能对应**多张**治理表（工作区里一个中间结果由多张表算出）。
     *
     * 键提取靠「别名 → 表名」的单值映射（见 `keysBetween` 用 `${a}.` 前缀匹配），
     * 所以只能给别名绑一个代表——取血统里的第一张。其余表仍然进 `present`：
     * 它们确实参与了这次计算，不能因为映射是单值就把它们从校验里漏掉。
     *
     * 代表绑错了会怎样：该对的 `sqlKeys` 可能取不到（→ 按「未写键」处理，不误报），
     * 不至于伪造出一个「键一致」的结论。这是保守方向，符合「宁可少报不可谎报」。
     */
    const tables = gov.resolve ? gov.resolve(r.raw) : [];
    const resolved = tables.length > 0 ? tables : (() => {
      const t = resolveTable(r.raw, gov.byName);
      return t ? [t] : [];
    })();

    if (resolved.length === 0) {
      // 工作区模式下这里的 raw 是 runId：记下来，最后给一条「未参与校验」的提示
      if (gov.resolve) unresolved.push(r.raw);
      continue;
    }
    const [primary, ...rest] = resolved;
    aliasToTable.set(alias, primary);
    // 没写别名时，表名本身也是可用的引用名
    if (!aliasToTable.has(norm(r.raw))) aliasToTable.set(norm(r.raw), primary);
    for (const t of [primary, ...rest]) if (!present.includes(t)) present.push(t);
  }
  if (present.length < 2) {
    return {
      checks: [],
      warnings: unresolved.length > 0 ? [unresolvedWarning(unresolved)] : [],
    };
  }

  const onKeys = extractOnKeys(sql, aliasToTable);
  const checks: JoinCheck[] = [];

  for (let i = 0; i < present.length; i++) {
    for (let j = i + 1; j < present.length; j++) {
      const a = present[i];
      const b = present[j];
      const sqlKeys = keysBetween(onKeys, a, b);
      const directs = directEdges(gov, a, b);

      if (directs.length > 0) {
        // 单跳：判断 SQL 的键是否命中其中某一条治理边
        const matched = directs.filter((d) => {
          const govPairs = canonGovPairs(d.edge, d.aIsLeft);
          return sqlKeys.length === 0 || canonKeyPairs(toOrderedPairs(sqlKeys, a)) === govPairs;
        });
        if (sqlKeys.length === 0 || matched.length > 0) {
          checks.push({
            left: a,
            right: b,
            status: directs.length > 1 && matched.length > 0 ? "multi_edge" : "governed",
            sqlKeys,
            governedKeys: directs.flatMap((d) => renderEdgeKeys(d.edge)),
          });
        } else {
          checks.push({
            left: a,
            right: b,
            status: "key_mismatch",
            sqlKeys,
            governedKeys: directs.flatMap((d) => renderEdgeKeys(d.edge)),
          });
        }
        continue;
      }

      // 多跳：两表在治理图里能连上，但**中转表不在本 SQL 里** —— 说明它们是各自单独 JOIN 的
      const path = pathEdges(gov, a, b);
      if (path) {
        // nodes = [a, 中转1, 中转2, …, b]；只看中间那几段
        const via = path.nodes.slice(1, -1);
        checks.push({
          left: a,
          right: b,
          status: "indirect",
          sqlKeys,
          governedKeys: path.edges.flatMap((e) => renderEdgeKeys(e)),
          via,
        });
        continue;
      }

      checks.push({ left: a, right: b, status: "ungoverned", sqlKeys, governedKeys: [] });
    }
  }

  return { checks, warnings: warningsOf(checks) };
}

/** 取出属于 (a,b) 这一对的 SQL 连接键，统一成「左表在前」的顺序 */
function keysBetween(onKeys: [string, string][], a: string, b: string): string[] {
  return onKeys
    .filter(([x, y]) => (x.startsWith(`${a}.`) && y.startsWith(`${b}.`)) || (x.startsWith(`${b}.`) && y.startsWith(`${a}.`)))
    .map(([x, y]) => (x.startsWith(`${a}.`) ? `${x} = ${y}` : `${y} = ${x}`));
}

/** SQL 键 → 有序配对（左表列在前） */
function toOrderedPairs(sqlKeys: string[], _a: string): [string, string][] {
  return sqlKeys.map((k) => {
    const [l, r] = k.split(" = ").map((s) => s.trim()) as [string, string];
    /**
     * 取**最后一段**作为列名，不能用 `split(".")[1]`：
     * 多库场景的节点名是「库.表」（`ds_x.fact_orders`），
     * 拼出来的键是 `ds_x.fact_orders.order_id`，索引 1 拿到的是表名而不是列名，
     * 于是正确键也会被判成 `key_mismatch`。
     */
    const col = (s: string) => {
      const parts = s.split(".");
      return parts[parts.length - 1] ?? s;
    };
    return [col(l), col(r)];
  });
}

/** 治理边的键，统一成「左表在前」并规范化 */
function canonGovPairs(edge: GovEdge, aIsLeft: boolean): string {
  const pairs: [string, string][] = edge.pairs.map(([l, r]) => (aIsLeft ? [l, r] : [r, l]));
  return canonKeyPairs(pairs);
}

/** 生成去重后的 warning：同一对表、同一类偏离只出现一次 */
function warningsOf(checks: JoinCheck[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of checks) {
    if (c.status === "governed") continue;
    const key = `${c.left}|${c.right}|${c.status}|${c.sqlKeys.join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (c.status === "key_mismatch") {
      out.push(
        `JOIN ${c.left} ↔ ${c.right} 的连接键（${c.sqlKeys.join(" AND ")}）不同于治理配置（${c.governedKeys.join(" | ")}）`,
      );
    } else if (c.status === "indirect" && c.via && c.via.length > 0) {
      out.push(
        `JOIN ${c.left} ↔ ${c.right} 没有直接治理关联，治理图里只能经 ${c.via.join(" → ")} 中转（${c.governedKeys.join("；")}）`,
      );
    } else {
      out.push(`JOIN ${c.left} ↔ ${c.right} 在治理关系里没有对应的关联，这条 JOIN 的口径未经治理校验`);
    }
  }
  return out;
}
