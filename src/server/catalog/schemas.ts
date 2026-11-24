import { db } from "@/server/db";
import { objects } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";

export type LibraryNode = { schema: string; tables: number; tablesWithPolicy: number };

/**
 * 数据源下的「库 / Schema」一层。
 * 不同引擎的分层概念不同，这里统一抽象为一个可展示、可计数的层级：
 *   ClickHouse → database（pd_shanxi / ods …）
 *   MySQL      → database（当前连接库）
 *   PostgreSQL → schema（public、业务 schema …）
 *   SQLite     → main
 */
export async function listLibraries(datasourceId: string, visible: Set<string>): Promise<LibraryNode[]> {
  const rows = await db
    .select({ schema: objects.schemaName, name: objects.name, id: objects.id })
    .from(objects)
    .where(and(eq(objects.datasourceId, datasourceId), eq(objects.missing, 0)));
  const map = new Map<string, LibraryNode>();
  for (const r of rows) {
    if (!visible.has(r.id)) continue;
    const node = map.get(r.schema) ?? { schema: r.schema, tables: 0, tablesWithPolicy: 0 };
    node.tables++;
    map.set(r.schema, node);
  }
  return Array.from(map.values()).sort((a, b) => a.schema.localeCompare(b.schema));
}

export type TableNode = {
  id: string;
  datasourceId: string;
  schema: string;
  name: string;
  kind: string;
  displayName: string;
  comment: string;
  domain: string;
  sensitivity: string;
  certified: boolean;
  rowCount: number | null;
  sizeBytes: number | null;
  timeDimension: string;
  columnCount: number;
  sensitiveColumns: number;
  qualityRules: number;
  metricCount: number;
  inSemanticLayer: boolean;
  lastSyncedAt: number;
};

/** 库下的表清单（带上治理状态，便于在库页直接判断哪些表还没配元数据） */
export async function listTables(datasourceId: string, schema: string, visible: Set<string>, extra: {
  colCount: Map<string, { n: number; sensitive: number }>;
  ruleCount: Map<string, number>;
  metricCount: Map<string, number>;
  semanticObjects: Set<string>;
}): Promise<TableNode[]> {
  const rows = await db
    .select()
    .from(objects)
    .where(and(eq(objects.datasourceId, datasourceId), eq(objects.schemaName, schema), eq(objects.missing, 0)));
  // 支持 * 兜底：库名兜底到全部
  const list = schema === "*" ? await db.select().from(objects).where(and(eq(objects.datasourceId, datasourceId), eq(objects.missing, 0))) : rows;
  return list
    .filter((o) => visible.has(o.id))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((o) => {
      const c = extra.colCount.get(o.id);
      return {
        id: o.id,
        datasourceId: o.datasourceId,
        schema: o.schemaName,
        name: o.name,
        kind: o.kind,
        displayName: o.displayName,
        comment: o.comment,
        domain: o.domain,
        sensitivity: o.sensitivity,
        certified: o.certified === 1,
        rowCount: o.rowCount,
        sizeBytes: o.sizeBytes,
        timeDimension: o.timeDimension,
        columnCount: c?.n ?? 0,
        sensitiveColumns: c?.sensitive ?? 0,
        qualityRules: extra.ruleCount.get(o.id) ?? 0,
        metricCount: extra.metricCount.get(o.id) ?? 0,
        inSemanticLayer: extra.semanticObjects.has(o.id),
        lastSyncedAt: o.lastSyncedAt,
      };
    });
}
