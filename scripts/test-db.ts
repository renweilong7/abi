/**
 * DB 测试的隔离工具：每个测试脚本用一个独立 schema，而不是独立 SQLite 文件。
 *
 * 需要环境变量 `ABI_TEST_DB_URL`（或 `ABI_DB_URL`）指向一个**可建 schema 的测试库**。
 * 脚本开始前 drop + create schema，并让 `src/server/db` 通过 `ABI_DB_SCHEMA` 把
 * search_path 指到该 schema；这样测试之间不会互相看见表与数据。
 */
import { Client } from "pg";

function baseUrl(): string {
  const url = process.env.ABI_TEST_DB_URL ?? process.env.ABI_DB_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "需要 ABI_TEST_DB_URL（或 ABI_DB_URL）指向测试用 PostgreSQL 数据库；\n" +
        "示例：ABI_TEST_DB_URL=postgres://postgres:postgres@127.0.0.1:5432/abi_test npm test",
    );
  }
  // 让后续 import 的平台 db 模块用同一个库
  if (!process.env.ABI_DB_URL) process.env.ABI_DB_URL = url;
  return url;
}

export function schemaFor(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 48);
  if (!/^[A-Za-z_]/.test(clean)) throw new Error(`schema 名必须以字母或下划线开头：${name}`);
  return `test_${clean}`;
}

/** 创建（或重建）一个独立 schema，不改变当前进程的 search_path */
export async function resetSchema(name: string): Promise<string> {
  const schema = schemaFor(name);
  const c = new Client({ connectionString: baseUrl() });
  await c.connect();
  try {
    await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await c.query(`CREATE SCHEMA "${schema}"`);
  } finally {
    await c.end();
  }
  return schema;
}

/** 创建（或重建）一个独立 schema，并把当前进程的 ABI_DB_SCHEMA 指向它（名字避开 use*，否则 lint 当 React Hook） */
export async function setupTestSchema(name: string): Promise<string> {
  const schema = await resetSchema(name);
  process.env.ABI_DB_SCHEMA = schema;
  return schema;
}

/** 丢弃一个 schema（不关当前进程的连接池；给“父测试进程 + 子进程夹具”用） */
export async function dropSchema(schema?: string): Promise<void> {
  if (!schema) return;
  try {
    const c = new Client({ connectionString: baseUrl() });
    await c.connect();
    try {
      await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await c.end();
    }
  } catch {
    /* 清理失败不影响测试结论；残留 schema 下次运行会被重建 */
  }
}

/** 结束当前连接池并清理 schema（测试脚本末尾调用；失败也不该掩盖原始测试结果） */
export async function cleanupTestSchema(schema?: string): Promise<void> {
  try {
    const { closeDb } = await import("../src/server/db");
    await closeDb();
  } catch {
    /* 连接池可能还没建立 */
  }
  await dropSchema(schema);
}
