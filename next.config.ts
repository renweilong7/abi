import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@libsql/client",
    "libsql",
    "mysql2",
    "pg",
    "@clickhouse/client",
    "better-sqlite3",
  ],
  experimental: {
    // 大模型生成的 SQL 与结果集较大，问数接口无需 body 限制放宽
    serverActions: { bodySizeLimit: "2mb" },
  },
};

export default nextConfig;
