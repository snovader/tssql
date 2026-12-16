import { q, type Case } from '../../case.ts';

/**
 * Built-in functions and operators that are NULL for arguments that are not, and the rows a
 * write's RETURNING shows, over nullability/schema.sql. Each `nullable` was written by running the
 * statement on PGlite over the seed rows: every column it lists came back NULL. The suite runs
 * them again, so that a column the static typer calls NOT NULL must hold no NULL.
 */
export const cases: Case[] = [
    // The catalog's functions, of an object that isn't there or has no comment
    q("select obj_description('pairs'::regclass, 'pg_class') as d", ['d']),
    q("select col_description('pairs'::regclass, 1) as d", ['d']),
    q("select pg_get_serial_sequence('pairs', 'x') as s", ['s']),
    q('select pg_relation_size(0::oid) as n, pg_table_size(0::oid) as t', [
        'n',
        't'
    ]),
    q("select has_table_privilege(0::oid, 'select') as p", ['p']),
    q(
        "select to_regrole('nope') as r, to_regoper('nope') as o, to_regcollation('nope') as c",
        ['r', 'o', 'c']
    ),
    q("select pg_xact_commit_timestamp('1'::xid) as t", ['t']),
    q('select pg_get_viewdef(0::oid) as v', ['v']),
    // A strict path that isn't there, its error suppressed
    q(
        "select jsonb_path_exists(data, 'strict $.a', '{}', true) as e from items",
        ['e']
    ),
    q("select data @? 'strict $.a' as e from items", ['e']),
    // ntile() of a NULL; a VARIADIC call of a NULL array
    q('select ntile(label::int) over () as n from items', ['n']),
    q('select ntile(2) over () as n from items', []),
    q(
        'select concat(variadic null::text[]) as c, json_build_array(variadic null::text[]) as j',
        ['c', 'j']
    ),
    q("select concat(variadic array['a']) as c", []),
    // Geometric intersections that don't meet, and closest points of parallels
    q("select '((0,0),(1,1))'::box # '((5,5),(6,6))'::box as b", ['b']),
    q("select '[(0,0),(1,0)]'::lseg # '[(0,1),(1,1)]'::lseg as p", ['p']),
    q("select '{1,0,0}'::line # '{1,0,-1}'::line as p", ['p']),
    q("select '[(0,0),(1,0)]'::lseg ## '[(0,1),(1,1)]'::lseg as p", ['p']),
    q("select '{0,1,0}'::line ## '[(0,1),(1,1)]'::lseg as p", ['p']),
    // Of NaN or infinity, or an empty format
    q(
        "select scale('NaN'::numeric) as s, extract(day from 'infinity'::timestamp) as d, to_number('1', '') as n",
        ['s', 'd', 'n']
    ),
    // extract() and date_part() of a field that grows with an infinite value, or of a time of
    // day, which isn't infinite, give a value; of another field, NULL for infinity
    q(
        "select extract(epoch from at) as e, extract(Year from at) as y, extract('Millennium' from ts) as m, date_part('century', ts) as c, extract(isoyear from d) as i, extract(julian from d) as j from moments",
        []
    ),
    q(
        "select extract(day from at) as d, extract(hour from ts) as h, date_part('month', d) as m, extract(timezone from at) as z from moments",
        ['d', 'h', 'm', 'z']
    ),
    q(
        "select extract(hour from tod) as h, extract(minute from todz) as m, date_part('Microseconds', tod) as u, date_part('timezone', todz) as z from moments",
        []
    ),
    q(
        "select extract(day from span) as d, extract(hour from span) as h, extract(epoch from span) as e, extract(minute from span) as m, date_part('month', span) as n from moments",
        ['m', 'n']
    ),
    q(
        "select date_part(case when id = 2 then 'day' else 'year' end, at) as f from moments",
        ['f']
    ),
    // time() of a timestamp, or of a date cast to one, but not of a time of day or an interval
    q(
        'select pg_catalog.time(at) as t, pg_catalog.time(d) as u, pg_catalog.timetz(at) as z from moments',
        ['t', 'u', 'z']
    ),
    q(
        'select pg_catalog.time(todz) as t, pg_catalog.timetz(tod) as z, pg_catalog.time(span) as s from moments where id = 1',
        []
    ),
    // Of a path, which may be open, but not of a box or a circle; of a format that isn't empty
    q('select area(b) as b, area(c) as c, area(p) as p from moments', ['p']),
    q("select to_number(id::text, '9') as n from moments", []),
    // An infinite timestamp has no time of day
    q(
        "select 'infinity'::timestamptz::time as t, 'infinity'::timestamp::time as u, '2020-01-01'::date::timestamp as d",
        ['t', 'u']
    ),
    // Of an object that isn't there, a path of one point, statistics of nothing
    q(
        "select pg_table_is_visible(0) as v, area('[(0,0)]'::path) as a, pg_stat_get_last_vacuum_time(0) as s",
        ['v', 'a', 's']
    ),
    // A generated column, computed again from what SET assigns
    q('update derived set a = null where g is not null returning g', ['g']),
    // OLD of an INSERT and NEW of a DELETE are rows that aren't there
    q("insert into derived (id, a) values (3, 'b') returning old.*", [
        'id',
        'a',
        'g',
        'k'
    ]),
    q('delete from derived where id = 2 returning new.*', [
        'id',
        'a',
        'g',
        'k'
    ]),
    q('delete from derived where id = 2 returning old.*', ['a', 'g']),
    // ...read beside a star, or in parentheses
    q(
        'insert into derived (id, a) values (3, null) returning new.*, old.k as old_k',
        ['a', 'g', 'old_k']
    ),
    q(
        'insert into derived (id, a) values (4, null) on conflict (id) do update set a = null returning new.*, old.id as old_id',
        ['a', 'g', 'old_id']
    ),
    q('delete from derived where id = 2 returning old.*, new.id as new_id', [
        'a',
        'g',
        'new_id'
    ]),
    q("insert into derived (id, a) values (3, 'b') returning (old).k", ['k']),
    q('delete from derived where id = 2 returning (new).k', ['k']),
    // An alias's column names rename the table's columns: `id` is label, `name` is id
    q("select id || '' as v from items as x(name, id)", ['v']),
    q('select name + 1 as v from items as x(name, id)', []),
    // A column of a NOT NULL domain, NULL in a table through an empty scalar sub-SELECT, and in a
    // view or a materialized view through an outer join's null side. Only the column's own NOT
    // NULL holds.
    q('select n, m from tallies', ['n']),
    q('select n from tally_view', ['n']),
    q('select n from tally_snapshot', ['n'])
];
