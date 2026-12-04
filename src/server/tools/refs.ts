/**
 * 结果表引用：`abi://<runId>` 的解析与改写（管线步骤 ②.5）
 *
 * ## 为什么在文本层做，而不走 AST
 *
 * `abi://run_abc` 在 `node-sql-parser` 里**不是合法标识符**（`:`、`//` 会被当成语法错误），
 * `run_cache."run_x"` 虽然能解析但没有任何位置信息（改写要的是原文下标）。
 * 所以这一步必须在 guard 之前、在**词法层**完成：把两种写法统一替换成
 * `run_cache."<runId>"`，之后整条 SQL 就是一条普通的 PG 查询，后续 ③④⑤⑥ 照常走。
 *
 * ## 为什么必须先于 guard
 *
 * `referencedTables()` 的正则会在 `:` 处截断，`FROM abi://run_x` 被读成表名 `abi`，
 * 于是 guard 报「引用了未授权的表：abi」。改写之后 guard 只会看到 `run_cache."run_x"`，
 * 而 `run_cache.` 前缀在 guard 里是**显式放行**的（放行前提：这里已经做过注册表校验）。
 *
 * ## 三种写法的解析都走同一个校验
 *
 *   `FROM abi://run_abc`                → runId = run_abc
 *   `FROM "run_abc"`                    → 仅在 workspace 模式下识别
 *   `FROM run_cache."run_abc"`          → 已经是内部形态，只做归属校验
 *
 * 设计文档：docs/multi-step-analysis-landing.md §3.1–3.3
 */
import { stripCode } from "@/server/policy/scope";

/** 结果表在 PG 里的 schema */
export const CACHE_SCHEMA = "run_cache";
/** runId 格式：run_ + 10 位 [0-9a-z]（与 newId 的产物长度一致） */
export const RUN_ID_RE = /^run_[0-9a-z]{10}$/;

/** 命中的引用 */
export type ResultRef = {
  /** 原始写法（原文片段，含引号） */
  raw: string;
  /** 解析出的 runId */
  runId: string;
  /** 引用形态：便于错误信息区分「模型写了 abi://」还是「写了内部表名」 */
  kind: "abi" | "quoted" | "internal";
  /** 在 SQL 中的起止（引用本身，不含别名） */
  start: number;
  end: number;
  /** 原引用带的别名（没有则为空串） */
  alias: string;
  /** 别名在原文里的起止（用于在需要时改写别名） */
  aliasStart: number;
  aliasEnd: number;
};

/**
 * 扫描 SQL 里的结果表引用。
 *
 * 只在 `FROM` / `JOIN` 之后识别 —— 结果表引用只能出现在这两个位置
 * （设计文档 §3.1：不支持作为函数参数）。字符串与注释由 `stripCode` 抹平，
 * 所以注释里的 `from abi://x` 不会被误认。
 */
export function scanResultRefs(sql: string, opts: { workspace: boolean }): ResultRef[] {
  /**
   * 两套视图，**下标一一对应**：
   *   - `code`：抹掉字符串/注释内容（用来判断「哪里是 FROM 区域」）
   *   - `sql`：原文（用来真正读取标识符 —— `stripCode` 连引号内容也会抹掉，
   *     直接用 code 去匹配 `"run_x"` 会永远匹配不到，实测踩过）
   */
  const code = stripCode(sql);
  const out: ResultRef[] = [];

  const ident = String.raw`"[^"]+"|[A-Za-z_][\w$]*`;
  /**
   * 三种形态。顺序即优先级：同一个位置上只取**最先命中**的那个，
   * 避免 `abi://run_x` 被裸写模式再匹配一次（那会导致同一引用被改写两遍）。
   */
  const patterns: { re: RegExp; kind: ResultRef["kind"] }[] = [
    { re: /\babi:\/\/(run_[0-9a-z]{10})\b/g, kind: "abi" },
    { re: new RegExp(String.raw`\brun_cache\s*\.\s*(${ident})`, "gi"), kind: "internal" },
  ];
  if (opts.workspace) {
    patterns.push({ re: /\b(run_[0-9a-z]{10})\b/g, kind: "quoted" });
  }

  /** 先找出所有「FROM / JOIN 之后」的区域，再在区域内匹配 */
  const fromRe = /\b(from|join)\b/gi;
  let fm: RegExpExecArray | null;
  while ((fm = fromRe.exec(code))) {
    const regionStart = fm.index + fm[0].length;
    // 区域到下一个子句关键字 / 右括号为止；**逗号不算结束**（`FROM a, b` 的逗号列表）
    const rest = code.slice(regionStart);
    const endM = /^[^)]*?(?=\b(?:where|group\s+by|having|order\s+by|limit|union|on|using|join|inner|left|right|full|cross)\b|\)|$)/i.exec(rest);
    const regionEnd = regionStart + (endM ? endM[0].length : rest.length);
    // 匹配用原文切片（下标与 code 一致），避免引号内容被抹掉
    const region = sql.slice(regionStart, regionEnd);

    /**
     * 收集本区域内所有候选命中，再按优先级保留：
     * 高优先级形态（abi:// / run_cache.）先记下它们覆盖的区间，
     * 低优先级的裸 run_xxx 若落在这些区间里就丢弃。
     */
    const hits: { start: number; end: number; runId: string; kind: ResultRef["kind"]; prio: number }[] = [];
    patterns.forEach(({ re, kind }, prio) => {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(region))) {
        const start = regionStart + m.index;
        const end = start + m[0].length;
        const runId = m[1].replace(/["`]/g, "");
        /**
         * runId 必须是 `run_` + 10 位 [0-9a-z]。
         * 宽松匹配（`run_\w+`）会把 schema 名 `run_cache` 当成 runId 吃掉 —— 实测踩过。
         */
        if (!RUN_ID_RE.test(runId)) continue;
        hits.push({ start, end, runId, kind, prio });
      }
    });
    const kept = hits.filter(
      (h) => !hits.some((o) => o !== h && o.prio < h.prio && h.start >= o.start && h.end <= o.end),
    );
    for (const h of kept.sort((a, b) => a.start - b.start)) {
      const { alias, aliasStart, aliasEnd } = readAlias(sql, h.end);
      out.push({ raw: sql.slice(h.start, h.end), runId: h.runId, kind: h.kind, start: h.start, end: h.end, alias, aliasStart, aliasEnd });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 读引用后面的别名（支持 `AS x` 与直接 `x`） */
function readAlias(sql: string, pos: number): { alias: string; aliasStart: number; aliasEnd: number } {
  const m = /^\s+(?:as\s+)?("[^"]+"|[A-Za-z_][\w$]*)/i.exec(sql.slice(pos));
  if (!m) return { alias: "", aliasStart: pos, aliasEnd: pos };
  const kw = m[1].toLowerCase();
  // 这些是子句关键字，不是别名
  if (/^(where|group|having|order|limit|union|on|using|join|inner|left|right|full|cross|offset|as)$/.test(kw)) {
    return { alias: "", aliasStart: pos, aliasEnd: pos };
  }
  const aliasRaw = m[1].replace(/"/g, "");
  const aliasStart = pos + m[0].length - m[1].length;
  return { alias: aliasRaw, aliasStart, aliasEnd: pos + m[0].length };
}

/** 结果表在 SQL 里的内部写法 */
export function cacheTableName(runId: string): string {
  return `${CACHE_SCHEMA}."${runId.replace(/"/g, '""')}"`;
}

/**
 * 把已解析的引用替换成内部表名。
 *
 * **没有别名时必须补一个**：`FROM abi://run_x` 换成 `FROM run_cache."run_x"` 后，
 * 外层如果写了 `run_x.col` 就会悬空（PG 的默认表名是 `run_x`，恰好相同——但只有
 * 引用没加引号时才成立，而 `run_cache."run_x"` 的隐式别名就是 `run_x`）。
 * 为了不依赖这个隐式规则，统一显式补 `AS "<runId>"`。
 *
 * 替换从后往前做，避免下标漂移。
 */
export function replaceResultRefs(sql: string, refs: ResultRef[]): string {
  let out = sql;
  for (const r of [...refs].sort((a, b) => b.start - a.start)) {
    const table = cacheTableName(r.runId);
    const aliasPart = r.alias ? ` ${quoteIfNeeded(r.alias)}` : ` AS "${r.runId}"`;
    out = out.slice(0, r.start) + table + aliasPart + out.slice(r.aliasEnd);
  }
  return out;
}

/** 别名是否需要加引号（reserved word 与特殊字符） */
function quoteIfNeeded(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/i.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

/* ================================================================ 语义护栏 */

/** 聚合函数（含窗口函数会隐式聚合的） */
const AGG_RE =
  /\b(sum|avg|count|min|max|any_value|stddev|stddev_pop|stddev_samp|variance|var_pop|var_samp|percentile_cont|percentile_disc|median|mode|group_concat|string_agg|array_agg|json_agg|jsonb_agg|bool_and|bool_or|every|groupArray|quantile|quantiles|uniq|uniqExact|topK|anyLast|argMax|argMin)\s*\(/i;

/** SQL 里是否含聚合函数（只看代码，不看字符串 / 注释） */
export function hasAggregate(sql: string): boolean {
  return AGG_RE.test(stripCode(sql));
}

/** SQL 里是否有 JOIN（含隐式逗号连接多表） */
export function hasJoin(sql: string): boolean {
  const code = stripCode(sql);
  return /\bjoin\b/i.test(code);
}

/**
 * 找出被脱敏列在 SQL 里的**危险用法**：出现在 JOIN ON / GROUP BY / ORDER BY / 聚合参数里。
 *
 * 为什么要拦：脱敏列的值全是 `'******'`，拿它做关联键会让不同行假装相等 →
 * 笛卡尔积式的假结果；拿它分组会把所有行并成一组。
 *
 * 实现故意「宽进严出」：只认**列名**出现，不做限定符解析（`a.secret` / `secret` 都算）。
 * 漏判的代价是错答案，误判的代价只是让模型换个写法——宁可误判。
 */
export function findMaskedMisuse(sql: string, maskedColumns: string[]): string | null {
  if (maskedColumns.length === 0) return null;
  const code = stripCode(sql);

  const regions: { label: string; text: string }[] = [];
  // JOIN … ON <expr>：从 ON 到下一个 JOIN/WHERE/GROUP/ORDER/LIMIT（不区分大小写）
  const onRe = /\bon\b([\s\S]*?)(?=\b(?:join|inner|left|right|full|cross|where|group\s+by|having|order\s+by|limit|union)\b|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = onRe.exec(code))) regions.push({ label: "JOIN ON", text: m[1] });
  // GROUP BY / ORDER BY 到下一个子句
  for (const k of ["group\\s+by", "order\\s+by"]) {
    const re = new RegExp(String.raw`\b${k}\b([\s\S]*?)(?=\b(?:group\s+by|order\s+by|having|limit|union|where|join)\b|$)`, "gi");
    while ((m = re.exec(code))) regions.push({ label: k.includes("group") ? "GROUP BY" : "ORDER BY", text: m[1] });
  }
  /**
   * 聚合函数的参数。
   * `AGG_RE` 的末尾已经带了 `\(`，所以下面不能再补一个 `(` ——
   * 直接把「左括号之后到右括号之前」当作参数区（跳过 m[2] 里的括号本身）。
   */
  const aggRe = new RegExp(AGG_RE.source + String.raw`([^)]*)\)`, "gi");
  // 捕获组 1 是函数名、组 2 才是参数
  while ((m = aggRe.exec(code))) regions.push({ label: "聚合函数参数", text: m[2] || "" });

  for (const col of maskedColumns) {
    const colRe = new RegExp(String.raw`(?<![\w$])"?(?:[\w]+"\s*\.\s*")?"?${escapeRe(col)}"?(?![\w$])`, "i");
    for (const r of regions) {
      if (colRe.test(r.text)) return `${col}（出现在 ${r.label}）`;
    }
  }
  return null;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 把 workspace 模式下的 `SELECT *` 展开成显式列清单。
 *
 * 结果表里有 `_abi_user` 租户列：`SELECT *` 会把它吐给模型，既暴露内部结构，
 * 也让返回的列与 `columns[]` 对不上。这里只处理**没有 JOIN 的简单形态**
 * （`SELECT * FROM run_cache."x"` 的几种写法）—— 复杂形态交给模型的 SQL 自己写，
 * 我们只在它写了 `*` 且能安全展开时帮忙。
 */
export function expandSelectStar(sql: string, tableToColumns: Map<string, string[]>): string {
  // 用代码视图判断结构（跳过字符串/注释），但下标回原文 —— 两套视图长度一致
  const code = stripCode(sql);
  const m = /^\s*select\s+\*\s+from\s+(run_cache\s*\.\s*"[^"]+")/i.exec(code);
  if (!m) return sql;
  // 只处理单表形态：出现 JOIN 时不展开（列可能来自多表，猜错就是错列）
  if (/\bjoin\b/i.test(code)) return sql;
  /**
   * 从**原文**取表名：`code` 里引号内容已被抹成空格，只能确认「这里有个 run_cache.x」。
   */
  const fromAt = sql.toLowerCase().indexOf("from");
  const tail = sql.slice(fromAt);
  const tableM = /^from\s+run_cache\s*\.\s*"([^"]+)"/i.exec(tail);
  if (!tableM) return sql;
  const rid = tableM[1]!;
  const cols = tableToColumns.get(rid);
  if (!cols || cols.length === 0) return sql;

  const starAt = code.toLowerCase().indexOf("*", code.toLowerCase().indexOf("select"));
  if (starAt < 0 || starAt > fromAt) return sql;
  const colList = cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
  return sql.slice(0, starAt) + colList + sql.slice(starAt + 1);
}
