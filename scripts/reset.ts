/**
 * 清库重建：删除平台库与演示库后重新初始化。
 *
 * 这是唯一会丢失配置的入口，因此默认要求交互确认；
 * 自动化场景可传 --yes。
 */
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";

const ROOT = process.cwd();
const ABI_DB = path.join(ROOT, "data", "abi.db");
const DEMO_DB = path.join(ROOT, "data", "demo.db");

async function main() {
  const exists = existsSync(ABI_DB);
  if (exists && !process.argv.includes("--yes")) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = await rl.question(
      "⚠ 将删除 data/abi.db 与 data/demo.db，所有用户、数据源、权限、指标等配置都会丢失。\n  确认重建？输入 yes 继续：",
    );
    rl.close();
    if (ans.trim().toLowerCase() !== "yes") {
      console.log("已取消，数据未改动。");
      return;
    }
  }
  for (const f of [ABI_DB, DEMO_DB, `${ABI_DB}-shm`, `${ABI_DB}-wal`]) {
    if (existsSync(f)) rmSync(f);
  }
  console.log("已删除旧库，开始重新初始化…");
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("npx", ["tsx", "scripts/seed.ts"], { stdio: "inherit", cwd: ROOT });
  process.exit(r.status ?? 0);
}

main();
