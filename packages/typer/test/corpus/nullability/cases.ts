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
    q('select name + 1 as v from items as x(name, id)', [])
];
