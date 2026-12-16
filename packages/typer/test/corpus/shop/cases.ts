import { q, type Case } from '../../case.ts';

/** Written alongside the spike, over the shop migrations. */
export const cases: Case[] = [
    // Tables, after the ALTERs.
    q('select * from customers', ['handle']),
    q('select * from orders where id = $1', ['note', 'shipped_at']),
    q(
        'select o.id, c.email, c.handle from orders o join customers c on c.id = o.customer_id',
        ['handle']
    ),
    q('select * from order_lines'),
    q('select * from audit.events', ['actor']),
    // price is of a NOT NULL domain, which doesn't keep a NULL out of the column
    q(
        "select p.price, p.price + 1 as next, p.tags[1] as first_tag, p.attrs ->> 'color' as color, p.attrs -> 'size' as size from products p",
        ['price', 'next', 'first_tag', 'color', 'size']
    ),
    // Joins: USING, NATURAL, FULL, chains.
    q(
        'select order_id, qty, title from order_lines join products on products.id = order_lines.product_id'
    ),
    q('select * from orders o join order_lines l on l.order_id = o.id', [
        'note',
        'shipped_at'
    ]),
    q(
        'select * from order_lines join (select id as order_id, status from orders) o using (order_id)'
    ),
    q(
        'select order_id, status from order_lines full join (select id as order_id, status from orders) o using (order_id)',
        ['status']
    ),
    q(
        'select c.id, o.id as order_id, l.qty from customers c left join orders o on o.customer_id = c.id left join order_lines l on l.order_id = o.id',
        ['order_id', 'qty']
    ),
    q(
        "select c.id, o.id as order_id from customers c left join orders o on o.customer_id = c.id where o.status = 'paid'"
    ),
    q(
        'select c.name, o.id from customers c right join orders o on o.customer_id = c.id',
        ['name']
    ),
    q('select c.name, o.id from customers c cross join orders o'),
    q(
        'select c.name, x.n from customers c, lateral (select count(*) as n from orders o where o.customer_id = c.id) x'
    ),
    q(
        'select c.name, x.placed_at from customers c left join lateral (select placed_at from orders o where o.customer_id = c.id order by placed_at desc limit 1) x on true',
        ['placed_at']
    ),
    // Expressions, casts, operators.
    q(
        'select id::text, id::int, qty * unit_cents as cents, qty / 2 as half, unit_cents::numeric / 100 as euros, -qty as neg from order_lines'
    ),
    q(
        "select 1 + 2.5 as a, 2 ^ 3 as b, 10 % 3 as c, 'x' || 1 as d, now() - interval '1 day' as e, current_date + 1 as f, current_date - date '2020-01-01' as g"
    ),
    q(
        "select placed_at at time zone 'UTC' as utc, date_trunc('day', placed_at) as day, extract(epoch from placed_at) as epoch, placed_at::date as d from orders"
    ),
    q(
        "select case when qty > 10 then 'many' else 'few' end as size, case qty when 1 then unit_cents end as single, nullif(qty, 0) as nz, greatest(qty, 1) as g, coalesce(null, qty) as c from order_lines",
        ['single', 'nz']
    ),
    q(
        "select lower(name), upper(handle), length(name), substring(name from 1 for 3), position('a' in name), trim(name), replace(name, 'a', 'b'), split_part(email, '@', 2) from customers",
        ['upper']
    ),
    q(
        "select array[1, 2] as a, array_length(tags, 1) as n, cardinality(tags) as c, tags || 'new' as more, 'x' = any(tags) as has, tags @> array['a'] as contains from products",
        ['n']
    ),
    q(
        "select attrs, attrs -> 'a' as a, attrs ->> 'b' as b, attrs #> '{c,d}' as cd, jsonb_typeof(attrs) as t, attrs ? 'k' as has, to_jsonb(title) as j, jsonb_build_object('id', id) as o from products",
        ['attrs', 'a', 'b', 'cd', 't', 'has']
    ),
    q(
        'select row_number() over (order by id) as rn, rank() over (partition by customer_id order by placed_at) as r, lag(id) over (order by id) as prev, sum(id) over () as running from orders',
        ['prev']
    ),
    q(
        'select gen_random_uuid() as u, random() as r, now() as n, current_timestamp as ct, current_user as who, localtimestamp as lt'
    ),
    q(
        "select true as t, null as n, 'text' as s, 1.5 as f, 3000000000 as big, x'ff' as bits",
        ['n']
    ),
    q('select id from customers where email like $1 or name ilike $2'),
    q(
        'select id from orders where status = $1 and placed_at between $2 and $3'
    ),
    q(
        "select id from orders where status in ('paid', $1) and customer_id = any($2)"
    ),
    q(
        'select id from products where tags && $1 and price > $2 limit $3 offset $4'
    ),
    q(
        'select $1::text as a, $2::int + 1 as b, coalesce($3, 0) as c, lower($4) as d'
    ),
    q('select id from orders where placed_at > now() - $1::interval'),
    // Postgres resolves `$1 - interval` to interval - interval and then fails; so does the static typer.
    q("select id from orders where placed_at > $1 - interval '1 day'"),
    // Aggregates.
    q(
        "select count(*), count(nullif(qty, 1)), sum(qty), avg(qty), min(unit_cents), max(total_cents), bool_and(qty > 0), array_agg(product_id), string_agg(product_id::text, ',') from order_lines",
        ['sum', 'avg', 'min', 'max', 'bool_and', 'array_agg', 'string_agg']
    ),
    q(
        'select order_id, count(*), sum(qty), max(unit_cents), array_agg(product_id order by product_id) from order_lines group by order_id'
    ),
    q(
        "select customer_id, count(*) filter (where status = 'paid') as paid, max(shipped_at) as last_ship from orders group by customer_id having count(*) > $1",
        ['last_ship']
    ),
    q('select status, count(*) from orders group by rollup (status)', [
        'status'
    ]),
    q('select json_agg(o) from orders o', ['json_agg']),
    // Subqueries and CTEs.
    q(
        'select c.id, (select count(*) from orders o where o.customer_id = c.id) as n, exists(select 1 from orders o where o.customer_id = c.id) as has from customers c',
        []
    ),
    q(
        'select id from customers where id in (select customer_id from orders where status = $1)'
    ),
    q('select * from (select id, name from customers) c where c.id = $1'),
    q('select array(select id from orders) as ids'),
    q(
        "with paid as (select * from orders where status = 'paid'), totals as (select order_id, sum(total_cents) as total from order_lines group by order_id) select p.id, t.total from paid p left join totals t on t.order_id = p.id",
        ['total']
    ),
    q(
        'with recursive n(i) as (select 1 union all select i + 1 from n where i < 10) select i from n'
    ),
    q(
        'with recursive chain as (select id, null::bigint as parent from orders where id = $1 union all select o.id, c.id from orders o join chain c on o.customer_id = c.id) select * from chain',
        ['parent']
    ),
    q(
        "with moved as (update orders set status = 'shipped' where id = $1 returning id, shipped_at) select * from moved",
        ['shipped_at']
    ),
    q('select id from orders union all select id from customers'),
    q('select id, note from orders intersect select id, null from orders', [
        'note'
    ]),
    q('select 1 as a union select 2.5'),
    q("values (1, 'a'), (2, null)", ['column2']),
    q("select * from (values (1, 'a'), (2, 'b')) as v(id, label)"),
    q('select g, g * 2 as twice from generate_series(1, 10) g'),
    q(
        'select u.tag, u.ordinality from products p, unnest(p.tags) with ordinality u(tag, ordinality)',
        ['tag']
    ),
    q(
        'select x.a, x.b from jsonb_to_recordset($1::jsonb) as x(a int, b text)',
        ['a', 'b']
    ),
    // INSERT / UPDATE / DELETE.
    q(
        'insert into customers (email, name, handle) values ($1, $2, $3) returning *',
        ['handle']
    ),
    q(
        'insert into orders (customer_id, placed_at) values ($1, $2) returning id, status, placed_at'
    ),
    q(
        'insert into order_lines (order_id, product_id, qty, unit_cents) values ($1, $2, $3, $4) on conflict (order_id, product_id) do update set qty = order_lines.qty + excluded.qty returning total_cents'
    ),
    q(
        "insert into products (sku, title, price) select sku || '-copy', title, price from products where id = $1 returning id"
    ),
    q(
        'insert into products (sku, title, price) values ($1, $2, $3) on conflict do nothing returning id'
    ),
    q(
        'update orders set status = $1, shipped_at = $2 where id = $3 returning id, status, shipped_at',
        ['shipped_at']
    ),
    q(
        "update order_lines l set qty = $1 from orders o where o.id = l.order_id and o.status = 'pending' returning l.order_id, o.status"
    ),
    q('delete from orders where id = $1 returning id, note', ['note']),
    q(
        'delete from order_lines using products where products.id = order_lines.product_id and products.discontinued returning order_lines.order_id'
    ),
    q(
        'update orders set note = $1 where id = $2 returning old.note as before, new.note as after',
        ['before', 'after']
    ),
    // Views.
    q('select * from order_summaries', ['total_cents', 'shipped_at']),
    q('select * from big_orders'),
    q('select * from all_products', ['price', 'attrs']),
    q('select * from customer_handles'),
    q('select * from product_sales where product_id = $1'),
    q('select * from activity', ['who']),
    q('select * from customer_latest', ['latest']),
    q('select * from order_totals', ['total']),
    q('select s.customer, p.title from order_summaries s, product_sales p'),
    // Harder corners.
    q(
        'select distinct on (customer_id) customer_id, id from orders order by customer_id, placed_at desc'
    ),
    q(
        'select o.*, c.name from orders o join customers c on c.id = o.customer_id where o.id = $1 for update',
        ['note', 'shipped_at']
    ),
    q(
        'select pg_catalog.lower(name), count(distinct status) from customers, orders group by 1'
    ),
    q(
        "select interval '1 day' * 2 as i, age(placed_at) as a, to_char(placed_at, 'YYYY') as y, date_part('year', placed_at) as dp, make_interval(days => 3) as mi from orders"
    ),
    q(
        'select coalesce(sum(qty), 0) as total, round(avg(qty), 2) as mean, round(1.5::float8) as r, sum(qty)::float / 2 as half from order_lines'
    ),
    q(
        'select array_agg(distinct status) as s, jsonb_agg(id order by id) as ids, json_object_agg(id, status) as m from orders'
    ),
    q(
        "select string_to_array(name, ' ') as parts, array_to_string(tags, ',') as joined, regexp_matches(title, '[0-9]+') as m from customers, products"
    ),
    q(
        "select status::text, 'paid'::order_status as s, status = $1 as is from orders"
    ),
    q(
        "select row(1, 2) as r, (select 1) as one, 1e3 as sci, 'abc'::varchar(2) as v, array[]::int[] as empty"
    ),
    q(
        'select id from orders where status in ($1, $2) order by placed_at desc nulls last limit $3'
    ),
    q('select id from orders where status = any($1::order_status[])'),
    q(
        "select (attrs ->> 'w')::int as w, coalesce($1, note) as n from products, orders"
    ),
    q('select case when $1 then 1 else 0 end as flag'),
    q("select 'a' as x union all select $1"),
    q('select * from big_orders join order_summaries using (id)', [
        'shipped_at',
        'total_cents'
    ]),
    q('update orders set (status, note) = ($1, $2) where id = $3'),
    q(
        'insert into orders (customer_id, status, placed_at) values ($1, default, now()) returning (xmax = 0) as inserted'
    ),
    q(
        'select id, count(*) over w as n from orders window w as (partition by customer_id)'
    ),
    q(
        "select now()::date - placed_at::date as days, date '2020-01-01' + time '10:00' as ts, 1 = '1' as eq, now() at time zone 'utc' as utc from orders"
    ),
    q("select 'orders'::regclass as r, pg_typeof(id) as t from orders"),
    q('with x as materialized (select id from orders) select t.* from x t'),
    q("select id from customers where name like $1 escape '!'"),
    q(
        'select o.id, c.id from orders o, customers c where o.customer_id = c.id and o.id = $1'
    ),
    q(
        'select p.id from products p join order_lines l on l.product_id = p.id where l.order_id = $1 and l.product_id = $2'
    ),
    // Functions from the schema.
    q('select order_total($1) as total', ['total']),
    q('select * from customer_orders($1)', ['order_id', 'status', 'placed_at']),
    q('select slugify(title) from products'),
    // Errors Postgres would report.
    q('select nmae from customers'),
    q('select id from nowhere'),
    q('select id from orders, customers'),
    q('select x.id from orders'),
    q('select id from orders where status = 1'),
    q('select length(42)'),
    q(
        'insert into order_lines (order_id, product_id, qty, unit_cents, total_cents) values (1, 1, 1, 1, 1)'
    ),
    q('insert into orders (customer_id, nope) values (1, 2)'),
    q('select $1'),
    q('select id from orders where')
];
