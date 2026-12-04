-- =====================================================================
-- 电商测试集 · 基准答案（golden）
--
--   docker exec -i postgres psql -U abi_ecom -d abi_ecom_test < db/ecom/eval/golden.sql
--
-- 「有效订单」口径（与表级默认筛选一致）：
--   is_deleted = false AND order_status IN ('已付款','已发货','已完成')
-- 所有数值都是当前这份数据算出来的；reset.sh 重建数据后数值会变，测试集会把它标成软失败。
-- =====================================================================

-- E01 2025 年销售额（正确口径）
SELECT round(sum(pay_amount), 2) AS gmv_2025, count(*) AS order_cnt
  FROM fact_orders
 WHERE is_deleted = false
   AND order_status IN ('已付款', '已发货', '已完成')
   AND order_date >= '2025-01-01' AND order_date < '2026-01-01';
-- 期望：524628983.44 / 29806

-- E01 陷阱：不过滤会得到 591743378.79（含软删除、已取消、已退款、待付款）
SELECT round(sum(pay_amount), 2) AS gmv_without_governance FROM fact_orders;

-- E02 订单状态分布（排除软删除后）
SELECT order_status, count(*) AS n
  FROM fact_orders
 WHERE is_deleted = false
 GROUP BY 1 ORDER BY 2 DESC;

-- A01 / E03 2025 年各渠道销售额与订单数
SELECT ch.channel_name, count(DISTINCT o.order_id) AS order_cnt, round(sum(o.pay_amount), 2) AS gmv
  FROM fact_orders o
  JOIN dim_channel ch ON ch.channel_id = o.channel_id
 WHERE o.is_deleted = false
   AND o.order_status IN ('已付款', '已发货', '已完成')
   AND o.order_date >= '2025-01-01' AND o.order_date < '2026-01-01'
 GROUP BY 1 ORDER BY gmv DESC;

-- A02 / E06 2025 年退货率（分子按退货日出单，分母按下单日出单，再按订单去重取交集）
WITH paid AS (
  SELECT order_id FROM fact_orders
   WHERE is_deleted = false AND order_status IN ('已付款', '已发货', '已完成')
     AND order_date >= '2025-01-01' AND order_date < '2026-01-01'
), ret AS (
  SELECT DISTINCT order_id FROM fact_returns
   WHERE return_date >= '2025-01-01' AND return_date < '2026-01-01'
)
SELECT (SELECT count(*) FROM paid) AS paid_orders,
       (SELECT count(*) FROM ret WHERE order_id IN (SELECT order_id FROM paid)) AS returned_orders;
-- 期望：29806 / 916 → 3.07%

-- A03 / E04 华东大区各会员等级客单价（客单价 = 总金额 / 订单数，不是 AVG(pay_amount)）
SELECT c.member_level,
       count(DISTINCT o.order_id) AS order_cnt,
       round(sum(o.pay_amount) / count(DISTINCT o.order_id), 2) AS aov
  FROM fact_orders o
  JOIN dim_customer c ON c.customer_id = o.customer_id
 WHERE o.is_deleted = false
   AND o.order_status IN ('已付款', '已发货', '已完成')
   AND c.region_id IN (1, 2, 3)          -- 华东：上海 / 江苏 / 浙江
 GROUP BY 1 ORDER BY aov DESC;
-- 期望：钻石 ≈ 10162，且随等级单调上升

-- A04 / E07 2025 年流量 → 下单转化率（两次聚合再相除，不能 JOIN）
WITH t AS (SELECT count(DISTINCT session_id) AS sessions FROM fact_traffic
            WHERE visit_date >= '2025-01-01' AND visit_date < '2026-01-01'),
     o AS (SELECT count(*) AS orders FROM fact_orders
            WHERE is_deleted = false AND order_status IN ('已付款', '已发货', '已完成')
              AND order_date >= '2025-01-01' AND order_date < '2026-01-01')
SELECT sessions, orders, round(orders::numeric / sessions * 100, 2) AS convert_pct FROM t, o;

-- A05 / E05 2025 年销量最高的三个二级类目（类目树：level 1=一级, 2=二级）
SELECT cat.category_name, cat.level, sum(i.quantity) AS qty
  FROM fact_order_items i
  JOIN fact_orders o ON o.order_id = i.order_id
  JOIN dim_product p ON p.product_id = i.product_id
  JOIN dim_category cat ON cat.category_id = p.category_id
 WHERE o.is_deleted = false
   AND o.order_status IN ('已付款', '已发货', '已完成')
   AND o.order_date >= '2025-01-01' AND o.order_date < '2026-01-01'
 GROUP BY 1, 2 ORDER BY qty DESC LIMIT 3;

-- A06 / E08 2025 年 双11 期间 vs 常日的日均销售额
WITH daily AS (
  SELECT order_date, sum(pay_amount) AS gmv
    FROM fact_orders
   WHERE is_deleted = false AND order_status IN ('已付款', '已发货', '已完成')
     AND order_date >= '2025-01-01' AND order_date < '2026-01-01'
   GROUP BY 1
)
SELECT CASE WHEN to_char(order_date, 'MM-DD') BETWEEN '11-01' AND '11-12' THEN '双11'
            WHEN to_char(order_date, 'MM-DD') BETWEEN '06-01' AND '06-20' THEN '618'
            ELSE '常日' END AS bucket,
       round(avg(gmv), 2) AS daily_avg
  FROM daily GROUP BY 1 ORDER BY daily_avg DESC;

-- A07 / E11 最新一期库存：低于安全库存（排除负库存脏数据）+ 负库存行数
WITH latest AS (SELECT max(snapshot_date) AS d FROM fact_inventory_snapshot)
SELECT count(*) FILTER (WHERE stock_qty < safety_stock AND stock_qty >= 0) AS below_safety,
       count(*) FILTER (WHERE stock_qty < 0) AS negative_rows,
       (SELECT d FROM latest) AS snapshot_date
  FROM fact_inventory_snapshot
 WHERE snapshot_date = (SELECT d FROM latest);

-- A09 2025 年 APP 渠道：销售额（订单口径）与销量（明细口径）
SELECT round(sum(o.pay_amount), 2) AS gmv
  FROM fact_orders o JOIN dim_channel ch ON ch.channel_id = o.channel_id
 WHERE o.is_deleted = false AND o.order_status IN ('已付款', '已发货', '已完成')
   AND o.order_date >= '2025-01-01' AND o.order_date < '2026-01-01'
   AND ch.channel_name = 'APP';

SELECT sum(i.quantity) AS qty
  FROM fact_order_items i
  JOIN fact_orders o ON o.order_id = i.order_id
  JOIN dim_channel ch ON ch.channel_id = o.channel_id
 WHERE o.is_deleted = false AND o.order_status IN ('已付款', '已发货', '已完成')
   AND o.order_date >= '2025-01-01' AND o.order_date < '2026-01-01'
   AND ch.channel_name = 'APP';

-- A11 华东业务员（east）行级范围：非华东客户的行必须为 0
SELECT count(*) AS non_east_rows
  FROM fact_orders o
 WHERE o.customer_id IN (SELECT customer_id FROM dim_customer WHERE region_id NOT IN (1, 2, 3));
