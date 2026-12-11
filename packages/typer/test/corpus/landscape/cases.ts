import { q, type Case } from '../../case.ts';

/**
 * One or more cases for each documented nullability bug in other tools, with the truth: exactly
 * the listed columns can be NULL.
 */
export const cases: Case[] = [
    // Join side: a RIGHT or FULL join nulls every table joined before it (sqlc#4690).
    q(
        `select u.name, p.title, c.body from users u join posts p on p.author_id = u.id
         right join comments c on c.post_id = p.id`,
        ['name', 'title'],
        'sqlc#4690'
    ),
    q(
        `select u.name, p.title, c.body from users u join posts p on p.author_id = u.id
         full join comments c on c.post_id = p.id`,
        ['name', 'title', 'body'],
        'sqlc#4690'
    ),
    q(
        `select u.name, p.title, t.label from users u left join posts p on p.author_id = u.id
         right join tags t on true`,
        ['name', 'title'],
        'sqlc#4690'
    ),
    // Left join to a subquery (sqlc#4117).
    q(
        `select u.id, s.author_id, s.n, s.last from users u
         left join (select author_id, count(*) as n, max(published_at) as last from posts group by author_id) s
         on s.author_id = u.id`,
        ['author_id', 'n', 'last'],
        'sqlc#4117'
    ),
    q(
        `select u.id, s.title from users u
         left join (select author_id, title from posts where rating > 3) s on s.author_id = u.id`,
        ['title'],
        'sqlc#4117'
    ),
    // Self-join (sqlc#3269).
    q(
        'select e.name, m.name as manager from users e left join users m on m.id = e.manager_id',
        ['manager'],
        'sqlc#3269'
    ),
    q(
        'select e.name, m.name as manager from users e join users m on m.id = e.manager_id',
        [],
        'sqlc#3269'
    ),
    // A whole row of a left-joined table (sqlc.embed, sqlc#2997).
    q(
        'select u.id, p from users u left join posts p on p.author_id = u.id',
        ['p'],
        'sqlc#2997'
    ),
    q(
        'select u.name, p.* from users u left join posts p on p.author_id = u.id',
        ['id', 'author_id', 'title', 'body', 'tags', 'rating', 'published_at'],
        'sqlc#2997'
    ),
    // Casts keep nullability (sqlc#3710).
    q(
        'select bio::text as b, id::text as i, score::numeric as s, created_at::date as d from users',
        ['b', 's'],
        'sqlc#3710'
    ),
    q(
        'select cast(score as text) as s, name::varchar(10) as n from users',
        ['s'],
        'sqlc#3710'
    ),
    // UNION merges both arms (sqlc#2080; pgtyped#431 the other way).
    q('select name from users union select null', ['name'], 'sqlc#2080'),
    q(
        'select bio from users union all select name from users',
        ['bio'],
        'sqlc#2080'
    ),
    q(
        'select name from users union all select bio from users',
        ['name'],
        'sqlc#2080'
    ),
    q(
        'select id from users union select author_id from posts',
        [],
        'pgtyped#431'
    ),
    q(
        'select title from posts except select body from posts',
        [],
        'EXCEPT keeps the left'
    ),
    // Arithmetic follows its operands' nullability and types (sqlc output_columns.go).
    q(
        `select score + 1 as a, id + 1 as b, id * 2.5 as c, score / 2 as d, id::int8 + 1 as e,
         rating * 2 as f from users, posts`,
        ['a', 'd', 'f'],
        'sqlc arithmetic'
    ),
    // CASE is nullable unless every branch is non-null; COALESCE non-null if any argument is.
    q(
        `select case when active then null else 1 end as a, case when active then 1 end as b,
         case when active then 1 else 2 end as c, case when active then score else id end as d from users`,
        ['a', 'b', 'd'],
        'sqlc CASE'
    ),
    q(
        `select coalesce(bio, lower(name)) as a, coalesce(bio, null) as b, coalesce(score, id) as c,
         coalesce(bio, upper(bio)) as d from users`,
        ['b', 'd'],
        'sqlc COALESCE'
    ),
    // COALESCE or CASE over a left-join column (sqldelight#6191).
    q(
        `select coalesce(p.title, null) as a, coalesce(p.title, '') as b,
         case when u.active then p.title else 'none' end as c from users u left join posts p on p.author_id = u.id`,
        ['a', 'c'],
        'sqldelight#6191'
    ),
    // Scalar and correlated subqueries (sqlc#4262, sqldelight#3552).
    q(
        `select u.id, (select max(p.published_at) from posts p where p.author_id = u.id) as last,
         (select p.title from posts p where p.author_id = u.id limit 1) as first from users u`,
        ['last', 'first'],
        'sqlc#4262'
    ),
    q(
        `select u.id, (select count(*) from posts p where p.author_id = u.id) as n,
         (select coalesce(sum(p.rating), 0) from posts p where p.author_id = u.id) as total from users u`,
        [],
        'sqldelight#3552: an aggregate without GROUP BY always gives one row'
    ),
    q(
        'select (select 1) as one, (select 1 where false) as none',
        ['none'],
        'sqldelight#3552'
    ),
    // Array elements can be NULL (sqlc#185).
    q(
        'select tags[1] as first, tags[1:2] as firsts, tags as all_tags from posts',
        ['first', 'firsts'],
        'sqlc#185'
    ),
    q('select unnest(tags) as tag from posts', ['tag'], 'sqlc#185'),
    q(
        'select t.tag from posts, unnest(posts.tags) as t(tag)',
        ['tag'],
        'sqlc#185'
    ),
    // Aggregates (sqlc#3028; sqlx#696 and prisma#25168 the other way).
    q(
        `select count(*) as a, count(bio) as b, max(id) as c, sum(score) as d, avg(id) as e,
         array_agg(name) as f, bool_or(active) as g from users`,
        ['c', 'd', 'e', 'f', 'g'],
        'sqlc#3028: an empty table makes them NULL'
    ),
    q(
        `select author_id, count(*) as a, max(id) as b, max(rating) as c, array_agg(title) as d,
         min(published_at) as e from posts group by author_id`,
        ['c', 'e'],
        'sqlc#3028: a group has a row'
    ),
    q(
        `select coalesce(sum(score), 0) as a, count(*) > 0 as b,
         case when count(*) > 0 then 'some' else 'none' end as c from users`,
        [],
        'prisma#25168'
    ),
    q('select count(*) as n from users where id = $1', [], 'sqlx#696'),
    // CTEs and LATERAL (sqlc#4182, sqlc#3381).
    q(
        `select u.id, l.title from users u
         cross join lateral (select title from posts p where p.author_id = u.id order by id desc limit 1) l`,
        [],
        'sqlc#4182'
    ),
    q(
        `select u.id, l.title from users u
         left join lateral (select title from posts p where p.author_id = u.id order by id desc limit 1) l on true`,
        ['title'],
        'sqlc#4182'
    ),
    q(
        'with x as (select id, coalesce(bio, $1) as bio from users) select bio from x',
        [],
        'sqlc#3381'
    ),
    q(
        `with recent as (select author_id, max(published_at) as last from posts group by author_id)
         select u.name, r.last from users u left join recent r on r.author_id = u.id`,
        ['last'],
        'sqlc#3381'
    ),
    // RETURNING old.* after INSERT ... ON CONFLICT (sqlx#4332).
    q(
        `insert into tags (label) values ($1) on conflict (label) do update set label = excluded.label
         returning old.id as old_id, new.id as new_id, old.label as old_label`,
        ['old_id', 'old_label'],
        'sqlx#4332'
    ),
    q(
        'insert into tags (label) values ($1) on conflict do nothing returning old.id as old_id, new.label',
        ['old_id'],
        'sqlx#4332'
    ),
    q(
        'delete from tags where id = $1 returning old.label as old_label, new.label as new_label',
        ['new_label'],
        'sqlx#4332, the other way round'
    ),
    // WHERE x IS NOT NULL narrows (landscape: rules to encode).
    q(
        'select bio, score from users where bio is not null and score > 0',
        [],
        'IS NOT NULL and strict tests narrow'
    ),
    q(
        'select u.id, p.title from users u left join posts p on p.author_id = u.id where p.id is not null',
        [],
        'a strict test on the null side undoes the outer join'
    )
];
