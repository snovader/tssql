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
    q("select (pair).f1 from (select row(1, 'a') as pair) pairs"),
    // Syntax errors are what Postgres' parser raises, whatever their SQLSTATE: the lexer's, the
    // grammar's and parser.c's. The analyzer's syntax_error (42601) is a semantic error.
    syntaxError('select id from users where', true),
    syntaxError("select 'abc", true),
    syntaxError('select id from users /* unterminated', true),
    syntaxError("select U&'\\00'", true),
    // invalid_escape_sequence (22025), from scan.l
    syntaxError("select e'\\u00'", true),
    // windowing_error (42P20), from gram.y
    syntaxError(
        'select sum(views) over (order by id rows between 1 following and current row) from posts',
        true
    ),
    // syntax_error (42601), from the analyzer and from exec_parse_message
    syntaxError('insert into users (name, email) values ($1)', false),
    syntaxError(
        'select id from posts where (id, author_id) in (select id from users)',
        false
    ),
    syntaxError('select id from users; select id from posts', false),
    // Described with no columns: of these, only a SELECT returns rows, which a describer that
    // doesn't say so has to read from the statement
    ...[
        'select from users',
        'select from users where id = $1 for update',
        'select',
        'with x as (select id from users) select from x',
        'with gone as (delete from posts where id = $1 returning id) select from gone',
        '(select from users) union all (select from posts)',
        'with x as (select id from users) delete from posts where author_id in (select id from x)',
        'insert into users (name, email) select name, email from users where id = $1',
        'delete from posts where id = $1'
    ].map(sql => q(sql, undefined, 'described with no columns'))
];

/** A statement that Postgres refuses, and whether its parser does */
function syntaxError(sql: string, syntax: boolean): Case {
    return { ...q(sql), invalid: true, syntax };
}
