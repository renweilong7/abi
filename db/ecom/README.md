# ABI 电商场景测试库

本地 PostgreSQL 上的一个**独立测试库**，用来验证 ABI 在电商场景下的扫描、治理与问数表现。
它刻意做成「真实电商数仓的形状」：维度 + 事实的多表结构、带业务注释的中文表字段、
脏数据与统计陷阱都齐了。

数据库：`abi_ecom_test`　主体：`abi_ecom`　Schema：`public`
ABI 平台自己的元数据库在 PostgreSQL（`ABI_DB_URL`）；评测业务库是另一套独立数据库，二者互不影响。

---

## 一、快速开始

```bash
db/ecom/reset.sh          # 建角色/建库（幂等）+ 建表 + 造数 + 刷新物化视图，约 20 秒
npx tsx db/ecom/verify-scan.ts   # 用 ABI 的 PG 驱动做一次真实扫描，确认元数据/外键/只读都正常
```

然后在 ABI 里「数据接入 → 新增数据源」：

| 字段 | 值 |
| --- | --- |
| 类型 | PostgreSQL |
| 主机 | `127.0.0.1` |
| 端口 | `5432` |
| 数据库 | `abi_ecom_test` |
| 用户名 | `abi_ecom` |
| 密码 | `abi_ecom_pwd` |
| Schema | `public` |

命令行直连：

```bash
docker exec -it postgres psql -U abi_ecom -d abi_ecom_test
```

> 默认对齐本机 Docker 里的 `postgres` 容器（超级用户 `postgres` / `admin`）。
> 换实例时用环境变量覆盖：`CONTAINER= DB_SUPER_USER=… DB_SUPER_PASS=… PGHOST=… ./db/ecom/reset.sh`。

---

## 二、文件

| 文件 | 作用 |
| --- | --- |
| `reset.sh` | 一键重建：角色、库、表、数据、物化视图、统计信息，全部幂等 |
| `schema.sql` | DDL（16 张表 + 1 视图 + 1 物化视图，**每张表每个字段都带 COMMENT**） |
| `seed.mjs` | 造数脚本，固定随机种子，结果可复现 |
| `verify-scan.ts` | 用 `src/server/connectors` 的真实驱动验证扫描结果 |

`schema.sql` 开头会 `DROP SCHEMA public CASCADE` —— **只会影响 `abi_ecom_test` 这一个库**。

---

## 三、数据规模

| 表 | 行数 | 说明 |
| --- | --- | --- |
| `fact_traffic` | ~99 万 | 会话级流量埋点，用于转化率/流量分析 |
| `fact_order_items` | ~10.6 万 | 订单明细，每行一个商品 |
| `fact_orders` | ~6.2 万 | 订单头，2024-01 ~ 2025-12 两年 |
| `fact_payments` | ~6.2 万 | 支付流水（含失败重试、少量缺流水） |
| `fact_inventory_snapshot` | ~6.2 万 | 每月末的 SKU × 仓库存快照 |
| `fact_coupon_usage` | ~1.5 万 | 优惠券核销 |
| `fact_returns` | ~1.8 千 | 退货退款 |
| `dim_customer` | 8 千 | 客户，含手机号/邮箱/身份证/地址 |
| `dim_product` | 520 | SKU，含成本价/标价 |
| `dim_*` 其余 | 5 ~ 40 | 区域/品牌/类目/渠道/仓库/支付方式/优惠券 |

## 四、表结构

```
                         dim_region ──┐
                    dim_brand ──┐     │
                 dim_category ──┤     │
                        dim_product   │
                     dim_channel ─────┤
                   dim_warehouse ─────┤
              dim_payment_method ─────┤
                        dim_coupon ───┼──┐
                                      │  │
  fact_orders ←── fact_order_items ───┘  │   （订单 ← 明细 ← 商品 ← 类目/品牌）
   ├── fact_payments  → dim_payment_method
   ├── fact_returns   → fact_order_items
   ├── fact_coupon_usage → dim_coupon
   ├── fact_traffic   → dim_customer / dim_channel / dim_product
   └── fact_inventory_snapshot → dim_product / dim_warehouse

  v_order_summary（视图）        mv_daily_sales（物化视图）
```

全部外键都是真实物理约束，扫描时会自动同步成「多 → 一」关联关系。

---

## 五、这个库专门验什么

表名与注释是照着 ABI 的推断规则挑的，扫一次就能覆盖大部分治理能力：

| 想验的能力 | 库里对应的东西 |
| --- | --- |
| **业务名/注释解析** | 所有表注释都是 `中文业务名; 补充说明` 格式，ABI 取第一段作展示名（`nameFromComment`） |
| **业务域归类** | `fact_orders`→销售交易、`dim_customer`→客户主数据、`dim_product`→商品主数据、`fact_payments`→财务结算、`fact_returns`→财务结算、`fact_traffic`→行为分析、`fact_coupon_usage`/`dim_coupon`→营销运营、`fact_inventory_snapshot`→供应链 |
| **敏感级别识别** | `dim_customer.phone/email/id_card/address`（PII）、金额类 `*_amount`（financial） |
| **语义类型推断** | `*_date`/`paid_at`→时间、`numeric` 金额→度量、`*_id`→标识、`order_status`/`member_level`→维度、`is_deleted`/`is_active`/`is_credit`→布尔 |
| **指标推荐** | `pay_amount`/`item_amount`/`refund_amount`/`discount_amount`/`stock_qty`/`quantity` 都能被 `suggestMetric` 命中 |
| **物理外键→关联关系** | 复合主键表 `fact_inventory_snapshot(snapshot_date, product_id, warehouse_id)`；多条链回同一维表 |
| **一对多方向与扇出** | 两张事实表 `fact_order_items` 与 `fact_traffic` 同时「多→一」接入 `dim_product`；`get_table_relations` 在这条路径上应报 `fanout`。`fact_orders` 与 `fact_traffic` 也都接入 `dim_channel` |
| **表级默认筛选** | `fact_orders` 有 `is_deleted` 软删除列；`order_status` 含 `已取消/已退款` —— 不治理直接 `sum(pay_amount)` 会虚高 |
| **行级权限（数据范围）** | 可按 `dim_customer.region_id` 或 `fact_orders.channel_id` 配范围，模拟「华东业务员只能看华东」 |
| **列级脱敏/禁止** | 手机号、邮箱（mask）、身份证号（deny） |
| **数据质量规则** | 完整性：`fact_payments` 小概率缺「已付款」订单的流水；有效性：库存快照 2% 负库存；唯一性：`order_no`/`sku_code` 有唯一约束 |
| **视图与物化视图** | `v_order_summary`（`relkind='v'`）、`mv_daily_sales`（`relkind='m'`，扫描能取到行数） |
| **只读安全** | ABI 的 PG 驱动用 `BEGIN READ ONLY`，写入会被拒绝（`verify-scan.ts` 会验证） |

### 几个典型问数题（用来对比有治理 / 无治理）

1. 「去年双 11 各渠道销售额」—— 必须排除 `is_deleted` 与 `已取消`，否则数字偏大。
2. 「华东大区今年退货率」—— 退货率 = 退货订单数 / 已完成订单数，要跨 `fact_orders`/`fact_returns`/`dim_customer` 三张表。
3. 「会员等级带来的客单价差异」—— 客单价是**比例指标**，`sum(pay_amount)/count(distinct order_id)` 口径要在指标中心固化。
4. 「618 相比日常的转化率提升」—— 转化率涉及 `fact_traffic` → `fact_orders`，两张事实表 join 会扇出，正好验证 `get_table_relations` 的告警。
5. 「哪些 SKU 库存低于安全库存」—— 库存快照需要取最新一期，注意负库存脏数据。

---

## 六、重建与清理

```bash
db/ecom/reset.sh                              # 重建（会清空并重造全部数据）
docker exec postgres psql -U postgres -c "DROP DATABASE abi_ecom_test;"   # 彻底删除
docker exec postgres psql -U postgres -c "DROP ROLE abi_ecom;"            # 连角色一起删
```
