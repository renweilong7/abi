/**
 * 结果工作区配置（管理员）
 *
 *   GET  /api/admin/workspace   当前状态（脱敏）+ 连通性
 *   PUT  /api/admin/workspace   保存连接串（加密落库），立即生效，无需重启
 *   POST /api/admin/workspace   用**未保存**的连接串试连（保存前先验，避免存进去一个连不上的）
 *
 * 权限：`settings:write`，与「系统设置」同一权限点。
 *
 * 安全：
 *   - 连接串里含密码，只**写不读**：GET 永不返回明文，PUT 后也只回显脱敏形态
 *   - 落库前 `encrypt()`，与数据源密码同一套密钥
 *   - 所有写操作进审计（谁在什么时候改了哪一项）
 */
import { NextRequest } from "next/server";
import { Client } from "pg";
import { requirePermission, can } from "@/server/auth";
import { fail, handle, json } from "@/server/http";
import { z } from "zod";
import { logAudit } from "@/server/audit";
import {
  getWorkspaceConfig,
  maskUrl,
  saveWorkspaceConfig,
  validatePgUrl,
  workspaceStatusView,
} from "@/server/workspace/config";
import { pingWorkspace, workspaceStatus } from "@/server/workspace/pool";

export const dynamic = "force-dynamic";

/** 空串合法（表示清空）；非空必须像 postgres URL */
const urlField = z
  .string()
  .max(2048)
  .refine((v) => v === "" || validatePgUrl(v).ok, { message: "连接串格式不对（postgres://user:pass@host:5432/dbname）" });

const saveInput = z
  .object({
    /** 不传 = 不修改；"" = 清空；其它 = 覆盖 */
    writerUrl: urlField.optional(),
    runnerUrl: urlField.optional(),
    database: z.string().max(128).optional(),
    schema: z.string().max(64).optional(),
  })
  .strict();

export async function GET() {
  return handle(async () => {
    const user = await requirePermission("settings:write");
    const [view, cfg, status, ping] = await Promise.all([
      workspaceStatusView(),
      getWorkspaceConfig(),
      workspaceStatus(),
      pingWorkspace(),
    ]);
    return Response.json({
      view,
      /** 当前是否可用（含 runner）；不可用时 reason 说明缺什么 */
      enabled: status.enabled,
      reason: status.reason ?? "",
      ping,
      /** 只读回显用的脱敏串：设置页要把「已配置」显示出来，但绝不回传明文 */
      writerUrlMasked: maskUrl(cfg.writerUrl),
      runnerUrlMasked: maskUrl(cfg.runnerUrl),
      canEdit: can(user, "settings:write"),
    });
  });
}

export async function PUT(req: NextRequest) {
  return handle(async () => {
    const user = await requirePermission("settings:write");
    const body = saveInput.parse(await json(req));

    const before = await getWorkspaceConfig();
    await saveWorkspaceConfig(body, user.email ?? user.id);

    // 一次同时配了 writer 与 runner 才算「完整」，避免只配一半以为自己配好了
    const after = await getWorkspaceConfig();
    await logAudit({
      userId: user.id,
      actorName: user.name ?? user.email,
      action: "workspace.config",
      targetType: "workspace",
      targetId: after.database || "unknown",
      detail: JSON.stringify({
        writerChanged: body.writerUrl !== undefined,
        runnerChanged: body.runnerUrl !== undefined,
        // 只记改没改，不记内容（连接串含密码）
        before: { writer: maskUrl(before.writerUrl), runner: maskUrl(before.runnerUrl) },
        after: { writer: maskUrl(after.writerUrl), runner: maskUrl(after.runnerUrl) },
      }).slice(0, 2000),
    });

    const [status, ping] = await Promise.all([workspaceStatus(), pingWorkspace()]);
    return Response.json({
      ok: true,
      enabled: status.enabled,
      reason: status.reason ?? "",
      ping,
      view: await workspaceStatusView(),
    });
  });
}

/**
 * 试连：不落库，用**这次传来的**连接串连一下 `run_cache`。
 *
 * 为什么要单独一个动作：保存后才发现连不上，管理员只能反复改、反复猜。
 * 这里立刻给出「能不能连、缺不缺 schema、账号有没有权限」。
 */
export async function POST(req: NextRequest) {
  return handle(async () => {
    await requirePermission("settings:write");
    const body = z.object({ url: z.string().max(2048) }).parse(await json(req));
    const v = validatePgUrl(body.url);
    if (!v.ok) return fail(400, v.message);

    const started = Date.now();
    const client = new Client({ connectionString: body.url, connectionTimeoutMillis: 8_000 });
    try {
      await client.connect();
      // 三个检查点，失败信息要能直接告诉管理员该做什么
      const who = await client.query<{ user: string; db: string }>("SELECT current_user AS user, current_database() AS db");
      const schema = await client.query<{ ok: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'run_cache') AS ok",
      );
      return Response.json({
        ok: true,
        latencyMs: Date.now() - started,
        user: who.rows[0]?.user ?? "",
        database: who.rows[0]?.db ?? "",
        hasSchema: schema.rows[0]?.ok === true,
        hint: schema.rows[0]?.ok
          ? "连接成功"
          : "连接成功但缺少 run_cache schema：先跑 npm run db:workspace 初始化",
      });
    } catch (e) {
      return Response.json({ ok: false, error: (e as Error).message.slice(0, 300) }, { status: 200 });
    } finally {
      await client.end().catch(() => {});
    }
  });
}
