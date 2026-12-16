/**
 * 创建（或重置）一个平台管理员账号
 *
 *   ABI_DB_URL=postgres://abi:...@host:5432/abi \
 *   npx tsx scripts/create-admin.ts --email admin@example.com
 *   # 不给 --password 时会生成一个随机密码并只打印一次
 *
 *   docker compose exec app npm run admin:create -- --email admin@example.com
 *
 * 该脚本会先确保平台库 schema 与内置角色已就绪（与启动钩子同一套 ensureSchema / migrate），
 * 再把账号设为管理员（isAdmin=1）并关联内置 admin 角色。
 */
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";

function argOf(name: string): string | undefined {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === `--${name}`) return argv[i + 1];
    if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
  }
  return undefined;
}

const email = (argOf("email") ?? process.env.ABI_ADMIN_EMAIL ?? "").trim().toLowerCase();
const name = (argOf("name") ?? process.env.ABI_ADMIN_NAME ?? "管理员").trim() || "管理员";
const givenPassword = argOf("password") ?? process.env.ABI_ADMIN_PASSWORD;
if (givenPassword && givenPassword.length < 6) {
  console.error("密码至少 6 位。");
  process.exit(1);
}
const password = givenPassword ?? randomBytes(18).toString("base64url");
const generated = !givenPassword;

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error("用法：npx tsx scripts/create-admin.ts --email <邮箱> [--name <姓名>] [--password <密码>]");
  console.error("也可用环境变量 ABI_ADMIN_EMAIL / ABI_ADMIN_NAME / ABI_ADMIN_PASSWORD。");
  process.exit(1);
}

const { db, pool, closeDb } = await import("../src/server/db");
const { users, roles, userRoles } = await import("../src/server/db/schema");
const { ensureSchema } = await import("../src/server/db/ddl");
const { migrate } = await import("../src/server/db/migrate");
const { hashPassword } = await import("../src/server/crypto");
const { newId, nowSeconds } = await import("../src/lib/utils");

await ensureSchema((sql) => pool.query(sql));
await migrate();

const now = nowSeconds();
const roleRows = await db.select().from(roles).where(eq(roles.key, "admin")).limit(1);
const adminRole = roleRows[0];
const [existing] = await db.select().from(users).where(eq(users.email, email)).limit(1);

let userId: string;
if (existing) {
  userId = existing.id;
  await db
    .update(users)
    .set({
      name,
      passwordHash: hashPassword(password),
      status: "active",
      isAdmin: 1,
    })
    .where(eq(users.id, userId));
  console.log(`已更新已有账号为管理员：${email}`);
} else {
  userId = newId("usr");
  await db.insert(users).values({
    id: userId,
    email,
    name,
    passwordHash: hashPassword(password),
    status: "active",
    isAdmin: 1,
    createdAt: now,
  });
  console.log(`已创建管理员：${email}`);
}

if (adminRole) {
  await db
    .insert(userRoles)
    .values({ userId, roleId: adminRole.id })
    .onConflictDoNothing();
}

await closeDb();

console.log(`\n登录后请立即修改密码。`);
if (generated) console.log(`初始密码（只显示一次）：${password}`);
