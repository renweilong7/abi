import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "./schema";
import path from "node:path";

const DB_FILE = process.env.ABI_DB_FILE ?? "data/abi.db";

/** 相对路径统一以项目根目录为准，避免不同 cwd 打开不同的库 */
function resolveUrl(raw: string): string {
  if (!raw.startsWith("file:") || raw.startsWith("file:/") || raw.startsWith("file://")) return raw;
  const rel = raw.slice("file:".length);
  return `file:${path.resolve(/* turbopackIgnore: true */ process.cwd(), rel)}`;
}

function makeClient(): Client {
  const url = resolveUrl(process.env.ABI_DB_URL ?? `file:${DB_FILE}`);
  return createClient({ url, authToken: process.env.ABI_DB_TOKEN });
}

// Next.js dev 下模块会被反复求值，挂到 globalThis 上复用连接
const globalForDb = globalThis as unknown as { __abiClient?: Client };

export const client: Client = globalForDb.__abiClient ?? makeClient();
if (process.env.NODE_ENV !== "production") globalForDb.__abiClient = client;

export const db = drizzle(client, { schema });
export { schema };
