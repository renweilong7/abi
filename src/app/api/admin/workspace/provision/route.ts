/**
 * 结果工作区 · 一键初始化
 *
 *   POST /api/admin/workspace/provision
 *
 * 管理员只提供 PostgreSQL 的地址和管理账号密码，系统自己建库、建两个低权限角色、
 * 建 `run_cache` schema，然后把生成的 writer / runner 连接串加密落库。
 *
 * 安全边界：
 *   - 管理密码**只用于本次请求**，不落库、不进审计、不进日志
 *   - 需要 `settings:write`（与系统设置同一权限点）
 *   - 生产环境请通过 HTTPS 访问，避免管理密码在传输链路上暴露
 *   - 成功后会立刻做一次「runner 是否真的只读」校验，结果随响应返回
 */
import { NextRequest } from "next/server";
import { z } from "zod";
import { requirePermission } from "@/server/auth";
import { fail, handle, json } from "@/server/http";
import { logAudit } from "@/server/audit";
import {
  assertRunnerReadOnly,
  pingWorkspace,
  workspaceStatus,
} from "@/server/workspace/pool";
import { saveWorkspaceConfig, workspaceStatusView } from "@/server/workspace/config";
import { buildPostgresUrl, provisionWorkspace } from "@/server/workspace/provision";

export const dynamic = "force-dynamic";

const provisionInput = z
  .object({
    host: z
      .string()
      .trim()
      .min(1, "主机不能为空")
      .max(255)
      .refine((v) => !/[\s/?#@]/.test(v), "主机名不合法"),
    port: z.coerce.number().int().min(1).max(65535).default(5432),
    username: z.string().trim().min(1, "用户名不能为空").max(128),
    password: z.string().min(1, "密码不能为空").max(1024),
    /** 要创建 / 复用的结果库名，默认 mcp_workspace */
    database: z.string().trim().max(63).optional(),
    sslmode: z.enum(["disable", "prefer", "require"]).optional(),
  })
  .strict();

/** 把 pg 报错翻译成管理员能直接照做的提示；永远不把密码回显出去 */
function provisionFailure(e: unknown, password: string): Response {
  const code = (e as { code?: string }).code;
  let msg = (e as Error).message || "初始化失败";
  if (password) msg = msg.split(password).join("******");
  msg = msg.slice(0, 500);

  if (code === "28P01" || /password authentication failed/i.test(msg)) {
    return fail(400, "PostgreSQL 用户名或密码不正确");
  }
  if (code === "3D000") {
    return fail(400, "连不上 PostgreSQL：管理账号没有可用的默认库，请检查账号权限");
  }
  if (code === "42501" || /permission denied|must be superuser|are not a member/i.test(msg)) {
    return fail(
      400,
      "该账号没有初始化权限：需要超级用户，或同时具备 CREATEDB + CREATEROLE；" +
        "托管数据库不允许建库/建角色时，请改用下面「手动填写连接串」。",
    );
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timeout expired/i.test(msg)) {
    return fail(502, `连不上 PostgreSQL：${msg}`);
  }
  return fail(400, msg);
}

export async function POST(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("settings:write");
    const body = provisionInput.parse(await json(req));

    let adminUrl: string;
    try {
      adminUrl = buildPostgresUrl({
        host: body.host,
        port: body.port,
        username: body.username,
        password: body.password,
        database: "postgres",
        sslmode: body.sslmode,
      });
    } catch (e) {
      return fail(400, (e as Error).message);
    }

    let result;
    try {
      result = await provisionWorkspace({
        adminUrl,
        database: body.database,
        // 页面一键初始化必须重置密码，否则角色已存在时拿不到可用连接串
        resetExistingPasswords: true,
      });
    } catch (e) {
      return provisionFailure(e, body.password);
    }

    if (!result.writerUrl || !result.runnerUrl) {
      return fail(500, "初始化完成但没有拿到可用的连接串，请重试或改用手动配置");
    }

    await saveWorkspaceConfig(
      {
        writerUrl: result.writerUrl,
        runnerUrl: result.runnerUrl,
        database: result.database,
        schema: result.schema,
      },
      user.email ?? user.id,
    );

    await logAudit({
      userId: user.id,
      actorName: user.name ?? user.email,
      action: "workspace.provision",
      targetType: "workspace",
      targetId: result.database,
      // 只记结构变化，不记任何凭据
      detail: JSON.stringify({
        database: result.database,
        schema: result.schema,
        created: result.created,
        adminUser: body.username,
        host: body.host,
      }).slice(0, 2000),
    });

    const [status, ping, guard, view] = await Promise.all([
      workspaceStatus(),
      pingWorkspace(),
      assertRunnerReadOnly(),
      workspaceStatusView(),
    ]);

    return Response.json({
      ok: true,
      database: result.database,
      schema: result.schema,
      created: result.created,
      enabled: status.enabled,
      reason: status.reason ?? "",
      ping,
      guard,
      view,
    });
  });
}
