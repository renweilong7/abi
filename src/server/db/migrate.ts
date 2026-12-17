import { client } from "./index";
import { CN_WORDS } from "../govern/profile";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import * as schema from "./schema";
import { newId, nowSeconds } from "@/lib/utils";
import { BUILTIN_ROLES } from "@/server/builtin-roles";

/**
 * 平台库迁移（PostgreSQL）
 *
 * 平台库只有 PostgreSQL 这一个形态，不再保留 SQLite 时代的「老库补列 /
 * 删 legacy 表」历史迁移链。全新部署由 ensureSchema 建出当前 schema。
 *
 * 这里只留下每次启动都应执行的幂等动作：
 *   - seedBuiltinRoles：补内置 RBAC 角色
 *   - reconcileRolePermissions：已有角色对齐当前权限清单
 * verifySchema 仍按代码里的 Drizzle schema 校验实际表结构。
 */
export async function migrate(): Promise<string[]> {
  const applied: string[] = [];

  // 兜底建一个历史迁移里加过、DDL 里可能漏掉的索引
  for (const stmt of ["CREATE INDEX IF NOT EXISTS run_turn_idx ON query_runs(turn_id) WHERE turn_id != ''"]) {
    try {
      await client.execute(stmt);
    } catch {
      /* 表还没建（调用方应先 ensureSchema）；启动钩子会再校验 */
    }
  }

  const builtinRoles = await seedBuiltinRoles();
  if (builtinRoles > 0) applied.push(`roles(补内置角色 ${builtinRoles} 个)`);

  const roles = await reconcileRolePermissions();
  if (roles > 0) applied.push(`roles.permissions(对齐当前权限清单，${roles} 个角色)`);

  return applied;
}

/** 内置角色：按 key 幂等补建，不覆盖已有角色的名称 / 权限 */
async function seedBuiltinRoles(): Promise<number> {
  let added = 0;
  const now = nowSeconds();
  for (const role of BUILTIN_ROLES) {
    const r = await client.execute({
      sql: `INSERT INTO roles (id, key, name, description, permissions, is_system, created_at)
            VALUES (?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT (key) DO NOTHING`,
      args: [newId("role"), role.key, role.name, role.description, JSON.stringify(role.permissions), now],
    });
    added += r.rowsAffected;
  }
  return added;
}

/**
 * 角色权限对齐当前 PERMISSIONS：清掉已下线功能的废键，补给内置角色该有的新权限。
 *
 * 只按 `BUILTIN_ROLE_UPGRADES` 增量补，而不是统一全给（否则「只读访客」会突然能改治理资产）。
 * 幂等：没有任何变化时返回 0，不写库。
 */
const BUILTIN_ROLE_UPGRADES: Record<string, string[]> = {
  // 管理员角色应当拥有新能力；普通角色（analyst / biz_user）不自动授予，由管理员按需勾选
  admin: ["sandbox:use"],
  analyst: ["data:export"],
  biz_user: ["data:export"],
  viewer: [],
};

async function reconcileRolePermissions(): Promise<number> {
  const { PERMISSIONS } = await import("../validation");
  const valid = new Set(Object.keys(PERMISSIONS));
  let changed = 0;

  const rows = await client.execute("SELECT id, key, permissions FROM roles");
  for (const row of rows.rows) {
    const key = String(row.key);
    const id = String(row.id);
    let current: string[];
    try {
      const parsed = JSON.parse(String(row.permissions ?? "[]"));
      if (!Array.isArray(parsed)) continue;
      current = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      continue;
    }

    const kept = current.filter((p) => valid.has(p));
    const additions = (BUILTIN_ROLE_UPGRADES[key] ?? []).filter((p) => !kept.includes(p));
    const next = [...kept, ...additions];

    const same = next.length === current.length && next.every((p) => current.includes(p));
    if (same) continue;

    await client.execute({
      sql: "UPDATE roles SET permissions = ? WHERE id = ?",
      args: [JSON.stringify(next), id],
    });
    changed++;
  }
  return changed;
}

/**
 * 校验「库里的表结构」是否满足「代码的期望」。
 *
 * 以 Drizzle schema 为唯一清单，对比 information_schema 的实际列；
 * 返回缺失的 `表.列` 列表，空数组表示结构一致。
 */
export async function verifySchema(): Promise<string[]> {
  const want = new Map<string, string[]>();
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const name = getTableName(value);
    want.set(
      name,
      Object.values(getTableColumns(value)).map((c) => c.name),
    );
  }

  const actual = new Map<string, Set<string>>();
  const rows = await client.execute(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()",
  );
  for (const r of rows.rows) {
    const table = String(r.table_name);
    const set = actual.get(table) ?? new Set<string>();
    set.add(String(r.column_name));
    actual.set(table, set);
  }

  const missing: string[] = [];
  for (const [table, cols] of want) {
    const have = actual.get(table);
    if (!have) {
      missing.push(`${table}（整表缺失）`);
      continue;
    }
    for (const col of cols) if (!have.has(col)) missing.push(`${table}.${col}`);
  }
  return missing;
}

/**
 * 清理历史「机翻」资产名：把 `orders → 订单表` 这种由旧扫描器拼出来的中文名清掉。
 * 判断逻辑保持与历史版本一致；SQL 只用了参数化 update，不依赖 SQLite。
 */
export async function cleanMachineTranslatedNames(dryRun = false): Promise<{ id: string; name: string; displayName: string }[]> {
  const rows = await client.execute("SELECT id, name, display_name FROM objects WHERE display_name <> ''");
  const cleaned: { id: string; name: string; displayName: string }[] = [];
  for (const r of rows.rows) {
    const tableName = String(r.name);
    const display = String(r.display_name);
    if (!/[\u4e00-\u9fa5]/.test(display)) continue;

    const words = tableName.toLowerCase().split(/[_.\-\s]+/).filter(Boolean);
    const tokens = new Set<string>([...words, ...Object.values(CN_WORDS), ...words.filter((w) => /^\d+$/.test(w))]);
    const ordered = Array.from(tokens).sort((a, b) => b.length - a.length);
    const wordTokens = new Set([...words, ...Object.values(CN_WORDS)]);

    const cutBy = (pool: string[]) => {
      let text = display.toLowerCase();
      let zh = false;
      while (text.length > 0) {
        const hit = pool.find((t) => text.startsWith(t));
        if (!hit) return false;
        if (/[\u4e00-\u9fa5]/.test(hit)) zh = true;
        text = text.slice(hit.length);
      }
      return zh;
    };
    const okWords = cutBy(Array.from(wordTokens).sort((a, b) => b.length - a.length));
    const okMixed = cutBy(ordered);
    if (okWords || okMixed) {
      cleaned.push({ id: String(r.id), name: tableName, displayName: display });
      if (!dryRun) await client.execute({ sql: "UPDATE objects SET display_name = '' WHERE id = ?", args: [String(r.id)] });
    }
  }
  return cleaned;
}
