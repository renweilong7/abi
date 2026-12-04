# data 目录

- `abi.db`：ABI 平台元数据库（用户名、权限、目录、治理资产、问数记录）
- `demo.db`：演示用业务库（SQLite），被登记为一个数据源
- `eval/ecom-ability.db`：评测专用平台库，由 `db/ecom/eval/setup.ts` 生成（每次运行重建，不入库）

本目录下的 `*.db` 均在 `.gitignore` 中排除，请勿提交。

重新初始化：`npm run db:reset`
