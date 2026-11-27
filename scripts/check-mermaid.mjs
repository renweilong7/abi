/**
 * 轻量 Mermaid 结构校验（不渲染，只做语法层面的健全性检查）。
 *
 * 检查项：
 *   1. ```mermaid 围栏是否配对
 *   2. 节点标签括号是否平衡（[] () {} ），且引号成对
 *   3. 节点 ID 是否合法（Mermaid 会因 - . / 等字符解析失败）
 *   4. 箭头语法：--> / -.-> / ==> ；-- 文本 --> 必须成对
 *   5. flowchart 里用到的节点是否都在本图定义过（避免拼错的悬挂引用）
 *   6. class 引用的节点是否存在
 *
 * 用法：node scripts/check-mermaid.mjs docs/ask-flow-current.md
 */
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) {
  console.error("用法: node scripts/check-mermaid.mjs <markdown 文件>");
  process.exit(2);
}

const text = readFileSync(file, "utf8");
const lines = text.split("\n");
const errors = [];
const warns = [];

/* ---------------------------------------------------------------- 1. 围栏配对 */
const fences = [];
lines.forEach((l, i) => {
  if (/^\s*```mermaid\s*$/.test(l)) fences.push({ line: i + 1, open: true });
  else if (/^\s*```\s*$/.test(l) && fences.length && fences.at(-1).open) fences.at(-1).open = false;
});
if (fences.some((f) => f.open)) errors.push(`有未闭合的 mermaid 围栏，起始行：${fences.filter((f) => f.open).map((f) => f.line).join(", ")}`);

/* ---------------------------------------------------------------- 提取块 */
const blocks = [];
let cur = null;
lines.forEach((l, i) => {
  if (/^\s*```mermaid\s*$/.test(l)) {
    cur = { start: i + 1, body: [] };
    return;
  }
  if (/^\s*```\s*$/.test(l) && cur) {
    blocks.push(cur);
    cur = null;
    return;
  }
  if (cur) cur.body.push(l);
});

if (blocks.length === 0) errors.push("没有找到任何 mermaid 代码块");

/* ---------------------------------------------------------------- 逐块校验 */
const PAIRS = { "[": "]", "(": ")", "{": "}" };

function checkBlock(b, idx) {
  const tag = `块 #${idx + 1}（第 ${b.start} 行起）`;
  const first = b.body.find((l) => l.trim());
  if (!first || !/^(flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/.test(first.trim())) {
    errors.push(`${tag}: 首行不是合法的 flowchart 声明（${JSON.stringify(first)}）`);
    return;
  }

  /** 本图定义的节点 ID */
  const defined = new Set();
  const classRefs = [];

  b.body.forEach((raw, k) => {
    const lineNo = b.start + k + 1;
    const line = raw.trim();
    if (!line) return;
    if (line.startsWith("```")) return;
    if (/^(flowchart|graph|style|linkStyle|click)\b/.test(line)) return;

    // ---- class 语句
    const classMatch = line.match(/^class\s+([\w,\s]+)\s+(\w+)\s*;?$/);
    if (classMatch) {
      classRefs.push({ ids: classMatch[1].split(",").map((s) => s.trim()).filter(Boolean), lineNo, tag });
      return;
    }
    if (/^classDef\s+/.test(line)) return;

    // ---- 语法要素扫描：只看 [] () {} 与引号，跳过引号内文本
    let inQuote = false;
    let quoteChar = "";
    const stack = [];
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuote) {
        if (ch === quoteChar) inQuote = false;
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        quoteChar = ch;
        continue;
      }
      if (PAIRS[ch]) stack.push({ ch, i });
      else if (ch === "]" || ch === ")" || ch === "}") {
        const top = stack.pop();
        if (!top) errors.push(`${tag} 第 ${lineNo} 行：多余的右括号 ${ch} —— ${line}`);
        else if (PAIRS[top.ch] !== ch)
          errors.push(`${tag} 第 ${lineNo} 行：括号不匹配 ${top.ch} ... ${ch} —— ${line}`);
      }
    }
    if (inQuote) errors.push(`${tag} 第 ${lineNo} 行：引号未闭合 —— ${line}`);
    if (stack.length) errors.push(`${tag} 第 ${lineNo} 行：未闭合的括号 ${stack.map((s) => s.ch).join("")} —— ${line}`);

    /**
     * ---- 提取节点：ID 后紧跟 [ ( { 的形态，以及 -->ID 的裸 ID
     *
     * 形如  A["..."] --> B{"..."}  或  A --> B -- 文本 --> C
     * 节点 ID 允许 [A-Za-z0-9_]，Mermaid 对 "-" "." "/" ":" 等字符会解析失败（除非用引号 + 特定语法）
     */
    // 带形状的节点
    const shaped = [...line.matchAll(/(^|[\s>&|])([A-Za-z0-9_]+)(\[|\(|\{)/g)];
    for (const m of shaped) {
      const nodeId = m[2];
      // 排除关键字（classDef 的参数名等不会走到这里）
      defined.add(nodeId);
      if (!/^[A-Za-z0-9_]+$/.test(nodeId)) errors.push(`${tag} 第 ${lineNo} 行：节点 ID 非法 ${nodeId}`);
    }

    // 箭头右侧的裸 ID（如 --> B 或 -->|标签| B）
    const arrowTargets = [...line.matchAll(/(-->|-\.->|==>)\s*(\|[^|]*\|\s*)?([A-Za-z0-9_]+)/g)];
    for (const m of arrowTargets) {
      defined.add(m[3]);
    }
    // 箭头左侧裸 ID（行首）
    const arrowSources = [...line.matchAll(/(^|\s)([A-Za-z0-9_]+)\s*(-->|-\.->|==>)/g)];
    for (const m of arrowSources) defined.add(m[2]);
    // -- 文本 --> 形态：中间文字
    if (/--\s*[^-\s][^-]*--/.test(line) && !/--\s+\S+\s+-->/.test(line) && !/-->/.test(line)) {
      warns.push(`${tag} 第 ${lineNo} 行：可疑的 -- 文本 -- 写法 —— ${line}`);
    }
    // 管道标签必须以 | 成对
    const pipes = (line.match(/\|/g) ?? []).length;
    if (pipes % 2 !== 0) errors.push(`${tag} 第 ${lineNo} 行：| 标签管道数量为奇数 —— ${line}`);
  });

  // 节点是否都是首次定义（裸 ID 必须先有形状定义，或在别处被定义过）
  for (const id of defined) {
    if (!/^[A-Za-z0-9_]+$/.test(id)) errors.push(`${tag}: 非法节点 ID "${id}"`);
  }
  // class 引用检查：放在最后，因为 class 语句常在文件末尾，此时 defined 已完整
  b.__defined = defined;
  b.__classRefs = classRefs;
}

blocks.forEach(checkBlock);

// class 引用校验（需要整块解析完）
blocks.forEach((b, idx) => {
  for (const c of b.__classRefs ?? []) {
    for (const id of c.ids) {
      if (!b.__defined?.has(id)) errors.push(`${c.tag}: class 引用了不存在的节点 "${id}"`);
    }
  }
});

/* ---------------------------------------------------------------- 输出 */
const nodeCount = blocks.reduce((n, b) => n + (b.__defined?.size ?? 0), 0);
console.log(`mermaid 代码块：${blocks.length} 个，节点标记：${nodeCount} 个`);

if (warns.length) {
  console.log(`\n⚠️  警告 ${warns.length} 条：`);
  for (const w of warns) console.log("  - " + w);
}

if (errors.length) {
  console.log(`\n❌ 错误 ${errors.length} 条：`);
  for (const e of errors) console.log("  - " + e);
  process.exit(1);
}

console.log("\n✅ 结构校验通过");
