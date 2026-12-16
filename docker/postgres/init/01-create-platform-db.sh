#!/bin/sh
set -eu

# 只在 postgres 数据卷首次初始化时执行。
# 用 POSTGRES_USER（超级用户）创建只属于平台库的应用账号与 abi 数据库；
# 结果工作区 mcp_workspace 由 compose 的 workspace-init 服务另行创建。
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=abi_password="$ABI_DB_PASSWORD" <<'SQL'
CREATE ROLE abi LOGIN PASSWORD :'abi_password';
CREATE DATABASE abi OWNER abi;
SQL
