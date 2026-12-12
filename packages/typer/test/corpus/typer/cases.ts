import { q, type Case } from '../../case.ts';

/** The prototype's typer tests, over typer/schema.sql. */
export const cases: Case[] = [
    q('select id, name, email, created_at from users where id = $1', ['email']),
    q('select moods, email, tags from users, posts', ['email']),
    q("select 'happy'::mood as m"),
    q('select id from posts where views > $1'),
    q(
        'select u.id, p.title from users u left join posts p on p.author_id = u.id',
        ['title']
    ),
    q(
        'select u.id, p.title from users u left join posts p on p.author_id = u.id where p.title = $1'
    ),
    q('select body from posts where body is not null'),
    q(
        "select count(*) as n, count(*)::int as m, coalesce(body, '') as b, max(views) as top, exists(select 1) as e, 1 as one, title || '!' as t from posts group by body, title"
    ),
    q('with x as (select id from users) select id from x'),
    q('select id from users union select id from posts'),
    q('insert into users (name, email) values ($1, $2) returning id'),
    q('update users set email = $1, name = $2 where id = $3'),
    q('select id from posts where ($1::int is null or author_id = $1)'),
    q('select id from posts where body is not distinct from $1'),
    q(
        'select u.id, p.title, u.moods from users u left join posts p on p.author_id = u.id where u.id = $1',
        ['title']
    ),
    // What the README lists among the statements that the static typer gives up on
    q('select json_array(select id from users) as ids'),
    q("select (row(1, 'a')).f1"),
    q("select (pair).f1 from (select row(1, 'a') as pair) pairs")
];
