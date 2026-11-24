/**
 * 数据集授权：解析“某个用户能否问某个数据源的某张表”。
 *
 * 规则（与主流 BI 平台一致）：
 *   - deny 优先于 allow
 *   - 只有 allow 覆盖的表放行；角色/用户的 allow 取并集
 *   - 平台管理员（is_admin）拥有全量可见
 *   - 数据范围（Row/Column Rules）来自 grant 上挂的 scope，未挂时使用数据源默认范围
 */
import { db } from "@/server/db";
import { datasourceGrants, scopes } from "@/server/db/schema";
import { eq, or, and, inArray } from "drizzle-orm";
import { matchTablePattern, parseJson } from "@/lib/utils";
import type { SessionUser } from "@/server/auth";
import type { RowRule, ColumnRule } from "@/server/db/schema";
import type { EffectiveScope } from "./scope";

export type Grant = {
  subjectType: "user" | "role";
  subjectId: string;
  datasourceId: string;
  tablePattern: string;
  effect: string;
  scopeId: string | null;
};

export type ScopeRow = { id: string; name: string; rowRules: string; columnRules: string };

export type AccessPlan = {
  datasourceId: string;
  unrestricted: boolean;
  allowPatterns: string[];
  denyPatterns: string[];
  scope: EffectiveScope;
  /** 给 UI 展示用的授权来源 */
  via: { subjectType: string; subjectId: string; pattern: string; scopeName?: string }[];
};

export async function loadGrantsFor(user: SessionUser): Promise<Grant[]> {
  const clauses = [and(eq(datasourceGrants.subjectType, "user"), eq(datasourceGrants.subjectId, user.id))];
  if (user.roleIds.length > 0) {
    clauses.push(and(eq(datasourceGrants.subjectType, "role"), inArray(datasourceGrants.subjectId, user.roleIds))!);
  }
  const rows = await db
    .select()
    .from(datasourceGrants)
    .where(or(...clauses));
  return rows.map((r) => ({
    subjectType: r.subjectType as "user" | "role",
    subjectId: r.subjectId,
    datasourceId: r.datasourceId,
    tablePattern: r.tablePattern,
    effect: r.effect,
    scopeId: r.scopeId,
  }));
}

export async function loadScopeRows(): Promise<ScopeRow[]> {
  const rows = await db.select().from(scopes);
  return rows.map((s) => ({ id: s.id, name: s.name, rowRules: s.rowRules, columnRules: s.columnRules }));
}

export function buildAccessPlan(
  grants: Grant[],
  datasourceId: string,
  scopeRows: ScopeRow[],
  platformAdmin: boolean,
  datasourceDefaultScopeId?: string | null,
): AccessPlan {
  const relevant = grants.filter((g) => g.datasourceId === datasourceId);
  const allow = relevant.filter((g) => g.effect === "allow");
  const deny = relevant.filter((g) => g.effect === "deny");

  const scopeIds = new Set<string>();
  for (const g of relevant) if (g.scopeId) scopeIds.add(g.scopeId);
  const scopeById = new Map(scopeRows.map((s) => [s.id, s]));
  const via = relevant.map((g) => ({
    subjectType: g.subjectType,
    subjectId: g.subjectId,
    pattern: g.tablePattern,
    scopeName: g.scopeId ? scopeById.get(g.scopeId)?.name : undefined,
  }));

  // 范围：优先 grant 上挂的 scope，其次数据源默认范围
  let effectiveIds = Array.from(scopeIds);
  if (effectiveIds.length === 0 && datasourceDefaultScopeId) effectiveIds = [datasourceDefaultScopeId];
  const effective: EffectiveScope["scopes"] = [];
  for (const sid of effectiveIds) {
    const s = scopeById.get(sid);
    if (!s) continue;
    effective.push({
      id: s.id,
      name: s.name,
      rowRules: parseJson<RowRule[]>(s.rowRules, []),
      columnRules: parseJson<ColumnRule[]>(s.columnRules, []),
    });
  }

  return {
    datasourceId,
    unrestricted: platformAdmin,
    allowPatterns: allow.map((g) => g.tablePattern),
    denyPatterns: deny.map((g) => g.tablePattern),
    scope: { roles: [], scopes: effective },
    via,
  };
}

/** 该表是否在授权范围内 */
export function tableAllowed(plan: AccessPlan, fullName: string, tableName: string): boolean {
  if (plan.unrestricted) return true;
  if (plan.denyPatterns.some((p) => matchTablePattern(p, fullName, tableName))) return false;
  if (plan.allowPatterns.length === 0) return false;
  return plan.allowPatterns.some((p) => matchTablePattern(p, fullName, tableName));
}

/** 一步到位：计算某用户对某数据源的访问计划 */
export async function accessPlanFor(
  user: SessionUser,
  datasourceId: string,
  options: { datasourceDefaultScopeId?: string | null; roleNames?: string[] } = {},
): Promise<AccessPlan> {
  const [grants, scopeRows] = await Promise.all([loadGrantsFor(user), loadScopeRows()]);
  const plan = buildAccessPlan(grants, datasourceId, scopeRows, user.isAdmin, options.datasourceDefaultScopeId);
  plan.scope.roles = options.roleNames ?? [];
  return plan;
}
