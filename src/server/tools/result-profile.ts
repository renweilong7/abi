/**
 * 结果集「形状摘要」（profile）—— 给**模型**看的极简统计
 *
 * ## 为什么需要它
 *
 * `execute_sql` 内联的 rows 只是前 `previewRows` 行。模型拿到的是「一页」，但要回答的
 * 是「全部」：结果是不是空集？这一列是不是全 NULL？取值到底是 `A类` 还是 `A 类`？
 * 把全部行塞进上下文是最贵的做法（1000 行 × 200 列），而这些问题只需要几个标量就能答。
 *
 * profile 因此**不是 describe 的复刻**：pandas 的 describe 只覆盖数值列，而问数场景里
 * 最需要的是**文本列的取值集合**（探查）与**空值/脱敏信号**（质量校验）。
 *
 * ## 三条纪律
 *
 * 1. **只在「看不全」时生成** —— `totalRows <= previewRows` 时调用方根本不调本函数：
 *    全都看到了，再给一份统计只是重复信息、白占上下文。
 * 2. **被截断的结果不能冒充全局统计** —— `isComplete=false` 时结果只是前 1000 行，
 *    这时 min/max/avg 是「这 1000 行的」，尤其 `ORDER BY … LIMIT` 下 min 是虚假的。
 *    这种情况只给 nullCount / distinctCount（字段健康度），并由 `scope` 明示。
 * 3. **不让长文本污染上下文** —— 文本列只在 `distinctCount <= 20` 时给 top3，
 *    且每个取值截断到 40 字；高基数列（UUID、备注、用户名）一律不给。
 */
import type { ResultColumn } from "@/server/workspace/types";

/** 文本列给 top3 的基数门槛：超过它就是高基数列，top3 没有代表性 */
const TOP_N_MAX_DISTINCT = 20;
/** distinctCount 的统计上限：超过就记 `1000+`，避免大结果集把内存吃满 */
const DISTINCT_CAP = 1000;
/** 文本取值截断长度：防止「备注」类列把长字符串塞进上下文 */
const SAMPLE_MAX_CHARS = 40;

export type ProfileScope =
  /** 统计基于完整结果集（isComplete=true） */
  | "full"
  /** 结果本身被 maxRows 截断：统计只代表前 N 行，不能当全局值回答 */
  | "truncated";

export type ProfileColumn = {
  name: string;
  /** 空值数：与 rowCount 相同说明整列都是 NULL */
  nullCount: number;
  /** 去重基数；达到上限时是 `"1000+"` */
  distinctCount: number | string;
  /** 数值列 / 日期列：本批次内的最小最大（scope=truncated 时不出现） */
  min?: string | number;
  max?: string | number;
  /** 文本列且 distinctCount <= 20：前 3 个高频取值 */
  top3?: { value: string; count: number }[];
  /** 该列被列级脱敏覆盖：统计无业务意义，只告知「它存在」 */
  masked?: boolean;
};

export type ResultProfile = {
  /**
   * 统计范围。`truncated` 时**不得**把 min/max 当作全库结论回答用户，
   * 本对象里的 min/max 也已按此规则省略。
   */
  scope: ProfileScope;
  /** 统计基于多少行（= totalRows），让模型能对照 rows.length */
  basedOnRows: number;
  columns: ProfileColumn[];
};

/** 数值列的 PG 落地类型 */
const NUMERIC_TYPES = /^(BIGINT|NUMERIC|DOUBLE PRECISION)$/;
/** 日期时间列的 PG 落地类型 */
const TEMPORAL_TYPES = /^(DATE|TIMESTAMPTZ)$/;

/**
 * 把值转成可比较的数值；转不了返回 null（不猜、不抛）。
 *
 * **只认 number / bigint**，不把字符串当数字：驱动给 NUMERIC 的是字符串 `"9.5"`，
 * 但 `"2026-01-02"` 也满足 `Number()` —— 一旦按数值解析，日期列会被算成 1767… 这种数字。
 * 类型判断交给列的 `dataType`，这里只负责取值。
 */
function toNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "bigint") return Number(v);
  return null;
}

/**
 * 把时间值转成可比较的时间戳；转不了返回 null。
 *
 * 字符串只在**像日期**时才解析（数字形式的字符串一律不碰）：
 * `Date.parse("9.5")` 不会返回 NaN，而是按宽松规则给出一个荒谬的时间戳。
 */
function toTime(v: unknown): number | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === "string" && /^\d{4}-\d{1,2}-\d{1,2}/.test(v.trim())) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/** 展示用：保留原始值的可读形态，过长的文本截断 */
function displayValue(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  const s = String(v);
  return s.length > SAMPLE_MAX_CHARS ? `${s.slice(0, SAMPLE_MAX_CHARS)}…` : s;
}

/**
 * 生成 profile。
 *
 * @param columns 结果列（含 PG 落盘类型，用来区分数值 / 日期 / 文本）
 * @param rows    **完整**结果行（调用方传落盘前的 rows，不是内联预览）
 * @param opts.maskedColumns 被列级脱敏覆盖的列名
 * @param opts.isComplete    结果是否完整（false = 只存了前 maxRows 行）
 */
export function buildResultProfile(
  columns: ResultColumn[],
  rows: Record<string, unknown>[],
  opts: { maskedColumns?: string[]; isComplete: boolean },
): ResultProfile {
  const masked = new Set(opts.maskedColumns ?? []);
  const profileColumns: ProfileColumn[] = [];

  for (const col of columns) {
    const isMasked = masked.has(col.name);
    const isNumericCol = NUMERIC_TYPES.test(col.dataType);
    const isTemporalCol = TEMPORAL_TYPES.test(col.dataType);

    /* ---- 脱敏列：统计无意义，只告知存在，防止模型对它下结论 ---- */
    if (isMasked) {
      profileColumns.push({ name: col.name, nullCount: 0, distinctCount: 0, masked: true });
      continue;
    }

    const values = rows.map((r) => r[col.name]);
    let nullCount = 0;
    const seen = new Set<string>();
    /** 只对文本列、且基数没超门槛时维护频次，避免高基数列把内存吃满 */
    const freq = new Map<string, number>();
    let minNum = Infinity;
    let maxNum = -Infinity;
    let minTime = Infinity;
    let maxTime = -Infinity;
    let sawNumber = false;
    let sawTime = false;

    for (const v of values) {
      if (v === null || v === undefined) {
        nullCount++;
        continue;
      }

      // 去重：上限之后不再记录新值（distinctCount 记为 `1000+`）
      if (seen.size <= DISTINCT_CAP) {
        const key = v instanceof Date ? v.toISOString() : String(v);
        if (!seen.has(key)) seen.add(key);
      }
      // 频次只为文本列的 top3 服务：数值/日期列不需要，且受门槛保护
      if (!isNumericCol && !isTemporalCol && freq.size <= TOP_N_MAX_DISTINCT) {
        const key = displayValue(v);
        freq.set(key, (freq.get(key) ?? 0) + 1);
      }

      const n = toNumber(v);
      if (n !== null) {
        sawNumber = true;
        if (n < minNum) minNum = n;
        if (n > maxNum) maxNum = n;
      }
      const t = toTime(v);
      if (t !== null) {
        sawTime = true;
        if (t < minTime) minTime = t;
        if (t > maxTime) maxTime = t;
      }
    }

    const distinctCount = seen.size > DISTINCT_CAP ? `${DISTINCT_CAP}+` : seen.size;
    const entry: ProfileColumn = { name: col.name, nullCount, distinctCount };

    /**
     * min/max/avg 只在**完整结果**上给：
     * `ORDER BY x DESC LIMIT 1000` 时 max 是真的、min 是第 1000 名的 —— 给了就会误导。
     */
    if (opts.isComplete && isTemporalCol && sawTime) {
      entry.min = new Date(minTime).toISOString();
      entry.max = new Date(maxTime).toISOString();
    } else if (opts.isComplete && (isNumericCol || !isTemporalCol) && sawNumber) {
      entry.min = minNum;
      entry.max = maxNum;
    }

    /* ---- 文本列 top3：只在基数小的时候给，高基数列给了也没有代表性 ---- */
    if (!isNumericCol && !isTemporalCol && seen.size <= TOP_N_MAX_DISTINCT) {
      entry.top3 = [...freq.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 3);
    }

    profileColumns.push(entry);
  }

  return {
    scope: opts.isComplete ? "full" : "truncated",
    basedOnRows: rows.length,
    columns: profileColumns,
  };
}

/** 给 warning 用的一句话说明（模型和用户都会看到） */
export function describeProfileScope(profile: ResultProfile): string {
  return profile.scope === "truncated"
    ? `profile.scope=truncated：统计只基于前 ${profile.basedOnRows} 行（结果被 maxRows 截断），min/max 已省略，不能当全局结论`
    : `profile 基于完整结果（${profile.basedOnRows} 行）`;
}
