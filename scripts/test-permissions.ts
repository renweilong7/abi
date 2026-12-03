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
import { readFileSync } from "node:fs";
import { ALL_PERMISSIONS, PERMISSIONS } from "../src/server/validation";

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

/** 去掉行注释与块注释：只看真正会被执行的代码 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** 从 seed.ts 源码里抽出各角色的权限数组（它是唯一的内置角色定义处） */
function seedRolePermissions(): Record<string, string[]> {
  const src = readFileSync(new URL("./seed.ts", import.meta.url), "utf8");
  const block = /const perm = \{([\s\S]*?)\n  \};/.exec(src);
  assert.ok(block, "没找到 seed.ts 里的 perm 定义");
  const out: Record<string, string[]> = {};
  for (const m of block[1].matchAll(/(\w+):\s*(\[[\s\S]*?\]|"[^"]*"|Object\.keys\(PERMISSIONS\))/g)) {
    const [, key, raw] = m;
    // admin 用 "*" 表示全量，不是合法权限键，不参与逐键校验
    if (raw.trim() === '"*"') continue;
    if (raw.startsWith("Object.keys")) {
      out[key] = [...ALL_PERMISSIONS];
      continue;
    }
    out[key] = [...raw.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  }
  return out;
}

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

console.log("\n[seed 内置角色]");

test("seed 里出现的权限键全部是当前有效的", () => {
  const roles = seedRolePermissions();
  assert.ok(Object.keys(roles).length >= 4, `只解析到 ${Object.keys(roles).length} 个角色`);
  for (const [role, perms] of Object.entries(roles)) {
    const stale = perms.filter((p) => !valid.has(p));
    assert.equal(stale.length, 0, `角色 ${role} 含已下线的权限：${stale.join(", ")}`);
  }
});

test("每个内置角色至少有一个权限", () => {
  for (const [role, perms] of Object.entries(seedRolePermissions())) {
    assert.ok(perms.length > 0, `角色 ${role} 是空的`);
  }
});

test("「演示·全放行」覆盖全部权限（开源版开箱即用）", () => {
  const demo = seedRolePermissions().demo;
  assert.ok(demo, "seed 里没有 demo 角色");
  const missing = ALL_PERMISSIONS.filter((p) => !demo.includes(p));
  assert.equal(missing.length, 0, `demo 角色缺少：${missing.join(", ")}`);
});

test("受限角色不给管理类权限（最小权限不被破坏）", () => {
  const roles = seedRolePermissions();
  const adminOnly = ["user:write", "model:write", "settings:write"];
  for (const role of ["biz", "viewer"]) {
    for (const p of adminOnly) {
      assert.ok(!roles[role]?.includes(p), `${role} 不应拥有 ${p}`);
    }
  }
  assert.ok(!roles.viewer.includes("ask:use"), "只读访客不应能问数");
});

test("导出是独立权限，且不默认给只读访客", () => {
  assert.ok(valid.has("data:export"), "data:export 不在清单里");
  assert.ok(!seedRolePermissions().viewer.includes("data:export"), "只读访客不应能导出");
});

console.log("\n[seed 不再手抄权限清单]");

test("seed.ts 代码中没有残留的 glossary 权限键（注释里提及历史不算）", () => {
  const src = stripComments(readFileSync(new URL("./seed.ts", import.meta.url), "utf8"));
  assert.ok(!/glossary:(read|write)/.test(src), "seed.ts 仍引用已下线的 glossary:* 权限");
});

test("seed.ts 的权限来源是 validation.ts 的 PERMISSIONS", () => {
  const src = readFileSync(new URL("./seed.ts", import.meta.url), "utf8");
  assert.ok(src.includes("PERMISSIONS"), "seed.ts 应从 validation.ts 导入 PERMISSIONS");
});

console.log(`\n通过 ${passed} / ${passed + failed}`);
process.exit(failed > 0 ? 1 : 0);
