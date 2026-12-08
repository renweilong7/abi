/**
 * 关联关系的「源库外键同步」。
 *
 * 设计要点：
 * 1. 物理外键只是关联关系的**一个来源**，同步时写 source='foreign_key' 并记下 constraint_name，
 *    人工在表详情里维护的关系（source='manual'）永远不会被扫描覆盖或删除。
 * 2. 幂等：同一 (左表,左列,右表,右列) 只在没有记录时才插入；人工删掉的外键关系不会再被扫描「复活」
 *    —— 删除时写入排除表（见 dismissForeignKey）。
 * 3. 源端删除的外键不会删除记录，只把 enabled 置 0，避免误伤人工调整过的内容。
 */
import { db } from "@/server/db";
import { objects, semanticRelations } from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { newId, nowSeconds } from "@/lib/utils";
import type { TableMeta } from "@/server/connectors";
import { parseCols, serializeCols } from "./relation-cols";

export type FkSyncResult = { created: number; skipped: number; disabled: number };

/**
 * 从本轮扫描结果里同步物理外键 → semantic_relations。
 *
 * @param datasourceId 数据源
 * @param tables       introspect 返回的表（含 foreignKeys）
 * @param tableIds     已知目录项的 `${schema}.${name}` → objectId（本轮扫描入库后的完整映射）
 */
export async function syncForeignKeys(
  datasourceId: string,
  tables: TableMeta[],
  tableIds: Map<string, string>,
  options: { actor?: string } = {},
): Promise<FkSyncResult> {
  const result: FkSyncResult = { created: 0, skipped: 0, disabled: 0 };

  // 外键同步只处理同库关系：两端同属 datasourceId，按左端过滤即可
  const existing = await db
    .select()
    .from(semanticRelations)
    .where(and(eq(semanticRelations.leftDatasourceId, datasourceId), eq(semanticRelations.rightDatasourceId, datasourceId)));
  // 边 key 用「表 + 规范化后的列数组」，复合键也唯一
  const edgeKey = (leftTableId: string, leftCols: string[], rightTableId: string, rightCols: string[]) =>
    `${leftTableId}|${serializeCols(leftCols)}|${rightTableId}|${serializeCols(rightCols)}`;
  const byEdge = new Map(
    existing.map((r) => [edgeKey(r.leftTableId, parseCols(r.leftColumn), r.rightTableId, parseCols(r.rightColumn)), r]),
  );
  // 人工明确删除过的外键（config 里记在 note 上不够稳，这里用 description 前缀标记）
  const dismissed = new Set(
    existing
      .filter((r) => r.source === "foreign_key" && r.enabled === 0 && r.description.startsWith("dismissed:"))
      .map((r) => r.constraintName),
  );

  const seenConstraints = new Set<string>();

  for (const t of tables) {
    if (!t.foreignKeys?.length) continue;
    const leftId = tableIds.get(`${t.schema}.${t.name}`);
    if (!leftId) continue;
    for (const fk of t.foreignKeys) {
      const rightId = tableIds.get(`${fk.refSchema}.${fk.refTable}`);
      // 对端表不在本次扫描范围（例如按库扫描时跨库外键）：跳过，留待全量扫描
      if (!rightId) {
        result.skipped++;
        continue;
      }
      seenConstraints.add(fk.constraintName);
      const cur = byEdge.get(edgeKey(leftId, fk.columns, rightId, fk.refColumns));
      if (cur) {
        // 已存在：若是被停用的外键关系且源端仍存在，说明是人工停用，保持不动
        if (cur.source === "foreign_key" && cur.enabled === 0 && !cur.description.startsWith("dismissed:")) {
          await db
            .update(semanticRelations)
            .set({ enabled: 1, updatedAt: nowSeconds() })
            .where(eq(semanticRelations.id, cur.id));
        }
        continue;
      }
      if (dismissed.has(fk.constraintName)) continue;
      await db.insert(semanticRelations).values({
        id: newId("rel"),
        // 外键只存在于同一库内：两端同库
        leftDatasourceId: datasourceId,
        leftTableId: leftId,
        leftColumn: serializeCols(fk.columns),
        rightDatasourceId: datasourceId,
        rightTableId: rightId,
        rightColumn: serializeCols(fk.refColumns),
        // 外键方向天然是「多 → 一」
        cardinality: "many_to_one",
        joinType: "left",
        enabled: 1,
        source: "foreign_key",
        constraintName: fk.constraintName,
        description: `源库外键 ${fk.constraintName}`.trim(),
        createdBy: options.actor ?? "system",
        createdAt: nowSeconds(),
        updatedAt: nowSeconds(),
      });
      result.created++;
    }
  }

  // 源端已删除的外键：停用而非删除
  for (const r of existing) {
    if (r.source !== "foreign_key" || r.enabled === 0) continue;
    if (!r.constraintName || seenConstraints.has(r.constraintName)) continue;
    await db
      .update(semanticRelations)
      .set({ enabled: 0, updatedAt: nowSeconds() })
      .where(eq(semanticRelations.id, r.id));
    result.disabled++;
  }

  return result;
}

/** 人工删除一条外键同步来的关系：删掉并记下约束名，后续扫描不再自动加回 */
export async function dismissForeignKey(datasourceId: string, relationId: string): Promise<boolean> {
  const [r] = await db
    .select()
    .from(semanticRelations)
    .where(
      and(
        eq(semanticRelations.id, relationId),
        eq(semanticRelations.leftDatasourceId, datasourceId),
      ),
    )
    .limit(1);
  if (!r) return false;
  if (r.source === "foreign_key") {
    await db
      .update(semanticRelations)
      .set({ enabled: 0, description: `dismissed:${r.constraintName}`, updatedAt: nowSeconds() })
      .where(eq(semanticRelations.id, r.id));
  } else {
    await db.delete(semanticRelations).where(eq(semanticRelations.id, r.id));
  }
  return true;
}

/** 读取某数据源下所有表的 `${schema}.${name}` → objectId 映射 */
export async function tableIdMap(datasourceId: string): Promise<Map<string, string>> {
  const rows = await db.select().from(objects).where(eq(objects.datasourceId, datasourceId));
  return new Map(rows.map((o) => [`${o.schemaName}.${o.name}`, o.id]));
}
