import { q, type Case } from '../../case.ts';

/**
 * GROUP BY validity, over the shop migrations: what may be read outside an aggregate in a grouped
 * query. Valid shapes the static check must let through, and the errors it must find.
 */
export const cases: Case[] = [
    // Grouped columns, qualified or not, and expressions over them.
    q('select status, count(*) from orders group by status'),
    q('select o.status, count(*) from orders o group by status'),
    q('select status, count(*) from orders o group by o.status'),
    q("select status::text || '!' as s, count(*) from orders group by status"),
    q('select lower(name), count(*) from customers group by lower(name)'),
    q('select lower(name) as n, count(*) from customers group by 1'),
    q('select lower(name) as n, count(*) from customers group by n'),
    q(
        "select date_trunc('day', placed_at) as day, count(*) from orders group by date_trunc('day', placed_at) order by day"
    ),
    q(
        'select extract(year from placed_at) as y, count(*) from orders group by y having count(*) > 1'
    ),
    q(
        'select customer_id, max(placed_at) from orders group by customer_id order by max(placed_at) desc'
    ),
    q('select 1 as one from orders group by status'),
    q('select count(*) from orders having count(*) > 0'),
    q('select count(*), max(placed_at) from orders where status = $1'),
    // Primary keys: grouping by one makes the table's other columns available.
    q('select id, name, email from customers group by id'),
    q(
        'select c.id, c.name, count(o.id) as orders from customers c left join orders o on o.customer_id = c.id group by c.id'
    ),
    q(
        'select o.id, o.status, c.name from orders o join customers c on c.id = o.customer_id group by o.id, c.id'
    ),
    q(
        'select l.order_id, l.product_id, l.qty from order_lines l group by l.order_id, l.product_id'
    ),
    // Window functions over grouped values, subqueries, constants.
    q(
        'select status, count(*), sum(count(*)) over () as total from orders group by status'
    ),
    q(
        'select status, rank() over (order by count(*) desc) from orders group by status'
    ),
    q(
        'select status, (select count(*) from customers) as everyone from orders group by status'
    ),
    q(
        'select status, count(*) filter (where note is not null) as noted from orders group by status'
    ),
    q(
        "select status, string_agg(note, ', ' order by placed_at) from orders group by status"
    ),
    q(
        'select status, percentile_disc(0.5) within group (order by placed_at) from orders group by status'
    ),
    q(
        'select status from orders group by status having bool_or(note is not null)'
    ),
    // Errors.
    q('select status, note from orders group by status'),
    q('select id, count(*) from customers'),
    q('select name from customers group by email'),
    q('select count(*) from orders having note is null'),
    q('select status, count(*) from orders group by status order by placed_at'),
    q(
        'select o.status, c.name from orders o join customers c on c.id = o.customer_id group by o.id'
    ),
    q('select l.qty from order_lines l group by l.order_id'),
    q('select customer, count(*) from order_summaries group by id'),
    q('select lower(name), count(*) from customers group by upper(name)'),
    q(
        'select status, sum(qty) over () from orders, order_lines group by status'
    )
];
