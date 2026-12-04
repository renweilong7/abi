import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { can, getSessionUser } from "@/server/auth";
import { TokensClient } from "./tokens-client";

export const dynamic = "force-dynamic";

/**
 * 访问令牌管理页（个人设置）
 *
 * MCP 地址根据当前请求的 Host 推导，用户复制出来的配置可以直接用。
 */
export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "ask:use")) redirect("/");

  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  const mcpUrl = `${proto}://${host}/api/mcp`;

  return (
    <div className="mx-auto max-w-4xl">
      <TokensClient mcpUrl={mcpUrl} />
    </div>
  );
}
