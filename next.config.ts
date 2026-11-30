import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@libsql/client",
    "libsql",
    "mysql2",
    "pg",
    "@clickhouse/client",
    "better-sqlite3",
    // Pi SDK（通用 Agent SDK）：纯 ESM 且体积大，交给 Node 直接 require/import，
    // 不参与 Next 的打包（否则其动态资源发现逻辑会被 tree-shake 掉）。
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-agent-core",
  ],
  experimental: {
    // 大模型生成的 SQL 与结果集较大，问数接口无需 body 限制放宽
    serverActions: { bodySizeLimit: "2mb" },
  },
};

export default nextConfig;
