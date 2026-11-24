import { db } from "@/server/db";
import { datasources } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { decrypt } from "@/server/crypto";
import { openDriver, type ConnectionConfig, type Driver, type Dialect, type SourceType } from "./index";
import { parseJson } from "@/lib/utils";

export type DatasourceConfig = ConnectionConfig;

export function readConfig(raw: string): DatasourceConfig {
  const cfg = parseJson<Record<string, unknown>>(raw, {});
  return {
    host: String(cfg.host ?? ""),
    port: Number(cfg.port ?? 0) || undefined,
    database: String(cfg.database ?? ""),
    username: String(cfg.username ?? ""),
    password: decrypt(String(cfg.password ?? "")),
    ssl: Boolean(cfg.ssl),
    defaultSchema: String(cfg.defaultSchema ?? ""),
  };
}

/** 连接池缓存：同一数据源复用 driver，避免每次问数都建立连接 */
const pools = new Map<string, { driver: Driver; signature: string }>();

export function invalidateDatasource(id: string) {
  const hit = pools.get(id);
  if (hit) {
    try {
      hit.driver.close();
    } catch {
      /* ignore */
    }
    pools.delete(id);
  }
}

export type Resolved = { id: string; name: string; type: SourceType; dialect: Dialect; driver: Driver; config: DatasourceConfig };

export async function getDriver(datasourceId: string): Promise<Resolved> {
  const [ds] = await db.select().from(datasources).where(eq(datasources.id, datasourceId)).limit(1);
  if (!ds) throw new Error("数据源不存在");
  const cfg = readConfig(ds.config);
  const signature = JSON.stringify({ ...cfg, password: cfg.password ? "***" : "" });
  const cached = pools.get(ds.id);
  if (cached && cached.signature === signature) {
    return { id: ds.id, name: ds.name, type: ds.type as SourceType, dialect: cached.driver.dialect, driver: cached.driver, config: cfg };
  }
  invalidateDatasource(ds.id);
  const driver = await openDriver(ds.type as SourceType, cfg);
  pools.set(ds.id, { driver, signature });
  return { id: ds.id, name: ds.name, type: ds.type as SourceType, dialect: driver.dialect, driver, config: cfg };
}

/** 一次性驱动（扫描等长任务结束后立即关闭） */
export async function withDriver<T>(datasourceId: string, fn: (r: Resolved) => Promise<T>): Promise<T> {
  const r = await getDriver(datasourceId);
  return fn(r);
}
