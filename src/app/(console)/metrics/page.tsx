import { redirect } from "next/navigation";
import { db } from "@/server/db";
import { objects, datasources, fields } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { can, getSessionUser } from "@/server/auth";
import { loadAllDerivedFields } from "@/server/fields/store";
import { MetricsPage } from "./metrics-client";

/**
 * 指标中心：数据源是**派生字段**（`fields.kind = "derived"`）。
 *
 * 不再读旧的 `metrics` 表：那套「度量列 + 聚合方式 + 自由文本表达式」的模型已下线，
 * 指标的唯一形态是派生字段（见 docs/field-entity-design.md）。
 */
export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "metric:read")) redirect("/");

  const [derived, objs, dss] = await Promise.all([
    loadAllDerivedFields(),
    db.select().from(objects),
    db.select().from(datasources),
  ]);
  const objById = new Map(objs.map((o) => [o.id, o]));
  const dsName = new Map(dss.map((d) => [d.id, d.name]));

  /**
   * 指标涉及哪些表：由**输入的字段**决定（可能跨表）。
   * 这里一次把全部原生字段的「字段 id → 表名」取出来，避免逐个指标递归查库（N+1）。
   */
  const allNative = await db
    .select({ id: fields.id, objectId: fields.objectId })
    .from(fields)
    .where(eq(fields.kind, "native"));
  const objectOfField = new Map(allNative.map((f) => [f.id, f.objectId]));

  const items = derived.map((f) => {
    const inputTables = new Set<string>();
    for (const inp of f.derived?.inputs ?? []) {
      const oid = objectOfField.get(inp.fieldId);
      const o = oid ? objById.get(oid) : undefined;
      if (o) inputTables.add(o.name);
    }
    const names = [...inputTables];
    const firstObj = f.objectId ? objById.get(f.objectId) : undefined;
    return {
      id: f.id,
      objectId: f.objectId ?? null,
      key: f.key,
      displayName: f.displayName,
      dataType: f.dataType,
      enabled: f.enabled,
      code: f.derived?.code || "",
      status: (f.derived?.status ?? "draft") as "draft" | "certified" | "deprecated",
      unit: f.derived?.unit ?? "",
      folder: f.derived?.folder ?? "",
      owner: f.derived?.owner ?? "",
      description: f.derived?.description ?? "",
      format: f.derived?.formatOverride ?? "",
      tableName: firstObj?.name ?? "",
      datasourceName: firstObj ? dsName.get(firstObj.datasourceId) ?? "" : "",
      tableNames: names,
    };
  });

  return <MetricsPage items={items} canWrite={can(user, "metric:write")} />;
}
