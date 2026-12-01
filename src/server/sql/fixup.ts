/**
 * SQL 标识符修复：给内部含非 ASCII 字符的标识符加引号。
 *
 * 背景：ClickHouse / MySQL 的标识符不允许直接写中文，必须加引号：
 *   SELECT info_time AS 时点      -- ✗ Syntax error: Unrecognized token
 *   SELECT info_time AS `时点`    -- ✓
 * 而提示词要求模型「列别名使用中文」，模型经常忘记加引号，导致每次都在执行阶段报错。
 *
 * 为什么是词法层而不是语法解析器：
 *   我们只需要「把裸标识符识别出来并加引号」，不需要理解 FROM/GROUP BY/JOIN 的语义。
 *   引入完整 SQL parser 代价大、还要跟四家方言一致；而这个问题本质是词法问题：
 *   连续的中文字符（不是字符串、不是注释、不是已有引号内容）就是一个裸标识符。
 *
 * 安全性：只做「加引号」，不改动任何值、不重写语义，字符串字面量与注释原样保留。
 */

/**
 * 各方言的标识符引号。
 *
 * 修复（设计文档 §4.2 S2）：旧实现对**所有方言**都返回反引号。
 * ClickHouse / MySQL 接受反引号，但 PostgreSQL / SQLite 把反引号当语法错误：
 *   SELECT info_time AS `时点`   -- ✗ PG: syntax error at or near "`"
 *   SELECT info_time AS "时点"   -- ✓
 * 模型给中文别名加引号时经常统一写反引号，这里按方言纠正。
 */
function quoteFor(dialect: string): [string, string] {
  return dialect === "mysql" ? ["`", "`"] : ['"', '"'];
}

/** 是否是「需要加引号」的字符：非 ASCII（中文、全角等） */
function needsQuote(ch: string): boolean {
  return ch.charCodeAt(0) > 0x7f;
}

type Segment = { text: string; kind: "code" | "string" | "quoted" | "comment" };

/**
 * 把 SQL 切成「代码 / 字符串 / 已引号标识符 / 注释」四类片段，
 * 只在 code 片段里做替换，避免误伤字符串里的中文。
 */
function segment(sql: string): Segment[] {
  const out: Segment[] = [];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) out.push({ text: buf, kind: "code" });
    buf = "";
  };
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // 单引号字符串（'' 转义）
    if (ch === "'") {
      flush();
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") { j++; break; }
        else j++;
      }
      out.push({ text: sql.slice(i, j), kind: "string" });
      i = j;
      continue;
    }
    // 已加引号的标识符：`...` 或 "..."
    if (ch === "`" || ch === '"') {
      flush();
      const q = ch;
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === q && sql[j + 1] === q) j += 2;
        else if (sql[j] === q) { j++; break; }
        else j++;
      }
      out.push({ text: sql.slice(i, j), kind: "quoted" });
      i = j;
      continue;
    }
    // 注释
    if (ch === "-" && next === "-") {
      flush();
      const e = sql.indexOf("\n", i);
      const end = e === -1 ? sql.length : e;
      out.push({ text: sql.slice(i, end), kind: "comment" });
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      flush();
      const e = sql.indexOf("*/", i + 2);
      const end = e === -1 ? sql.length : e + 2;
      out.push({ text: sql.slice(i, end), kind: "comment" });
      i = end;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/**
 * 给裸的中文标识符加引号。
 *
 * 处理两类情况：
 *   1. AS 别名：  `AS 时点`        → `AS \`时点\``
 *   2. 裸列引用：  `AS 平均风速` / 未起别名时的中文列名
 *
 * 不处理的情况（保持原样）：
 *   - 字符串 '中文'
 *   - 已加引号的 `中文` / "中文"
 *   - 注释里的中文
 */
export function fixChineseIdentifiers(sql: string, dialect = "clickhouse"): { sql: string; fixed: string[] } {
  const [open, close] = quoteFor(dialect);
  const fixed: string[] = [];

  const out = segment(sql).map((seg) => {
    if (seg.kind !== "code") return seg.text;

    let code = seg.text;
    // 连续的非 ASCII 字符（可带数字/下划线）视作一个裸标识符
    // 例：AS 平均风速  →  AS `平均风速`
    code = code.replace(/(?<![\w`"\u4e00-\u9fff])([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef][\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\w]*)/g, (m) => {
      // 已经在引号里或字符串里不会走到这里（已被 segment 拆走）
      if (m.startsWith(open) || m.startsWith('"')) return m;
      fixed.push(m);
      return `${open}${m}${close}`;
    });
    return code;
  });

  return { sql: out.join(""), fixed };
}

/** 只修 AS 后面的中文别名，范围更窄、更保守（用于不想动列引用的场景） */
export function fixAsAliases(sql: string, dialect = "clickhouse"): { sql: string; fixed: string[] } {
  const [open, close] = quoteFor(dialect);
  const fixed: string[] = [];
  const out = segment(sql).map((seg) => {
    if (seg.kind !== "code") return seg.text;
    return seg.text.replace(/\bAS\s+([\u4e00-\u9fff][\u4e00-\u9fff\w]*)/gi, (_m, name: string) => {
      fixed.push(name);
      return `AS ${open}${name}${close}`;
    });
  });
  return { sql: out.join(""), fixed };
}
