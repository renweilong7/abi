/**
 * 权限清单一致性单测（无浏览器 / 无 LLM）
 *
 *   npx tsx scripts/test-permissions.ts
 *
 * 为什么需要这组测试：权限是**落库的 JSON 快照**（`roles.permissions`），而清单在代码里演进。
 * 两者一旦漂移，`can()` 只做包含判断、不会报错，症状只是「某个按钮点了没反应 / 某个接口 403」，
 * 或者反过来——已下线功能的废键一直挂在角色上，让人误以为还有那个能力。
 *
 * 实测过的漂移：术语链路下线后 `glossary:read/write` 仍留在每个角色里；
 * 新增的 `data:export` / `settings:write` 又没有一个角色拿到。
 */
import assert from "node:assert/strict";
import { ALL_PERMISSIONS, PERMISSIONS } from "../src/server/validation";
import { BUILTIN_ROLES } from "../src/server/builtin-roles";

let passed = 0;
let failed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

const valid = new Set<string>(ALL_PERMISSIONS);

const roles: Record<string, string[]> = Object.fromEntries(
  BUILTIN_ROLES.map((r) => [r.key, r.permissions] as [string, string[]]),
);

console.log("\n[权限清单]");

test("权限键集合非空且无重复", () => {
  assert.ok(ALL_PERMISSIONS.length > 0);
  assert.equal(new Set(ALL_PERMISSIONS).size, ALL_PERMISSIONS.length);
});

test("每个权限都有中文说明（管理页要展示）", () => {
  for (const p of ALL_PERMISSIONS) {
    assert.ok(PERMISSIONS[p as keyof typeof PERMISSIONS]?.length > 0, `${p} 缺说明`);
  }
});

console.log("\n[内置角色]");

test("内置角色权限键全部是当前有效的", () => {
  assert.ok(Object.keys(roles).length >= 4, `只定义了 ${Object.keys(roles).length} 个角色`);
  for (const [role, perms] of Object.entries(roles)) {
    const stale = perms.filter((p) => !valid.has(p));
    assert.equal(stale.length, 0, `角色 ${role} 含已下线的权限：${stale.join(", ")}`);
  }
});

test("每个内置角色至少有一个权限", () => {
  for (const [role, perms] of Object.entries(roles)) {
    assert.ok(perms.length > 0, `角色 ${role} 是空的`);
  }
});

test("管理员角色覆盖全部权限", () => {
  const admin = roles.admin;
  assert.ok(admin, "缺少 admin 角色");
  const missing = ALL_PERMISSIONS.filter((p) => !admin.includes(p));
  assert.equal(missing.length, 0, `admin 角色缺少：${missing.join(", ")}`);
});

test("受限角色不给管理类权限（最小权限不被破坏）", () => {
  const adminOnly = ["user:write", "model:write", "settings:write"];
  for (const role of ["biz_user", "viewer"]) {
    for (const p of adminOnly) {
      assert.ok(!roles[role]?.includes(p), `${role} 不应拥有 ${p}`);
    }
  }
  assert.ok(!roles.viewer.includes("ask:use"), "只读访客不应能问数");
});

test("导出是独立权限，且不默认给只读访客", () => {
  assert.ok(valid.has("data:export"), "data:export 不在清单里");
  assert.ok(!roles.viewer.includes("data:export"), "只读访客不应能导出");
});

test("代码沙箱是独立权限，不默认授予 analyst / biz_user / viewer", () => {
  assert.ok(valid.has("sandbox:use"), "sandbox:use 不在清单里");
  for (const role of ["analyst", "biz_user", "viewer"]) {
    assert.ok(!roles[role]?.includes("sandbox:use"), `${role} 不应默认拥有 sandbox:use`);
  }
  assert.ok(roles.admin.includes("sandbox:use"), "admin 角色应自动拥有 sandbox:use");
});

console.log(`\n通过 ${passed} / ${passed + failed}`);
process.exit(failed > 0 ? 1 : 0);
