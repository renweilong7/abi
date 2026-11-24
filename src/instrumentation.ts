/**
 * 应用启动钩子：升级老版本数据库结构，并清理历史遗留的「机翻」资产名。
 * 只在 Node 运行时执行一次，失败不影响服务启动。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { migrate, cleanMachineTranslatedNames } = await import("./server/db/migrate");
    const applied = await migrate();
    const cleaned = await cleanMachineTranslatedNames(false);
    if (applied.length > 0 || cleaned.length > 0) {
      console.log(`[abi] 已升级数据库结构: ${applied.join(", ") || "无"}；清理自动生成名称 ${cleaned.length} 条`);
    }
  } catch (e) {
    // 首次启动数据库可能还不存在，交给 npm run db:seed 创建
    if (!/no such table/i.test((e as Error).message)) console.warn("[abi] 启动迁移跳过:", (e as Error).message);
  }
}
