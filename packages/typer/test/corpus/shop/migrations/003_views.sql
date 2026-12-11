-- A view with an outer join: its right side is nullable through the view.
create view order_summaries as
  select o.id, o.status, c.name as customer, c.email, count(l.product_id) as lines, sum(l.total_cents) as total_cents, max(o.shipped_at) as shipped_at
  from orders o
  join customers c on c.id = o.customer_id
  left join order_lines l on l.order_id = o.id
  group by o.id, o.status, c.name, c.email;

-- A view on a view.
create view big_orders as
  select id, customer, total_cents from order_summaries where total_cents > 10000;

-- SELECT * is expanded when the view is created.
create view all_products as select * from products;
alter table products add column weight_grams int;

-- A view whose columns are renamed by the view itself.
create view customer_handles (customer_id, handle) as
  select id, coalesce(handle, name) from customers;

-- A materialized view.
create materialized view product_sales as
  select p.id as product_id, p.title, coalesce(sum(l.qty), 0) as sold
  from products p left join order_lines l on l.product_id = p.id
  group by p.id, p.title;
create unique index product_sales_product_id on product_sales (product_id);

-- A view with a CTE, a set operation and a scalar subquery.
create view activity as
  with recent as (select id, customer_id, placed_at from orders where placed_at > now() - interval '30 days')
  select customer_id as who, 'order' as kind, placed_at as at from recent
  union all
  select actor, 'event', at from audit.events;

create view customer_latest as
  select c.id, (select max(o.placed_at) from orders o where o.customer_id = c.id) as latest from customers c;
