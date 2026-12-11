/**
 * 应用启动钩子：建表 → 升级老库结构 → 校验 → 清理历史遗留的「机翻」资产名。
 *
 * 顺序很重要（早期版本缺了第一步，导致"补列"迁移在库尚未建表时静默失效）：
 *   1. ensureSchema —— CREATE TABLE IF NOT EXISTS，兜住全新库与缺表的老库
 *   2. migrate      —— 幂等补列（如 columns.aliases/keywords/tags）+ 基线数据
 *   3. verifySchema —— 把「代码期望的列」与「库里实际的列」对一遍；
 *                      有缺口就明确报出来，而不是让第一次查询 500
 *
 * 失败策略：**不再静默吞掉**。schema 与代码不一致时继续运行，只会把问题推迟成
 * 运行时的 "no such column"，那比启动期报错难排查得多。
 * 唯一的例外是「库还没初始化」——那是 npm run db:seed 的正常前置状态。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { client } = await import("./server/db");
    const { ensureSchema } = await import("./server/db/ddl");
    const { migrate, cleanMachineTranslatedNames, verifySchema } = await import("./server/db/migrate");
    const { recoverOrphanTurns } = await import("./server/agent/turns");

    // 首次启动库文件可能还不存在：先把表建出来，否则 migrate 的补列无从下手
    await ensureSchema((sql) => client.execute(sql));
    const applied = await migrate();
    const missing = await verifySchema();
    const cleaned = await cleanMachineTranslatedNames(false);
    /**
     * 上一进程留下的「正在跑」轮次一律收敛掉。
     *
     * 执行状态只在进程内存里；重启后没人能推进它们，不处理的话前端会一直
     * 显示「正在规划」，刷新也没用。放在启动期是安全的唯一时机 —— 此刻不可能
     * 有真正在跑的轮次。
     */
    const orphaned = await recoverOrphanTurns();
    if (orphaned > 0) console.log(`[abi] 已中断 ${orphaned} 个服务重启时遗留的轮次`);

    /**
     * 安全不变量：执行模型 SQL 的 runner 账号必须只读。
     * 「只有平台能写结果工作区」的最终防线在数据库授权上，这里启动时校验一次。
     */
    try {
      const { assertRunnerReadOnly } = await import("./server/workspace/pool");
      const guard = await assertRunnerReadOnly();
      if (guard.violations.length > 0) {
        console.error(
          `[abi] ⚠️ 结果工作区的只读账号权限过大，外部 Agent 可能直接写库：\n      ${guard.violations.join("\n      ")}\n` +
            `      请执行 REVOKE 收回：REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA run_cache FROM workspace_runner;` +
            ` REVOKE CREATE ON SCHEMA run_cache FROM workspace_runner;`,
        );
      } else if (guard.checked) {
        console.log("[abi] 结果工作区只读账号权限校验通过");
      }
    } catch (e) {
      console.error("[abi] 结果工作区权限校验失败（不影响启动）:", (e as Error).message);
    }

    if (applied.length > 0 || cleaned.length > 0) {
      console.log(`[abi] 已升级数据库结构: ${applied.join(", ") || "无"}；清理自动生成名称 ${cleaned.length} 条`);
    }
    if (missing.length > 0) {
      // 不抛错（避免整个应用起不来），但必须在终端里显眼
      console.error(
        `[abi] ⚠️ 数据库结构与代码不一致，缺列：${missing.join(", ")}\n` +
          `     相关页面会出现 "no such column"。请重启服务或执行 npm run db:seed 以重新迁移。`,
      );
    }
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (/no such table/i.test(msg)) {
      // 空库/尚未 seed：交给 npm run db:seed 创建，属正常情况
      console.log(`[abi] 启动迁移跳过（数据库未初始化）: ${msg}`);
      return;
    }
    // 其它失败：明确打印，不再静默
    console.error("[abi] 启动迁移失败:", msg);
  }
}
