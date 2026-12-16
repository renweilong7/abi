/**
 * 平台级可配置项（检索 TopN 等）
 *
 * 设计：
 *   - 存 app_settings 表，值为 JSON；读路径带进程内缓存（问数热路径每轮都要读）
 *   - 所有取值都经过 clamp/校验，非法值回落到默认 —— 配置错不能把问数搞挂
 *   - 写路径负责失效缓存
 *
 * 注意：这里只放「运行期可调、不改变数据语义」的参数。
 * 会影响安全边界的（如行级过滤规则）不属于配置，属于治理资产，不放这里。
 */
import { db } from "@/server/db";
import { appSettings } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { parseJson, toJson, nowSeconds } from "@/lib/utils";

/** 检索 TopN 的允许范围：过小会漏表，过大让 prompt 膨胀、模型反而选不准 */
export const RECALL_MAX_TABLES_MIN = 1;
export const RECALL_MAX_TABLES_MAX = 20;
export const RECALL_MAX_TABLES_DEFAULT = 6;

export type RecallSettings = {
  /** 检索返回的候选表上限（TopN） */
  maxTables: number;
};

export type AppSettings = {
  recall: RecallSettings;
};

export const DEFAULT_SETTINGS: AppSettings = {
  recall: { maxTables: RECALL_MAX_TABLES_DEFAULT },
};

const SETTINGS_KEY = "app";

/** 进程内缓存：问数每轮都要读，避免每次都打库 */
let cache: { value: AppSettings; at: number } | null = null;
const CACHE_TTL_MS = 5_000;

export function clampMaxTables(n: unknown): number {
  // 注意：Number(null) === 0、Number("") === 0，不能当成「用户填了 0」，
  // 这些都属于「没给值」，应当回落默认，而不是被抬到下限。
  if (n === null || n === undefined || n === "") return RECALL_MAX_TABLES_DEFAULT;
  if (typeof n === "boolean") return RECALL_MAX_TABLES_DEFAULT;
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return RECALL_MAX_TABLES_DEFAULT;
  return Math.min(RECALL_MAX_TABLES_MAX, Math.max(RECALL_MAX_TABLES_MIN, v));
}

/** 把库里存的原始 JSON 归一化成合法设置（缺失/脏数据都回落默认） */
export function normalizeSettings(raw: unknown): AppSettings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const recall = (o.recall && typeof o.recall === "object" ? o.recall : {}) as Record<string, unknown>;
  return {
    recall: {
      maxTables: clampMaxTables(recall.maxTables ?? DEFAULT_SETTINGS.recall.maxTables),
    },
  };
}

/** 读取当前生效的设置（带缓存） */
export async function getSettings(): Promise<AppSettings> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.value;
  try {
    const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).limit(1);
    const value = normalizeSettings(parseJson<unknown>(row?.value ?? "{}", {}));
    cache = { value, at: now };
    return value;
  } catch {
    // 表还没建（老库尚未重启应用启动钩子）/ 库不可用：不阻塞问数，先用默认值
    return DEFAULT_SETTINGS;
  }
}

/**
 * 确保 app_settings 表存在。
 *
 * 正常路径由 instrumentation 的 ensureSchema 建表；
 * 这里兜底是为了「部署后不重启也能用」，避免第一次保存设置就报 no such table。
 */
async function ensureSettingsTable(): Promise<void> {
  const { client } = await import("@/server/db");
  await client.execute(
    `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '{}',
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT (FLOOR(EXTRACT(EPOCH FROM NOW()))::INTEGER)
    )`,
  );
}

/** 只取检索相关设置（热路径用） */
export async function getRecallSettings(): Promise<RecallSettings> {
  return (await getSettings()).recall;
}

/** 保存（部分更新），并失效缓存 */
export async function saveSettings(
  patch: { recall?: { maxTables?: number } },
  actor = "",
): Promise<AppSettings> {
  const cur = await getSettings();
  const next: AppSettings = {
    recall: {
      maxTables:
        patch.recall?.maxTables !== undefined ? clampMaxTables(patch.recall.maxTables) : cur.recall.maxTables,
    },
  };
  const value = toJson(next);
  await ensureSettingsTable();
  const existing = await db.select({ key: appSettings.key }).from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).limit(1);
  if (existing.length > 0) {
    await db
      .update(appSettings)
      .set({ value, updatedBy: actor, updatedAt: nowSeconds() })
      .where(eq(appSettings.key, SETTINGS_KEY));
  } else {
    await db.insert(appSettings).values({ key: SETTINGS_KEY, value, updatedBy: actor, updatedAt: nowSeconds() });
  }
  cache = { value: next, at: Date.now() };
  return next;
}

/** 供测试与多实例场景：清掉进程内缓存 */
export function invalidateSettingsCache() {
  cache = null;
}
