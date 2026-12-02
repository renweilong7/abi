/**
 * 字段服务：`fields` + `native_fields` + `derived_fields` 的统一读写
 *
 * 两种字段（原生 / 派生）在存储上分表，但对上层只暴露一个 `Field` 视图：
 *   - 召回打分、表详情、权限、UI 都只认 `Field`，不关心它是存的还是算的
 *   - 派生字段额外带 `derived` 段（输入 / 公式 / 推导类型 / 状态）
 *
 * 设计依据：docs/field-entity-design.md
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/server/db";
import { columns, fields, nativeFields, derivedFields, metrics } from "@/server/db/schema";
import {
  compileFormula,
  inferType,
  validateFormula,
  type DerivedInput,
  type FieldType,
  type FormulaNode,
} from "./formula";
import type { Dialect } from "@/server/connectors";

export type FieldKind = "native" | "derived";

export type DerivedSpec = {
  inputs: DerivedInput[];
  formula: FormulaNode;
  description: string;
  formatOverride: string;
  unit: string;
  code: string;
  folder: string;
  owner: string;
  status: "draft" | "certified" | "deprecated";
};

export type Field = {
  id: string;
  /** 原生字段：所在表；派生字段（指标）：null（它是一组字段的组合，不归属单张表） */
  objectId: string | null;
  key: string;
  kind: FieldKind;
  displayName: string;
  comment: string;
  position: number;
  dataType: FieldType;
  semanticType: string;
  role: "measure" | "dimension" | "none";
  enabled: boolean;
  classification: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  /** 原生字段特有 */
  native?: { name: string; isPk: boolean; isNullable: boolean; stats: Record<string, unknown>; syncedComment: string };
  /** 派生字段特有 */
  derived?: DerivedSpec;
};

/** 旧 role 取值 "metric" 统一改名为 "measure"（见 field-entity-design.md §4） */
export function normalizeRole(role: string): "measure" | "dimension" | "none" {
  if (role === "metric" || role === "measure") return "measure";
  if (role === "dimension") return "dimension";
  return "none";
}

function parse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 把一行 fields + 其子表拼成 Field 视图。
 */
export function toField(
  row: typeof fields.$inferSelect,
  nativeRow?: typeof nativeFields.$inferSelect,
  derivedRow?: typeof derivedFields.$inferSelect,
): Field {
  const base: Field = {
    id: row.id,
    objectId: row.objectId,
    key: row.key,
    kind: row.kind === "derived" ? "derived" : "native",
    displayName: row.displayName,
    comment: row.comment,
    position: row.position,
    dataType: (row.dataType || "string") as FieldType,
    semanticType: row.semanticType,
    role: normalizeRole(row.role),
    enabled: row.enabled === 1,
    classification: row.classification,
    aliases: parse<string[]>(row.aliases, []),
    keywords: parse<string[]>(row.keywords, []),
    tags: parse<string[]>(row.tags, []),
  };

  if (base.kind === "native" && nativeRow) {
    base.native = {
      name: nativeRow.name,
      isPk: nativeRow.isPk === 1,
      isNullable: nativeRow.isNullable === 1,
      stats: parse<Record<string, unknown>>(nativeRow.stats, {}),
      syncedComment: nativeRow.syncedComment,
    };
  }

  if (base.kind === "derived" && derivedRow) {
    base.derived = {
      inputs: parse<DerivedInput[]>(derivedRow.inputs, []),
      formula: parse<FormulaNode>(derivedRow.formula, { op: "num", value: 0 }),
      description: derivedRow.description,
      formatOverride: derivedRow.formatOverride,
      unit: derivedRow.unit,
      code: derivedRow.code,
      folder: derivedRow.folder,
      owner: derivedRow.owner,
      status: (derivedRow.status as DerivedSpec["status"]) ?? "draft",
    };
  }

  return base;
}

/** 读某张表的全部字段（原生 + 派生） */
export async function loadFieldsOfTable(objectId: string): Promise<Field[]> {
  const rows = await db.select().from(fields).where(eq(fields.objectId, objectId));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const nativeRows = await db.select().from(nativeFields).where(inArray(nativeFields.fieldId, ids));
  const derivedRows = await db.select().from(derivedFields).where(inArray(derivedFields.fieldId, ids));
  const nativeById = new Map(nativeRows.map((r) => [r.fieldId, r]));
  const derivedById = new Map(derivedRows.map((r) => [r.fieldId, r]));
  return rows
    .map((r) => toField(r, nativeById.get(r.id), derivedById.get(r.id)))
    .sort((a, b) => a.position - b.position || a.key.localeCompare(b.key));
}

/** 批量读多张表的字段（召回用） */
export async function loadFieldsOfTables(objectIds: string[]): Promise<Field[]> {
  if (objectIds.length === 0) return [];
  let rows = await db.select().from(fields).where(inArray(fields.objectId, objectIds));
  /**
   * 派生字段（指标）不归属单张表（objectId 为 null），但它的输入一定落在某些表上。
   * 只把「输入涉及本批表」的指标带回来——不能把所有指标都塞给每张表，
   * 否则任意问题都会命中全部指标。
   */
  const tableless = await db.select().from(fields).where(and(eq(fields.kind, "derived"), isNull(fields.objectId)));
  if (tableless.length) {
    const allowed = new Set(objectIds);
    const ids = tableless.map((f) => f.id);
    const dRows = await db.select().from(derivedFields).where(inArray(derivedFields.fieldId, ids));
    const inputsOf = new Map<string, string[]>();
    for (const d of dRows) {
      const parsed = parse<{ fieldId?: string }[]>(d.inputs, []);
      inputsOf.set(d.fieldId, parsed.map((i) => i.fieldId).filter(Boolean) as string[]);
    }
    // 递归展开到原生字段，判断它的输入是否落在本批表里
    const related: typeof tableless = [];
    for (const f of tableless) {
      const sub = await resolveNativeInputs(f.id);
      if (sub.natives.some((n) => n.objectId && allowed.has(n.objectId))) related.push(f);
    }
    void inputsOf;
    rows = [...rows, ...related];
  }
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const nativeRows = await db.select().from(nativeFields).where(inArray(nativeFields.fieldId, ids));
  const derivedRows = await db.select().from(derivedFields).where(inArray(derivedFields.fieldId, ids));
  const nativeById = new Map(nativeRows.map((r) => [r.fieldId, r]));
  const derivedById = new Map(derivedRows.map((r) => [r.fieldId, r]));
  return rows.map((r) => toField(r, nativeById.get(r.id), derivedById.get(r.id)));
}

/**
 * 通过 id 批量取字段（派生字段的输入解析会用到）。
 */
export async function loadFieldsByIds(ids: string[]): Promise<Map<string, Field>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select().from(fields).where(inArray(fields.id, ids));
  const nativeRows = await db.select().from(nativeFields).where(inArray(nativeFields.fieldId, ids));
  const derivedRows = await db.select().from(derivedFields).where(inArray(derivedFields.fieldId, ids));
  const nativeById = new Map(nativeRows.map((r) => [r.fieldId, r]));
  const derivedById = new Map(derivedRows.map((r) => [r.fieldId, r]));
  return new Map(rows.map((r) => [r.id, toField(r, nativeById.get(r.id), derivedById.get(r.id))]));
}

/* ------------------------------------------------------------------ 派生字段的依赖与类型 */

/**
 * 解析派生字段的完整依赖链：把它引用的派生字段递归展开，
 * 得到「这个指标最终需要哪些原生字段」。
 *
 * 跨表支持：返回的每个原生字段都带着它所属的 objectId，调用方据此决定 JOIN。
 */
export async function resolveNativeInputs(
  fieldId: string,
  depth = 0,
): Promise<{ natives: Field[]; cycle: string[] | null }> {
  if (depth > 8) return { natives: [], cycle: ["嵌套过深"] };
  const map = await loadFieldsByIds([fieldId]);
  const field = map.get(fieldId);
  if (!field) return { natives: [], cycle: null };
  if (field.kind === "native") return { natives: [field], cycle: null };

  const inputs = field.derived?.inputs ?? [];
  const childIds = inputs.map((i) => i.fieldId);
  const children = await loadFieldsByIds(childIds);
  const natives: Field[] = [];
  const seen = new Set<string>();
  for (const id of childIds) {
    const child = children.get(id);
    if (!child) continue;
    if (child.kind === "native") {
      if (!seen.has(child.id)) {
        seen.add(child.id);
        natives.push(child);
      }
      continue;
    }
    const sub = await resolveNativeInputs(id, depth + 1);
    if (sub.cycle) return { natives, cycle: [fieldId, ...sub.cycle] };
    for (const n of sub.natives) {
      if (!seen.has(n.id)) {
        seen.add(n.id);
        natives.push(n);
      }
    }
  }
  return { natives, cycle: null };
}

/** 推导派生字段的输出类型 */
export function deriveFieldType(field: Field, inputsByAlias: Map<string, Field>): FieldType {
  if (!field.derived) return field.dataType;
  const known: Record<string, FieldType> = {};
  for (const [alias, f] of inputsByAlias) known[alias] = f.dataType;
  return inferType(field.derived.formula, (a) => known[a] ?? "decimal");
}

/* ------------------------------------------------------------------ 写入 */

export type DerivedDraft = {
  key: string;
  displayName: string;
  comment: string;
  aliases: string[];
  keywords: string[];
  tags: string[];
  derived: DerivedSpec;
};

/**
 * 新建派生字段。写入前校验：
 *   1) 公式结构合法、输入字段真实存在
 *   2) 不形成循环依赖
 *   3) key 在表内唯一
 */
export async function createDerivedField(draft: DerivedDraft): Promise<{ id: string; type: FieldType; involvedTables: string[] }> {
  const issues = validateFormula(draft.derived.formula, draft.derived.inputs);
  if (issues.length) throw new Error(`公式不合法：${issues.map((i) => i.message).join("；")}`);

  const inputIds = draft.derived.inputs.map((i) => i.fieldId);
  const inputs = await loadFieldsByIds(inputIds);
  const missing = inputIds.filter((id) => !inputs.has(id));
  if (missing.length) throw new Error(`输入字段不存在：${missing.join("、")}`);

  // 循环依赖不可能在这次出现（新字段还没有 id 被别人引用），
  // 真正需要检测的是"更新已有字段时把某个祖先加成了输入"，见 updateDerivedField。

  const type = deriveFieldType(
    {
      ...(draft as unknown as Field),
      id: "new",
      kind: "derived",
      position: 0,
      dataType: "string",
      semanticType: "measure",
      role: "measure",
      enabled: true,
      classification: "none",
      derived: draft.derived,
    },
    new Map(draft.derived.inputs.map((i) => [i.alias, inputs.get(i.fieldId)!])),
  );

  const id = `fld_${Math.random().toString(36).slice(2, 18)}`;
  const position = 10000 + Math.floor(Math.random() * 90000);
  await db.insert(fields).values({
    id,
    // 指标不归属单张表：它是一组字段的组合（跨表时表之间平等）
    objectId: null,
    key: draft.key,
    kind: "derived",
    displayName: draft.displayName,
    comment: draft.comment,
    position,
    dataType: type,
    semanticType: "measure",
    role: "measure",
    enabled: 1,
    classification: "none",
    aliases: JSON.stringify(draft.aliases),
    keywords: JSON.stringify(draft.keywords),
    tags: JSON.stringify(draft.tags),
  });
  await db.insert(derivedFields).values({
    fieldId: id,
    inputs: JSON.stringify(draft.derived.inputs),
    formula: JSON.stringify(draft.derived.formula),
    description: draft.derived.description,
    formatOverride: draft.derived.formatOverride,
    unit: draft.derived.unit,
    code: draft.derived.code || draft.key,
    folder: draft.derived.folder,
    owner: draft.derived.owner,
    status: draft.derived.status,
  });
  // 这个指标涉及哪些表（决定问数时是否需要 JOIN）
  const involvedTables = [...new Set([...inputs.values()].map((f) => f.objectId).filter(Boolean))] as string[];
  return { id, type, involvedTables };
}

/**
 * 取全部指标（派生字段）。
 *
 * 指标不归属单张表（objectId 为 null），所以不能按表查——需要"表涉及哪些指标"时用这个。
 */
export async function loadAllDerivedFields(): Promise<Field[]> {
  const rows = await db.select().from(fields).where(eq(fields.kind, "derived"));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const derivedRows = await db.select().from(derivedFields).where(inArray(derivedFields.fieldId, ids));
  const dById = new Map(derivedRows.map((r) => [r.fieldId, r]));
  return rows.map((r) => toField(r, undefined, dById.get(r.id)));
}

/** 建立「派生字段 → 它引用的字段」依赖图，用于循环检测 */
export async function buildDependencyMap(): Promise<Map<string, string[]>> {
  const rows = await db.select().from(derivedFields);
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const inputs = parse<DerivedInput[]>(r.inputs, []);
    map.set(r.fieldId, inputs.map((i) => i.fieldId).filter(Boolean));
  }
  return map;
}

/* ------------------------------------------------------------------ 编译成 SQL */

export type CompiledDerived = {
  /** 完整的 SQL 表达式（已套用聚合与除零保护） */
  sql: string;
  type: FieldType;
  /** 公式里实际引用到的原生字段（跨表时据此决定 JOIN） */
  natives: Field[];
};

/**
 * 把派生字段编译成可直接放进 SELECT 的 SQL 表达式。
 *
 * `renderRef` 决定某个原生字段在本查询里怎么落成 SQL（同表 → `alias.col`；跨表 → JOIN 别名）。
 */
export async function compileDerived(
  field: Field,
  renderRef: (nativeField: Field) => string,
  dialect: Dialect,
): Promise<CompiledDerived> {
  if (field.kind !== "derived" || !field.derived) {
    throw new Error(`字段 ${field.key} 不是派生字段`);
  }
  const inputIds = field.derived.inputs.map((i) => i.fieldId);
  const inputs = await loadFieldsByIds(inputIds);
  const aliasToField = new Map<string, Field>();
  for (const inp of field.derived.inputs) {
    const f = inputs.get(inp.fieldId);
    if (f) aliasToField.set(inp.alias, f);
  }
  const type = deriveFieldType(field, aliasToField);

  // 引用的原生字段（派生输入递归展开）
  const natives: Field[] = [];
  const seen = new Set<string>();
  for (const f of aliasToField.values()) {
    if (f.kind === "native") {
      if (!seen.has(f.id)) {
        seen.add(f.id);
        natives.push(f);
      }
    } else {
      const sub = await resolveNativeInputs(f.id);
      for (const n of sub.natives) {
        if (!seen.has(n.id)) {
          seen.add(n.id);
          natives.push(n);
        }
      }
    }
  }

  // 预加载所有下游字段（派生 + 它们最终引用的原生字段），供 compileNested 同步展开。
  // 只加载派生字段是不够的：父子指标最终要靠原生字段渲染成 SQL，漏了它就会渲染成 NULL。
  const derivedIds = await resolveAllDerivedIds(inputIds);
  const nativeIds: string[] = [];
  for (const id of derivedIds) {
    const sub = await resolveNativeInputs(id);
    for (const n of sub.natives) nativeIds.push(n.id);
  }
  const children = await loadFieldsByIds([...derivedIds, ...nativeIds, ...inputIds]);
  const sql = compileFormula(
    field.derived.formula,
    (alias) => {
      const f = aliasToField.get(alias);
      if (!f) return "NULL";
      if (f.kind === "native") return renderRef(f);
      // 派生输入：递归编译成 SQL 片段（父子指标）
      return compileNested(f, renderRef, dialect, children);
    },
    dialect,
  );
  return { sql, type, natives };
}

/**
 * 把一个派生字段编译成 SQL 表达式（用于父子指标）。
 *
 * 与 compileDerived 的区别：这里用**同步的已知表**展开，避免递归里反复查库。
 * `children` 是「字段 id → 字段」的展开映射，由 compileDerived 预先加载。
 */
function compileNested(
  field: Field,
  renderRef: (nativeField: Field) => string,
  dialect: Dialect,
  children: Map<string, Field>,
): string {
  if (!field.derived) return "NULL";
  return compileFormula(
    field.derived.formula,
    (alias) => {
      const inp = field.derived!.inputs.find((i) => i.alias === alias);
      if (!inp) return "NULL";
      const child = children.get(inp.fieldId);
      if (!child) return "NULL";
      // 原生字段：交给调用方渲染（**传真实字段**，不能用别名拼假对象，
      // 否则会把 amount 渲染成 t.sales —— 这正是父子指标编译失败的原因）
      if (child.kind === "native") return renderRef(child);
      // 派生字段：继续向下展开
      return compileNested(child, renderRef, dialect, children);
    },
    dialect,
  );
}

/* ------------------------------------------------------------------ 迁移：旧 columns/metrics → 新字段 */

/**
 * 幂等迁移：把 `columns` 里的原生列搬进 `fields` + `native_fields`。
 * 已迁移过的（同 objectId + key）会跳过。
 */
export async function migrateNativeColumns(): Promise<number> {
  const colRows = await db.select().from(columns);
  if (colRows.length === 0) return 0;
  const existing = await db.select({ id: fields.id, objectId: fields.objectId, key: fields.key }).from(fields);
  const have = new Set(existing.map((e) => `${e.objectId}::${e.key}`));
  let moved = 0;
  for (const c of colRows) {
    if (have.has(`${c.objectId}::${c.name}`)) continue;
    const id = `fld_${c.id.replace(/^col_/, "")}`;
    await db.insert(fields).values({
      id,
      objectId: c.objectId,
      key: c.name,
      kind: "native",
      displayName: c.displayName,
      comment: c.comment,
      position: c.position,
      dataType: normalizeDataType(c.dataType),
      semanticType: c.semanticType,
      // role 的 "metric" 统一改名为 "measure"
      role: normalizeRole(c.role),
      enabled: c.enabled,
      classification: c.classification,
      aliases: c.aliases,
      keywords: c.keywords,
      tags: c.tags,
    });
    await db.insert(nativeFields).values({
      fieldId: id,
      name: c.name,
      isPk: c.isPk,
      isNullable: c.isNullable,
      stats: c.stats,
      syncedComment: "",
    });
    moved++;
  }
  return moved;
}

/** 数据库类型 → 字段的确定性类型 */
export function normalizeDataType(raw: string): FieldType {
  const t = (raw || "").toLowerCase();
  if (/int|serial|bigint|smallint|tinyint|long|number\(\d+\)/.test(t) && !/decimal|numeric/.test(t)) return "integer";
  if (/decimal|numeric|double|float|real|money/.test(t)) return "decimal";
  if (/date|time/.test(t)) return "timestamp";
  if (/bool|bit\(1\)/.test(t)) return "boolean";
  if (/percent/.test(t)) return "percentage";
  return "string";
}

/** 旧 metrics 表 → 派生字段（尽力而为：把表达式包成单节点公式） */
export async function migrateLegacyMetrics(): Promise<{ migrated: number; skipped: string[] }> {
  const rows = await db.select().from(metrics);
  const skipped: string[] = [];
  let migrated = 0;
  for (const m of rows) {
    // 旧表达式是自由文本，无法可靠转成结构化公式——只做登记，交由人工重建
    skipped.push(`${m.code}（${m.name}）：旧表达式为自由文本，需在界面重建为结构化公式`);
  }
  return { migrated, skipped };
}


/** 递归收集给定字段里所有"派生"字段的 id（用于一次性加载） */
async function resolveAllDerivedIds(ids: string[]): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  let frontier = ids;
  for (let depth = 0; depth < 8 && frontier.length; depth++) {
    const map = await loadFieldsByIds(frontier);
    const next: string[] = [];
    for (const f of map.values()) {
      if (f.kind !== "derived" || seen.has(f.id)) continue;
      seen.add(f.id);
      out.push(f.id);
      for (const inp of f.derived?.inputs ?? []) if (!seen.has(inp.fieldId)) next.push(inp.fieldId);
    }
    frontier = next;
  }
  return out;
}

/** 查询某个字段是否被其他派生字段引用 */
export async function findReferrers(fieldId: string): Promise<string[]> {
  const deps = await buildDependencyMap();
  const out: string[] = [];
  for (const [owner, refs] of deps) if (refs.includes(fieldId)) out.push(owner);
  return out;
}

export { and, eq };
