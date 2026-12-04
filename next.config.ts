import type { NextConfig } from "next";

// 开发模式下允许跨域访问 /_next/* 等 dev 资源的主机（Next 默认只信任 localhost）。
// 通过局域网 IP 或远程 IP 访问 dev server 时，需把该主机写进列表，否则
// HMR / React Refresh 请求会被拦截并输出 "Cross-origin request blocked" 警告。
// 可用环境变量 ALLOWED_DEV_ORIGINS 追加，逗号分隔，例如 "192.168.1.10,foo.local"。
const allowedDevOrigins = [
  "47.95.227.51",
  ...(process.env.ALLOWED_DEV_ORIGINS?.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean) ?? []),
];

const nextConfig: NextConfig = {
  allowedDevOrigins,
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
