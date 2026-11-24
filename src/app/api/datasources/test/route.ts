import { NextRequest } from "next/server";
import { openDriver } from "@/server/connectors";
import { datasourceInput } from "@/server/validation";
import { requirePermission } from "@/server/auth";
import { handle, json } from "@/server/http";

/** 新增数据源之前的连通性测试（不落库） */
export async function POST(req: NextRequest) {
  return handle(async () => {
    await requirePermission("source:write");
    const input = datasourceInput.parse(await json(req));
    const driver = await openDriver(input.type, {
      host: input.host,
      port: input.port,
      database: input.database,
      username: input.username,
      password: input.password,
      ssl: input.ssl,
    });
    try {
      const r = await driver.test();
      return Response.json(r);
    } finally {
      driver.close();
    }
  });
}
