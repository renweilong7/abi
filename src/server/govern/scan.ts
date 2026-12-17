/**
 * 扫描入库：表 / 字段 → 数据目录。
 *
 * - 首次扫描写入，再次扫描增量更新（保留人工填写的 displayName / description / owner）
 * - **不做业务域推断**：业务域已改为由字段标签单向推导（列 → 表），
 *   `objects.domain` 关闭写入口，仅保留历史值供只读展示。
 * - 源端已删除的表标记 missing=1，不物理删除，避免治理资产（指标、术语绑定）丢失
 * - 可选开启画像（profile），对每张表做 LIMIT 采样，补充空值率、基数、样例值
 */
import { db } from "@/server/db";
import { objects, nativeFields, scanRuns, datasources } from "@/server/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { newId, nowSeconds, parseJson, toJson } from "@/lib/utils";
import { upsertNativeField, deleteNativeFieldOfColumn, fieldIdOfColumn } from "@/server/fields/sync";
import { loadColumnsOfObjects } from "@/server/fields/read";
import { isNoiseTable, qualify, type Dialect, type TableMeta } from "@/server/connectors";
import { getDriver } from "@/server/connectors/pool";
import { classifyColumn, guessColumnRole, guessSemanticType, nameFromComment, type SemanticType } from "./profile";
import { syncForeignKeys, tableIdMap } from "./relations";
import { refreshChartHealth } from "@/server/dashboard/health";

export type ScanOptions = {
  profile?: boolean;
  includeNoise?: boolean;
  maxProfileTables?: number;
  /** 只扫描指定库/Schema（数据源下新增库时使用） */
  library?: string;
};

export type ScanSummary = {
  scanId: string;
  tablesFound: number;
  tablesAdded: number;
  tablesRemoved: number;
  columnsFound: number;
  profiledTables: number;
  /** 本次从源库外键新同步的关联关系条数 */
  relationsAdded: number;
  /** 主动看板健康检查：检查的图表数 / 标记失效的图表数 */
  chartsChecked?: number;
  chartsInvalidated?: number;
  durationMs: number;
  log: string[];
};

export async function scanDatasource(datasourceId: string, opts: ScanOptions = {}): Promise<ScanSummary> {
  const start = Date.now();
  const scanId = newId("scan");
  const log: string[] = [];
  const logStep = (s: string) => log.push(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
  /** 本次扫描中可能影响图表的表：被标 missing，或删除了字段 */
  const healthAffected = new Map<string, { schema: string; name: string }>();

  await db.insert(scanRuns).values({
    id: scanId,
    datasourceId,
    status: "running",
    mode: opts.profile ? "profile" : "metadata",
    startedAt: nowSeconds(),
  });

  try {
    const src = await getDriver(datasourceId);
    logStep(`已连接数据源「${src.name}」(${src.type})`);
    const allTables = await src.driver.introspect({ library: opts.library });
    logStep(`读取到 ${allTables.length} 张表/视图${opts.library ? `（库：${opts.library}）` : ""}`);

    const tables = opts.includeNoise ? allTables : allTables.filter((t) => !isNoiseTable(t.name));

    // ---- 已有目录项
    const existing = await db.select().from(objects).where(eq(objects.datasourceId, datasourceId));
    const existingKey = new Map(existing.map((o) => [`${o.schemaName}.${o.name}`, o]));
    let added = 0;
    let profiled = 0;
    let colCount = 0;
    let relationsAdded = 0;

    for (const t of tables.slice(0, 500)) {
      const key = `${t.schema}.${t.name}`;
      const prev = existingKey.get(key);
      let objectId = prev?.id;
      const base = {
        schemaName: t.schema,
        name: t.name,
        kind: t.kind,
        // 注释以引擎为准（ClickHouse / PostgreSQL 的 COMMENT 常被当作业务名维护），
        // 但人工改过（与上次同步值不同）就保留人工版本
        comment: prev && prev.comment && prev.comment !== prev.syncedComment ? prev.comment : t.comment,
        rowCount: t.rowCount ?? prev?.rowCount ?? null,
        sizeBytes: t.sizeBytes ?? prev?.sizeBytes ?? null,
        lastSyncedAt: nowSeconds(),
        syncedComment: t.comment,
        missing: 0,
      };

      if (prev) {
        await db
          .update(objects)
          .set({
            ...base,
            // 显示名只来自人工填写，或引擎注释里的业务名；绝不对表名做「机翻」
            displayName: prev.displayName || nameFromComment(base.comment),
          })
          .where(eq(objects.id, prev.id));
        existingKey.delete(key);
      } else {
        objectId = newId("obj");
        await db.insert(objects).values({
          id: objectId,
          datasourceId,
          ...base,
          // 首次扫描：优先使用引擎注释中的业务名，没有则留空（表名原样展示）
          displayName: nameFromComment(base.comment),
          description: "",
          popularity: 0,
        });
        added++;
      }

      /**
       * 上一版扫描结果从**权威源** `fields` 读，不再读 `columns`。
       * `columns` 已退出历史（见 db/migrate.ts 的 dropColumnsTable），
       * 原生字段的唯一存储是 `fields` + `native_fields`。
       */
      const prevCols = await loadColumnsOfObjects([objectId!]);
      const prevColMap = new Map(prevCols.map((c) => [c.name, c]));
      for (const c of t.columns) {
        const prevCol = prevColMap.get(c.name);
        const semanticType = prevCol?.semanticType && prevCol.semanticType !== "unknown"
          ? prevCol.semanticType
          : guessSemanticType(c.name, c.dataType, c.isPk);
        const cls = classifyColumn(c.name, c.comment || prevCol?.comment || "");
        const values = {
          name: c.name,
          position: c.position,
          dataType: c.dataType,
          semanticType,
          // 首次扫描按语义类型给默认角色；已人工设置的保持不变
          role: prevCol?.role && prevCol.role !== "none" ? prevCol.role : guessColumnRole(semanticType as SemanticType),
          comment: prevCol?.comment || c.comment,
          displayName: prevCol?.displayName || "",
          classification: prevCol?.classification && prevCol.classification !== "none" ? prevCol.classification : cls.classification,
          isPk: c.isPk ? 1 : 0,
          isNullable: c.nullable ? 1 : 0,
        };
        /** 列 id 由物理位置以外的稳定规则推导，见 fields/sync.ts 的 fieldIdOfColumn */
        const colId = prevCol?.id ?? newId("col");
        await upsertNativeField(objectId!, colId, values);
        colCount++;
      }
      // 源端已删除的字段
      const currentNames = new Set(t.columns.map((c) => c.name));
      for (const pc of prevCols) {
        if (!currentNames.has(pc.name)) {
          await deleteNativeFieldOfColumn(pc.id);
          healthAffected.set(`${t.schema}.${t.name}`.toLowerCase(), { schema: t.schema, name: t.name });
        }
      }
    }

    // ---- 剩余 existing 即源端已删除
    let removed = 0;
    // 只把「本次扫描范围内」的表标记为删除：
    // 按库扫描时，其他库的表不在本次结果里，不能被误删
    const scoped = opts.library
      ? Array.from(existingKey.values()).filter((o) => o.schemaName === opts.library)
      : Array.from(existingKey.values());
    const goneIds = scoped.map((o) => o.id);
    if (goneIds.length > 0) {
      await db.update(objects).set({ missing: 1 }).where(inArray(objects.id, goneIds));
      removed = goneIds.length;
      for (const o of scoped) {
        healthAffected.set(`${o.schemaName}.${o.name}`.toLowerCase(), { schema: o.schemaName, name: o.name });
      }
      logStep(`${removed} 张表在源端已不存在，标记为 missing`);
    }

    // ---- 关联关系：把源库物理外键同步过来（人工维护的关系不受影响）
    try {
      const ids = await tableIdMap(datasourceId);
      const fk = await syncForeignKeys(datasourceId, allTables, ids);
      if (fk.created > 0) logStep(`从源库外键同步到 ${fk.created} 条关联关系`);
      if (fk.disabled > 0) logStep(`${fk.disabled} 条外键关系在源端已移除，已停用`);
      if (fk.skipped > 0) logStep(`${fk.skipped} 条外键的对端表不在本次扫描范围，已跳过`);
      relationsAdded = fk.created;
    } catch (e) {
      logStep(`外键同步失败（不影响本次扫描）：${(e as Error).message}`);
    }

    // ---- 画像
    if (opts.profile) {
      const limit = opts.maxProfileTables ?? 30;
      const candidates = tables.filter((t) => t.kind === "table").slice(0, limit);
      for (const t of candidates) {
        try {
          await profileTable(datasourceId, src.dialect, t);
          profiled++;
        } catch (e) {
          logStep(`画像失败 ${t.name}: ${(e as Error).message}`);
        }
      }
      logStep(`完成 ${profiled} 张表的字段画像`);
    }

    let chartsChecked = 0;
    let chartsInvalidated = 0;
    if (healthAffected.size > 0) {
      try {
        const health = await refreshChartHealth({
          datasourceId,
          affectedTables: [...healthAffected.values()],
        });
        chartsChecked = health.checked;
        chartsInvalidated = health.invalidated;
        if (health.checked > 0) {
          logStep(`看板健康检查：检查 ${health.checked} 张图，标记失效 ${health.invalidated} 张`);
        }
      } catch (e) {
        // 健康检查失败不能把扫描标成失败
        logStep(`看板健康检查失败（不影响扫描）：${(e as Error).message}`);
      }
    }

    const durationMs = Date.now() - start;
    await db
      .update(scanRuns)
      .set({
        status: "success",
        tablesFound: tables.length,
        tablesAdded: added,
        tablesRemoved: removed,
        columnsFound: colCount,
        profiledTables: profiled,
        message: "扫描完成",
        log: toJson(log),
        finishedAt: nowSeconds(),
      })
      .where(eq(scanRuns.id, scanId));
    await db
      .update(datasources)
      .set({ lastScanAt: nowSeconds(), status: "ok", statusMessage: "" })
      .where(eq(datasources.id, datasourceId));
    logStep("扫描完成");

    return {
      scanId,
      tablesFound: tables.length,
      tablesAdded: added,
      tablesRemoved: removed,
      columnsFound: colCount,
      profiledTables: profiled,
      relationsAdded,
      chartsChecked,
      chartsInvalidated,
      durationMs,
      log,
    };
  } catch (e) {
    const msg = (e as Error).message;
    await db
      .update(scanRuns)
      .set({ status: "failed", message: msg, log: toJson(log), finishedAt: nowSeconds() })
      .where(eq(scanRuns.id, scanId));
    await db
      .update(datasources)
      .set({ status: "error", statusMessage: msg })
      .where(eq(datasources.id, datasourceId));
    throw e;
  }
}

/** 采样画像：空值率 / 基数 / 最小最大值 / 样例值 */
async function profileTable(datasourceId: string, dialect: string, t: TableMeta) {
  const src = await getDriver(datasourceId);
  const table = qualify(dialect as Dialect, t.schema, t.name);
  const sampleSql = `SELECT * FROM ${table} LIMIT 200`;
  const sample = await src.driver.execute(sampleSql, { timeoutMs: 30_000, maxRows: 200 });
  const rows = sample.rows;
  const total = rows.length || 1;
  /**
   * 采样统计写到 `native_fields.stats`（原生字段的物理事实之一）。
   * 历史实现写的是 `columns.stats`——而 `native_fields.stats` 从建表起就没有任何写入方，
   * 一直是 `"{}"`，于是「样例值命中加分」在切到 `fields` 之后会静默失效。
   */
  const dbCols = await loadColumnsOfObjects([(await findObjectId(datasourceId, t)) ?? ""]);
  for (const c of dbCols) {
    const values = rows.map((r) => Object.entries(r).find(([k]) => k.toLowerCase() === c.name.toLowerCase())?.[1]);
    const present = values.filter((v) => v !== null && v !== undefined);
    const distinct = new Set(present.map((v) => String(v))).size;
    const numeric = present.map(Number).filter((n) => Number.isFinite(n));
    const stats = {
      sampled: rows.length,
      nullRatio: rows.length ? 1 - present.length / total : 0,
      distinct,
      distinctRatio: present.length ? distinct / present.length : 0,
      min: numeric.length === present.length && numeric.length ? Math.min(...numeric) : present.length ? String(sortMin(present)) : null,
      max: numeric.length === present.length && numeric.length ? Math.max(...numeric) : present.length ? String(sortMax(present)) : null,
      samples: Array.from(new Set(present.map((v) => String(v)))).slice(0, 5),
    };
    await db
      .update(nativeFields)
      .set({ stats: toJson(stats) })
      .where(eq(nativeFields.fieldId, fieldIdOfColumn(c.id)));
  }
}

function sortMin(v: unknown[]): unknown {
  return [...v].sort((a, b) => String(a).localeCompare(String(b)))[0];
}
function sortMax(v: unknown[]): unknown {
  return [...v].sort((a, b) => String(b).localeCompare(String(a)))[0];
}

async function findObjectId(datasourceId: string, t: TableMeta): Promise<string | null> {
  const [row] = await db
    .select({ id: objects.id })
    .from(objects)
    .where(and(eq(objects.datasourceId, datasourceId), eq(objects.name, t.name)))
    .limit(1);
  return row?.id ?? null;
}

export function readStats(raw: string) {
  return parseJson<Record<string, unknown>>(raw, {});
}
