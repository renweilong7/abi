/**
 * 数据画像与自动治理推断。
 *
 * 扫描阶段对字段做轻量采样后：
 *   - 推断语义类型（维度 / 度量 / 时间 / 标识 / 文本 / 布尔）
 *   - 敏感级别识别（手机号、身份证、邮箱、金额、银行卡…）
 *   - 结合表名/注释给出业务域与可读的展示名
 * 推断结果写入 catalog，治理人员可在此基础上人工确认 —— 这是“开箱即用”的关键。
 */

/**
 * 字段的「数据类型语义」——描述这个字段在物理/结构上是什么。
 * 注意：这里没有「维度」，因为“指标还是维度”是业务角色，由独立属性 ColumnRole 表达。
 */
export type SemanticType = "measure" | "time" | "id" | "text" | "boolean" | "unknown";

export const SEMANTIC_TYPE_LABEL: Record<SemanticType, string> = {
  measure: "度量",
  time: "时间",
  id: "标识",
  text: "文本",
  boolean: "布尔",
  unknown: "未识别",
};

/**
 * 字段的业务角色 —— 独立于 SemanticType 的治理属性：
 *   metric   指标：参与聚合计算（SUM/AVG…）
 *   dimension 维度：用于分组、筛选、下钻
 *   none     未归类：不参与指标计算也不作为分组维度
 */
export type ColumnRole = "measure" | "dimension" | "none";

export const COLUMN_ROLE_LABEL: Record<ColumnRole, string> = {
  measure: "度量",
  dimension: "维度",
  none: "未归类",
};

/** 归一化历史数据：把旧的 dimension 枚举迁移到新的语义值 */
export function normalizeSemanticType(raw: string | null | undefined): SemanticType {
  switch (raw) {
    case "measure":
      return "measure";
    case "time":
      return "time";
    case "id":
      return "id";
    case "text":
      return "text";
    case "boolean":
      return "boolean";
    // 旧版本把「维度」当作语义类型，语义上等价于「类别型文本」
    case "dimension":
      return "text";
    default:
      return "unknown";
  }
}
export type Classification = "none" | "pii" | "sensitive" | "financial";

const NUM_TYPES = /^(int|integer|bigint|smallint|tinyint|mediumint|decimal|numeric|double|float|real|money|number|uint|int8|int16|int32|int64|float32|float64|long|byte|serial|bigserial|dec|fixed)/i;
const DATE_TYPES = /date|time|timestamp|datetime|year/i;
const BOOL_TYPES = /bool|bit\(1\)|enum\('true'/i;

export function guessSemanticType(name: string, dataType: string, isPk = false): SemanticType {
  const n = name.toLowerCase();
  if (BOOL_TYPES.test(dataType) || /^(is|has|can)_/.test(n) || /_flag$|_yn$/.test(n)) return "boolean";
  if (DATE_TYPES.test(dataType) || /(_date|_time|_at|_ts|^dt$|^date$|^day$|month|year|week|hour)/.test(n)) return "time";
  if (isPk || /(^|_)(id|uuid|guid|key)$/.test(n)) return "id";
  if (NUM_TYPES.test(dataType) || /int|dec|num|double|float/i.test(dataType)) return "measure";
  if (/(^|_)(code|type|status|state|level|category|kind|class|group|region|province|city|area|dept|org|channel|brand|gender|sex|name)$/.test(n)) {
    return "text";
  }
  return /(^|_)(name|desc|remark|comment|title|address|memo|note|content|url|link|json|text)$/.test(n) ? "text" : "text";
}

/**
 * 推断字段的业务角色（仅作为默认建议，人工可覆盖）：
 *   数值型 → 指标
 *   时间/标识/文本/布尔 → 维度
 */
export function guessColumnRole(semanticType: SemanticType): ColumnRole {
  return semanticType === "measure" ? "measure" : semanticType === "unknown" ? "none" : "dimension";
}

function isKeyLike(name: string): boolean {
  return /(^|_)(code|type|status|state|level|id|no|num|flag|year|month|day)$/.test(name);
}

const PII_PATTERNS: { re: RegExp; label: string; classification: Classification }[] = [
  { re: /(id_card|idcard|identity|id_no|身份证)/i, label: "身份证号", classification: "pii" },
  { re: /(phone|mobile|tel|手机|电话)/i, label: "手机号", classification: "pii" },
  { re: /(email|mail|邮箱)/i, label: "邮箱", classification: "pii" },
  { re: /(address|addr|地址|住址)/i, label: "地址", classification: "pii" },
  { re: /(bank|card_no|account_no|账号|银行卡)/i, label: "银行账号", classification: "sensitive" },
  { re: /(password|passwd|secret|token|私钥)/i, label: "凭据", classification: "sensitive" },
  { re: /(salary|wage|income|薪资|工资)/i, label: "薪酬", classification: "sensitive" },
  { re: /(amount|amt|price|cost|revenue|fee|gmv|profit|金额|收入|费用|营收)/i, label: "经营金额", classification: "financial" },
];

export function classifyColumn(name: string, comment = ""): { classification: Classification; label: string } {
  const text = `${name} ${comment}`;
  for (const p of PII_PATTERNS) {
    if (p.re.test(text)) return { classification: p.classification, label: p.label };
  }
  return { classification: "none", label: "" };
}

const DOMAIN_RULES: { re: RegExp; domain: string }[] = [
  { re: /(order|sale|sales|gmv|trade|deal|合同|订单|销售|成交)/i, domain: "销售交易" },
  { re: /(user|customer|member|vip|用户|客户|会员)/i, domain: "客户主数据" },
  { re: /(product|goods|sku|item|商品|产品|sku)/i, domain: "商品主数据" },
  { re: /(finance|payment|invoice|receipt|bill|财务|支付|结算|发票)/i, domain: "财务结算" },
  { re: /(inventory|stock|warehouse|库存|仓储|物流)/i, domain: "供应链" },
  { re: /(employee|staff|hr|dept|组织|员工|人事)/i, domain: "人力资源" },
  { re: /(visit|traffic|page|event|log|行为|访问|埋点)/i, domain: "行为分析" },
  { re: /(marketing|campaign|coupon|promo|营销|活动|优惠券)/i, domain: "营销运营" },
  { re: /(energy|electric|power|carbon|电量|能源|电力|碳)/i, domain: "能源能耗" },
  { re: /(device|sensor|meter|设备|传感器|仪表)/i, domain: "设备物联" },
];

export function guessDomain(tableName: string, comment = ""): string {
  const text = `${tableName} ${comment}`;
  for (const r of DOMAIN_RULES) if (r.re.test(text)) return r.domain;
  return "";
}

/**
 * 中文可读名推断（仅作联想，绝不作为资产名使用）。
 *
 * 早期版本会把表名整段送进词典做「机翻」，结果是
 *   app_weather_forecast_day → appweatherforecast日
 *   public_da_clear_energy   → publicdaclear能耗
 * 问题在于表名多是拼音缩写/业务缩写，只有个别片段能命中词典，
 * 混合输出既不可读也不可信。因此改为：
 *   1. 只在请求「建议名」时（人工触发）才计算；
 *   2. 必须几乎全部片段都命中词典才输出，否则返回空；
 *   3. 词表改为整词映射，去掉了 day / total / count 这类容易误翻的泛词。
 */
export const CN_WORDS: Record<string, string> = {
  order: "订单",
  orders: "订单",
  user: "用户",
  users: "用户",
  customer: "客户",
  customers: "客户",
  product: "商品",
  products: "商品",
  sale: "销售",
  sales: "销售",
  amount: "金额",
  price: "价格",
  date: "日期",
  name: "名称",
  status: "状态",
  type: "类型",
  code: "编码",
  id: "标识",
  region: "区域",
  province: "省份",
  city: "城市",
  channel: "渠道",
  quantity: "数量",
  payment: "支付",
  invoice: "发票",
  employee: "员工",
  dept: "部门",
  device: "设备",
  electric: "电力",
  month: "月份",
  year: "年份",
  category: "类别",
  brand: "品牌",
  phone: "手机号",
  email: "邮箱",
  address: "地址",
  campaign: "活动",
  coupon: "优惠券",
  warehouse: "仓库",
  stock: "库存",
  // —— 以下词条仅用于识别历史遗留的机翻名称（清理时按词表切分），
  //    不再参与新名称生成，避免 day/total/count 这类泛词造成误翻
  time: "时间",
  count: "数量",
  qty: "数量",
  total: "总计",
  energy: "能耗",
  day: "日",
  created: "创建",
  updated: "更新",
  at: "时间",
  gender: "性别",
};


/** 由英文标识符生成中文可读名，仅作启发式，人工可改 */
export function humanize(name: string): string {
  const parts = name
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_.\-\s]+/)
    .filter(Boolean);
  // 除非每个片段都能翻译，否则不输出，避免出现「dim客户」这类半译结果
  const translated = parts.map((p) => CN_WORDS[p]);
  if (parts.length === 0 || translated.some((t) => !t)) return "";
  return translated.join("");
}

/** 建议一个指标：从数值字段里挑出业务上最可能需要聚合的列 */
export function suggestMetric(input: { objectName: string; columnName: string; dataType: string; comment: string }) {
  if (!/amount|amt|price|revenue|fee|gmv|profit|cost|qty|quantity|count|num|sales|total|金额|数量|收入|销售额|营收/i.test(input.columnName + input.comment))
    return null;
  const isCount = /(count|qty|quantity|num|数量)/i.test(input.columnName);
  return {
    agg: "sum" as const,
    unit: /rate|ratio|percent/.test(input.columnName) ? "%" : isCount ? "" : "元",
    format: /rate|ratio|percent|率/.test(input.columnName + input.comment) ? ("percent" as const) : ("currency" as const),
  };
}

/**
 * 从引擎的注释字段里提取「业务名」。
 *
 * ClickHouse 以及大量企业的 PostgreSQL 会把业务名写在 CREATE TABLE ... COMMENT 里，
 * 例如 `COMMENT '联络线输电价格及线损率-全国'` 或 `'日前出清电价; 单位:元/MWh; owner:张三'`。
 * 这里取第一段作为业务名，其余分段保留在注释中供问数使用。
 */
export function nameFromComment(comment: string): string {
  if (!comment) return "";
  const first = comment.split(/[;；|｜,，\n]/)[0]?.trim() ?? "";
  // 过短或纯技术描述不作为业务名
  if (first.length < 2) return "";
  if (/^(表|view|table|todo|tbd|test|\d+)$/i.test(first)) return "";
  // 中文业务名才采用（英文注释通常就是技术描述）
  return /[\u4e00-\u9fa5]/.test(first) && first.length <= 40 ? first : "";
}
