#!/usr/bin/env bash
# ABI 电商测试库 · 一键重建
#
#   db/ecom/reset.sh          # 建角色/建库（幂等）+ 建表 + 造数 + 刷新物化视图
#
# 默认对齐本机 Docker 里的 postgres（容器名 postgres，超级用户密码 admin）。
# 需要连别的实例时，先 export 下面这些变量再执行。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

CONTAINER="${CONTAINER-postgres}"           # 容器名；用本机 psql 时设为空串（CONTAINER= ）
DB_SUPER_USER="${DB_SUPER_USER:-postgres}"  # 建库用的超级用户
DB_SUPER_PASS="${DB_SUPER_PASS:-admin}"
DB_NAME="${DB_NAME:-abi_ecom_test}"
APP_USER="${APP_USER:-abi_ecom}"
APP_PASS="${APP_PASS:-abi_ecom_pwd}"

# 两种执行方式：docker exec 进容器，或直接用本机 psql
run_psql() { # $1 = 用户, $2 = 密码, 其余透传
  local user="$1" pass="$2"; shift 2
  if [ -n "$CONTAINER" ]; then
    docker exec -e PGPASSWORD="$pass" "$CONTAINER" psql -U "$user" "$@"
  else
    PGPASSWORD="$pass" psql -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" -U "$user" "$@"
  fi
}
psql_super() { run_psql "$DB_SUPER_USER" "$DB_SUPER_PASS" -d postgres "$@"; }
psql_app()   { run_psql "$APP_USER" "$APP_PASS" -d "$DB_NAME" "$@"; }
push_file() { # 把本地文件放进 psql 能读到的位置
  if [ -n "$CONTAINER" ]; then
    docker cp "$1" "$CONTAINER:$2" >/dev/null
    echo "$2"
  else
    echo "$1"
  fi
}

echo "▸ 1/4 建角色与数据库（幂等）"
psql_super -v ON_ERROR_STOP=1 -q -c "
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_USER}') THEN
    CREATE ROLE ${APP_USER} LOGIN PASSWORD '${APP_PASS}';
  END IF;
END\$\$;"

if [ "$(psql_super -tAc "SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}'")" != "1" ]; then
  psql_super -v ON_ERROR_STOP=1 -q -c "CREATE DATABASE ${DB_NAME} OWNER ${APP_USER} ENCODING 'UTF8' TEMPLATE template0"
fi
psql_super -v ON_ERROR_STOP=1 -q -c "GRANT CONNECT ON DATABASE ${DB_NAME} TO ${APP_USER}"

echo "▸ 2/4 建表（丢弃并重建 public schema，只影响 ${DB_NAME} 这一个库）"
SCHEMA_PATH="$(push_file "$ROOT/db/ecom/schema.sql" /tmp/ecom_schema.sql)"
psql_app -v ON_ERROR_STOP=1 -q -f "$SCHEMA_PATH" 2>&1 | grep -v -E '^(NOTICE|DETAIL|drop cascades)' || true

echo "▸ 3/4 造数"
PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGDATABASE="$DB_NAME" \
PGUSER="$APP_USER" PGPASSWORD="$APP_PASS" node "$ROOT/db/ecom/seed.mjs"

echo "▸ 4/4 刷新物化视图 + 统计信息"
psql_app -v ON_ERROR_STOP=1 -q -c "REFRESH MATERIALIZED VIEW mv_daily_sales;"
# 非超级用户执行裸 ANALYZE 会去碰系统表并刷一屏 WARNING，这里只针对本库自己的表
for tbl in $(psql_app -tAc "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"); do
  psql_app -v ON_ERROR_STOP=1 -q -c "ANALYZE \"${tbl}\";"
done
psql_app -v ON_ERROR_STOP=1 -q -c "ANALYZE mv_daily_sales;"

echo
cat <<INFO
✓ 完成。在 ABI「数据接入 → 新增数据源」里填：

   类型     PostgreSQL
   主机     ${PGHOST:-127.0.0.1}
   端口     ${PGPORT:-5432}
   数据库   ${DB_NAME}
   用户名   ${APP_USER}
   密码     ${APP_PASS}
   Schema   public
INFO
