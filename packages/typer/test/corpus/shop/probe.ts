import { q, type Case } from '../../case.ts';

/**
 * The independent probe's failures against the spike, over the shop migrations: five false
 * errors and one silently wrong type, each with neighbours of the same kind.
 */
export const cases: Case[] = [
    // 1. Ordered-set aggregates: WITHIN GROUP's arguments come after the direct ones.
    q(
        `select percentile_cont(0.5) within group (order by qty), mode() within group (order by qty),
         percentile_disc(0.5) within group (order by unit_cents) from order_lines`
    ),
    q(
        `select order_id, percentile_cont(array[0.25, 0.75]) within group (order by unit_cents) as qs
         from order_lines group by order_id`
    ),
    q(
        'select percentile_disc(0.9) within group (order by placed_at) as p90 from orders',
        ['p90']
    ),
    q(
        `select rank(10) within group (order by qty desc) as r, percent_rank(3) within group (order by qty) as pr,
         cume_dist(2) within group (order by qty) as cd, dense_rank(1, 2) within group (order by qty, unit_cents) as dr
         from order_lines`
    ),
    q(
        'select mode() within group (order by status) as s from orders where placed_at > $1',
        ['s']
    ),
    // 2. An untyped literal for an enum column in INSERT ... SELECT.
    q(
        `insert into orders (customer_id, status, note, placed_at)
         select id, 'paid', $1, now() from customers where id = $2 returning *`,
        ['note', 'shipped_at']
    ),
    q(
        `insert into orders (customer_id, status, placed_at)
         select id, 'paid', '2024-01-01' from customers union all select id, 'pending', now() from customers`
    ),
    q(
        "insert into products (sku, title, price, tags, attrs) select 'x', 'y', 100, '{a,b}', '{}' returning id"
    ),
    // 3. unnest() with several arrays in FROM is ROWS FROM(unnest(a), unnest(b)).
    q('select * from unnest($1::int[], $2::text[]) as t(a, b)', ['a', 'b']),
    q(
        "select a, b, n from unnest(array[1, 2], array['x']) with ordinality as t(a, b, n)",
        ['a', 'b']
    ),
    q(
        "select x, y from rows from (generate_series(1, 3), unnest(array['a', 'b'])) as t(x, y)",
        ['x', 'y']
    ),
    // 4. A built-in function's OUT columns, named by an alias list.
    q('select k, v from products, jsonb_each(attrs) as e(k, v)'),
    q('select key, value from products, jsonb_each_text(attrs)', ['value']),
    q('select e.key from products p, lateral jsonb_each(p.attrs) e'),
    // 5. Range and multirange polymorphism: lower() and upper() return the subtype.
    q('select lower(int4range(1, 5)), upper(tstzrange(now(), null))', [
        'lower',
        'upper'
    ]),
    q(
        `select lower(daterange('2024-01-01', '2024-02-01')) as d, upper(numrange(1, 2.5)) as n,
         lower(int8multirange(int8range(1, 3))) as m, isempty(int4range(1, 1)) as e`,
        ['d', 'n', 'm']
    ),
    q(
        `select range_merge(int4range(1, 2), int4range(5, 6)) as r, int4range(1, 5) * int4range(3, 9) as i,
         unnest(int4multirange(int4range(1, 2), int4range(4, 5))) as u, multirange(int4range(1, 2)) as m`,
        ['u']
    ),
    // 6. Array and row comparison.
    q('select array[1, 2] < array[1, 3]'),
    q(
        "select tags = array['a'] as eq, tags <> $1 as ne, tags > '{b}' as gt, array[id] <= array[1] as le from products"
    ),
    q(
        'select (qty, unit_cents) < (1, 2) as lt, row(order_id, product_id) = ($1, $2) as eq from order_lines'
    )
];
