-- =====================================================================
-- ABI 电商场景测试库 DDL
--   database: abi_ecom_test     schema: public
--   幂等：重复执行会先 DROP 再建（仅限本库内，不会碰其他库）
--
-- 设计原则：每张表 / 每个字段都带 COMMENT。
--   ABI 扫描时用 obj_description / pg_description 取表注释与字段注释，
--   业务名取自注释第一段（"订单明细事实表; 单位: 元"），所以注释就是治理的原料。
-- =====================================================================
BEGIN;

DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;
GRANT ALL ON SCHEMA public TO abi_ecom;

-- ---------------------------------------------------------------- 维度
CREATE TABLE dim_region (
  region_id    integer      PRIMARY KEY,
  region_name  varchar(32)  NOT NULL,
  province     varchar(32)  NOT NULL,
  manager      varchar(32)
);
COMMENT ON TABLE dim_region IS '区域维度表; 大区与省份映射，用于销售地域分析';
COMMENT ON COLUMN dim_region.region_id   IS '区域编号';
COMMENT ON COLUMN dim_region.region_name IS '大区名称';
COMMENT ON COLUMN dim_region.province    IS '省份';
COMMENT ON COLUMN dim_region.manager     IS '区域负责人';

CREATE TABLE dim_brand (
  brand_id    integer      PRIMARY KEY,
  brand_name  varchar(64)  NOT NULL,
  country     varchar(32)
);
COMMENT ON TABLE dim_brand IS '品牌维度表; 商品品牌主数据';
COMMENT ON COLUMN dim_brand.brand_id   IS '品牌编号';
COMMENT ON COLUMN dim_brand.brand_name IS '品牌名称';
COMMENT ON COLUMN dim_brand.country    IS '品牌所属国家';

CREATE TABLE dim_category (
  category_id    integer      PRIMARY KEY,
  category_name  varchar(64)  NOT NULL,
  parent_id      integer      REFERENCES dim_category(category_id),
  level          smallint     NOT NULL
);
COMMENT ON TABLE dim_category IS '商品类目维度表; 三级类目树（一级/二级/三级）';
COMMENT ON COLUMN dim_category.category_id   IS '类目编号';
COMMENT ON COLUMN dim_category.category_name IS '类目名称';
COMMENT ON COLUMN dim_category.parent_id     IS '上级类目编号; 一级类目为空';
COMMENT ON COLUMN dim_category.level         IS '类目层级';

CREATE TABLE dim_product (
  product_id   integer       PRIMARY KEY,
  sku_code     varchar(32)   NOT NULL UNIQUE,
  product_name varchar(128)  NOT NULL,
  category_id  integer       NOT NULL REFERENCES dim_category(category_id),
  brand_id     integer       NOT NULL REFERENCES dim_brand(brand_id),
  cost_price   numeric(12,2) NOT NULL,
  list_price   numeric(12,2) NOT NULL,
  is_active    boolean       NOT NULL DEFAULT true,
  created_at   timestamptz   NOT NULL
);
COMMENT ON TABLE dim_product IS '商品维度表; SKU 主数据，含成本价与标价';
COMMENT ON COLUMN dim_product.product_id   IS '商品编号';
COMMENT ON COLUMN dim_product.sku_code     IS 'SKU 编码';
COMMENT ON COLUMN dim_product.product_name IS '商品名称';
COMMENT ON COLUMN dim_product.category_id  IS '类目编号';
COMMENT ON COLUMN dim_product.brand_id     IS '品牌编号';
COMMENT ON COLUMN dim_product.cost_price   IS '成本价; 单位: 元';
COMMENT ON COLUMN dim_product.list_price   IS '标价; 单位: 元';
COMMENT ON COLUMN dim_product.is_active    IS '是否在售';
COMMENT ON COLUMN dim_product.created_at   IS '上架时间';

-- 客户主数据：PII 密集，用来验证敏感级别识别与脱敏范围
CREATE TABLE dim_customer (
  customer_id  bigint       PRIMARY KEY,
  customer_no  varchar(32)  NOT NULL UNIQUE,
  customer_name varchar(64) NOT NULL,
  region_id    integer      NOT NULL REFERENCES dim_region(region_id),
  phone        varchar(20),
  email        varchar(128),
  id_card      varchar(32),
  address      text,
  member_level varchar(16)  NOT NULL,
  register_at  timestamptz  NOT NULL
);
COMMENT ON TABLE dim_customer IS '客户维度表; 会员主数据，含手机号/邮箱等个人信息';
COMMENT ON COLUMN dim_customer.customer_id   IS '客户编号';
COMMENT ON COLUMN dim_customer.customer_no   IS '客户会员号';
COMMENT ON COLUMN dim_customer.customer_name IS '客户姓名';
COMMENT ON COLUMN dim_customer.region_id     IS '区域编号';
COMMENT ON COLUMN dim_customer.phone         IS '手机号';
COMMENT ON COLUMN dim_customer.email         IS '邮箱';
COMMENT ON COLUMN dim_customer.id_card       IS '身份证号';
COMMENT ON COLUMN dim_customer.address       IS '收货地址';
COMMENT ON COLUMN dim_customer.member_level  IS '会员等级';
COMMENT ON COLUMN dim_customer.register_at   IS '注册时间';

CREATE TABLE dim_channel (
  channel_id   integer      PRIMARY KEY,
  channel_name varchar(32)  NOT NULL,
  channel_type varchar(16)  NOT NULL
);
COMMENT ON TABLE dim_channel IS '销售渠道维度表; APP/小程序/H5/门店/直播';
COMMENT ON COLUMN dim_channel.channel_id   IS '渠道编号';
COMMENT ON COLUMN dim_channel.channel_name IS '渠道名称';
COMMENT ON COLUMN dim_channel.channel_type IS '渠道类型';

CREATE TABLE dim_warehouse (
  warehouse_id   integer      PRIMARY KEY,
  warehouse_name varchar(64)  NOT NULL,
  city           varchar(32)  NOT NULL
);
COMMENT ON TABLE dim_warehouse IS '仓库维度表; 发货仓主数据';
COMMENT ON COLUMN dim_warehouse.warehouse_id   IS '仓库编号';
COMMENT ON COLUMN dim_warehouse.warehouse_name IS '仓库名称';
COMMENT ON COLUMN dim_warehouse.city           IS '所在城市';

CREATE TABLE dim_payment_method (
  method_id   integer      PRIMARY KEY,
  method_name varchar(32)  NOT NULL,
  is_credit   boolean      NOT NULL DEFAULT false
);
COMMENT ON TABLE dim_payment_method IS '支付方式维度表; 支付宝/微信/银行卡/花呗';
COMMENT ON COLUMN dim_payment_method.method_id   IS '支付方式编号';
COMMENT ON COLUMN dim_payment_method.method_name IS '支付方式名称';
COMMENT ON COLUMN dim_payment_method.is_credit   IS '是否信用支付';

-- ---------------------------------------------------------------- 营销
CREATE TABLE dim_coupon (
  coupon_id      integer      PRIMARY KEY,
  coupon_name    varchar(64)  NOT NULL,
  coupon_type    varchar(16)  NOT NULL,
  discount_value numeric(10,2) NOT NULL,
  min_spend      numeric(10,2) NOT NULL DEFAULT 0,
  valid_from     date         NOT NULL,
  valid_to       date         NOT NULL
);
COMMENT ON TABLE dim_coupon IS '优惠券维度表; 满减/折扣/立减券定义';
COMMENT ON COLUMN dim_coupon.coupon_id      IS '优惠券编号';
COMMENT ON COLUMN dim_coupon.coupon_name    IS '优惠券名称';
COMMENT ON COLUMN dim_coupon.coupon_type    IS '优惠券类型';
COMMENT ON COLUMN dim_coupon.discount_value IS '优惠面值; 单位: 元';
COMMENT ON COLUMN dim_coupon.min_spend      IS '使用门槛; 单位: 元';
COMMENT ON COLUMN dim_coupon.valid_from     IS '生效日期';
COMMENT ON COLUMN dim_coupon.valid_to       IS '失效日期';

-- ---------------------------------------------------------------- 事实
CREATE TABLE fact_orders (
  order_id      bigint        PRIMARY KEY,
  order_no      varchar(32)   NOT NULL UNIQUE,
  customer_id   bigint        NOT NULL REFERENCES dim_customer(customer_id),
  channel_id    integer       NOT NULL REFERENCES dim_channel(channel_id),
  warehouse_id  integer       NOT NULL REFERENCES dim_warehouse(warehouse_id),
  order_status  varchar(16)   NOT NULL,
  pay_amount    numeric(14,2) NOT NULL,
  discount_amount numeric(14,2) NOT NULL DEFAULT 0,
  freight_amount  numeric(14,2) NOT NULL DEFAULT 0,
  order_date    date          NOT NULL,
  paid_at       timestamptz,
  created_at    timestamptz   NOT NULL,
  is_deleted    boolean       NOT NULL DEFAULT false
);
COMMENT ON TABLE fact_orders IS '订单事实表; 每行一个订单头，金额单位: 元';
COMMENT ON COLUMN fact_orders.order_id       IS '订单编号';
COMMENT ON COLUMN fact_orders.order_no       IS '订单号';
COMMENT ON COLUMN fact_orders.customer_id    IS '客户编号';
COMMENT ON COLUMN fact_orders.channel_id     IS '渠道编号';
COMMENT ON COLUMN fact_orders.warehouse_id   IS '发货仓库编号';
COMMENT ON COLUMN fact_orders.order_status   IS '订单状态; 待付款/已付款/已发货/已完成/已取消/已退款';
COMMENT ON COLUMN fact_orders.pay_amount     IS '实付金额; 单位: 元';
COMMENT ON COLUMN fact_orders.discount_amount IS '优惠金额; 单位: 元';
COMMENT ON COLUMN fact_orders.freight_amount IS '运费; 单位: 元';
COMMENT ON COLUMN fact_orders.order_date     IS '下单日期';
COMMENT ON COLUMN fact_orders.paid_at        IS '支付时间';
COMMENT ON COLUMN fact_orders.created_at     IS '创建时间';
COMMENT ON COLUMN fact_orders.is_deleted     IS '是否删除; 软删除标记，下游不应统计 true 的行';

CREATE TABLE fact_order_items (
  item_id     bigint        PRIMARY KEY,
  order_id    bigint        NOT NULL REFERENCES fact_orders(order_id),
  product_id  integer       NOT NULL REFERENCES dim_product(product_id),
  quantity    integer       NOT NULL,
  unit_price  numeric(12,2) NOT NULL,
  item_amount numeric(14,2) NOT NULL,
  discount_amount numeric(14,2) NOT NULL DEFAULT 0
);
COMMENT ON TABLE fact_order_items IS '订单明细事实表; 每行一个订单商品行，金额单位: 元';
COMMENT ON COLUMN fact_order_items.item_id     IS '明细编号';
COMMENT ON COLUMN fact_order_items.order_id    IS '订单编号';
COMMENT ON COLUMN fact_order_items.product_id  IS '商品编号';
COMMENT ON COLUMN fact_order_items.quantity    IS '购买数量';
COMMENT ON COLUMN fact_order_items.unit_price  IS '成交单价; 单位: 元';
COMMENT ON COLUMN fact_order_items.item_amount IS '行金额; 单位: 元';
COMMENT ON COLUMN fact_order_items.discount_amount IS '行优惠金额; 单位: 元';

CREATE TABLE fact_payments (
  payment_id      bigint        PRIMARY KEY,
  order_id        bigint        NOT NULL REFERENCES fact_orders(order_id),
  method_id       integer       NOT NULL REFERENCES dim_payment_method(method_id),
  pay_amount      numeric(14,2) NOT NULL,
  payment_status  varchar(16)   NOT NULL,
  paid_at         timestamptz   NOT NULL
);
COMMENT ON TABLE fact_payments IS '支付流水事实表; 每行一次支付尝试，金额单位: 元';
COMMENT ON COLUMN fact_payments.payment_id     IS '支付流水号';
COMMENT ON COLUMN fact_payments.order_id       IS '订单编号';
COMMENT ON COLUMN fact_payments.method_id      IS '支付方式编号';
COMMENT ON COLUMN fact_payments.pay_amount     IS '支付金额; 单位: 元';
COMMENT ON COLUMN fact_payments.payment_status IS '支付状态; 成功/失败/处理中';
COMMENT ON COLUMN fact_payments.paid_at        IS '支付时间';

CREATE TABLE fact_returns (
  return_id     bigint        PRIMARY KEY,
  order_id      bigint        NOT NULL REFERENCES fact_orders(order_id),
  item_id       bigint        REFERENCES fact_order_items(item_id),
  return_reason varchar(32)   NOT NULL,
  refund_amount numeric(14,2) NOT NULL,
  return_date   date          NOT NULL,
  return_status varchar(16)   NOT NULL
);
COMMENT ON TABLE fact_returns IS '退货退款事实表; 每行一次退款申请，金额单位: 元';
COMMENT ON COLUMN fact_returns.return_id     IS '退货单编号';
COMMENT ON COLUMN fact_returns.order_id      IS '订单编号';
COMMENT ON COLUMN fact_returns.item_id       IS '订单明细编号';
COMMENT ON COLUMN fact_returns.return_reason IS '退货原因';
COMMENT ON COLUMN fact_returns.refund_amount IS '退款金额; 单位: 元';
COMMENT ON COLUMN fact_returns.return_date   IS '退货日期';
COMMENT ON COLUMN fact_returns.return_status IS '退货状态';

CREATE TABLE fact_traffic (
  traffic_id  bigint       PRIMARY KEY,
  session_id  varchar(40)  NOT NULL,
  customer_id bigint       REFERENCES dim_customer(customer_id),
  channel_id  integer      NOT NULL REFERENCES dim_channel(channel_id),
  product_id  integer      REFERENCES dim_product(product_id),
  visit_date  date         NOT NULL,
  page_views  integer      NOT NULL DEFAULT 1,
  duration_sec integer     NOT NULL DEFAULT 0
);
COMMENT ON TABLE fact_traffic IS '流量访问事实表; 会话级埋点，用于转化率与流量分析';
COMMENT ON COLUMN fact_traffic.traffic_id   IS '访问编号';
COMMENT ON COLUMN fact_traffic.session_id   IS '会话编号';
COMMENT ON COLUMN fact_traffic.customer_id  IS '客户编号; 未登录为空';
COMMENT ON COLUMN fact_traffic.channel_id   IS '渠道编号';
COMMENT ON COLUMN fact_traffic.product_id   IS '商品编号';
COMMENT ON COLUMN fact_traffic.visit_date   IS '访问日期';
COMMENT ON COLUMN fact_traffic.page_views   IS '浏览页面数';
COMMENT ON COLUMN fact_traffic.duration_sec IS '停留时长; 单位: 秒';

CREATE TABLE fact_coupon_usage (
  usage_id     bigint        PRIMARY KEY,
  coupon_id    integer       NOT NULL REFERENCES dim_coupon(coupon_id),
  order_id     bigint        NOT NULL REFERENCES fact_orders(order_id),
  customer_id  bigint        NOT NULL REFERENCES dim_customer(customer_id),
  discount_amount numeric(14,2) NOT NULL,
  used_at      timestamptz   NOT NULL
);
COMMENT ON TABLE fact_coupon_usage IS '优惠券核销事实表; 每行一次核销，金额单位: 元';
COMMENT ON COLUMN fact_coupon_usage.usage_id        IS '核销编号';
COMMENT ON COLUMN fact_coupon_usage.coupon_id       IS '优惠券编号';
COMMENT ON COLUMN fact_coupon_usage.order_id        IS '订单编号';
COMMENT ON COLUMN fact_coupon_usage.customer_id     IS '客户编号';
COMMENT ON COLUMN fact_coupon_usage.discount_amount IS '核销优惠金额; 单位: 元';
COMMENT ON COLUMN fact_coupon_usage.used_at         IS '核销时间';

CREATE TABLE fact_inventory_snapshot (
  snapshot_date date    NOT NULL,
  product_id    integer NOT NULL REFERENCES dim_product(product_id),
  warehouse_id  integer NOT NULL REFERENCES dim_warehouse(warehouse_id),
  stock_qty     integer NOT NULL,
  safety_stock  integer NOT NULL DEFAULT 0,
  CONSTRAINT fact_inventory_snapshot_pkey PRIMARY KEY (snapshot_date, product_id, warehouse_id)
);
COMMENT ON TABLE fact_inventory_snapshot IS '库存快照事实表; 每日每仓每 SKU 库存余额';
COMMENT ON COLUMN fact_inventory_snapshot.snapshot_date IS '快照日期';
COMMENT ON COLUMN fact_inventory_snapshot.product_id    IS '商品编号';
COMMENT ON COLUMN fact_inventory_snapshot.warehouse_id  IS '仓库编号';
COMMENT ON COLUMN fact_inventory_snapshot.stock_qty     IS '库存数量';
COMMENT ON COLUMN fact_inventory_snapshot.safety_stock  IS '安全库存';

-- ---------------------------------------------------------------- 视图
-- 视图没有主键，ABI 扫描时 isPk 全为空；用来验证主键解析对视图的容错。
-- 注意：刻意不加 WHERE 过滤 —— 表级默认筛选（status='paid'、is_deleted=false）才不会被双重过滤。
CREATE VIEW v_order_summary AS
SELECT o.order_id,
       o.order_no,
       o.order_date,
       o.order_status,
       c.customer_no,
       c.member_level,
       r.region_name,
       ch.channel_name,
       o.pay_amount
  FROM fact_orders o
  JOIN dim_customer c ON c.customer_id = o.customer_id
  JOIN dim_region r ON r.region_id = c.region_id
  JOIN dim_channel ch ON ch.channel_id = o.channel_id;
COMMENT ON VIEW v_order_summary IS '订单汇总视图; 订单关联客户/区域/渠道的宽表';
COMMENT ON COLUMN v_order_summary.order_id   IS '订单编号';
COMMENT ON COLUMN v_order_summary.order_no   IS '订单号';
COMMENT ON COLUMN v_order_summary.order_date IS '下单日期';
COMMENT ON COLUMN v_order_summary.order_status IS '订单状态';
COMMENT ON COLUMN v_order_summary.customer_no IS '客户会员号';
COMMENT ON COLUMN v_order_summary.member_level IS '会员等级';
COMMENT ON COLUMN v_order_summary.region_name IS '大区名称';
COMMENT ON COLUMN v_order_summary.channel_name IS '渠道名称';
COMMENT ON COLUMN v_order_summary.pay_amount IS '实付金额; 单位: 元';

-- 物化视图：introspect 里 relkind='m'，用来验证 kind=materialized_view
CREATE MATERIALIZED VIEW mv_daily_sales AS
SELECT o.order_date,
       ch.channel_name,
       count(*)::bigint          AS order_cnt,
       sum(o.pay_amount)         AS gmv
  FROM fact_orders o
  JOIN dim_channel ch ON ch.channel_id = o.channel_id
 GROUP BY o.order_date, ch.channel_name;
COMMENT ON MATERIALIZED VIEW mv_daily_sales IS '每日销售物化视图; 按日与渠道汇总的订单数与销售额';
COMMENT ON COLUMN mv_daily_sales.order_date   IS '下单日期';
COMMENT ON COLUMN mv_daily_sales.channel_name IS '渠道名称';
COMMENT ON COLUMN mv_daily_sales.order_cnt    IS '订单数';
COMMENT ON COLUMN mv_daily_sales.gmv          IS '销售额; 单位: 元';

-- ---------------------------------------------------------------- 索引（放大扫描时的体积/行数信号）
CREATE INDEX fact_orders_customer_idx   ON fact_orders(customer_id);
CREATE INDEX fact_orders_date_idx       ON fact_orders(order_date);
CREATE INDEX fact_orders_status_idx     ON fact_orders(order_status);
CREATE INDEX fact_order_items_order_idx ON fact_order_items(order_id);
CREATE INDEX fact_order_items_product_idx ON fact_order_items(product_id);
CREATE INDEX fact_payments_order_idx    ON fact_payments(order_id);
CREATE INDEX fact_returns_order_idx     ON fact_returns(order_id);
CREATE INDEX fact_returns_date_idx      ON fact_returns(return_date);
CREATE INDEX fact_traffic_date_idx      ON fact_traffic(visit_date);
CREATE INDEX fact_traffic_customer_idx  ON fact_traffic(customer_id);
CREATE INDEX fact_coupon_usage_order_idx ON fact_coupon_usage(order_id);

COMMIT;
