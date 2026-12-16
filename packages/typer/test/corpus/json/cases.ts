import { q, type Case } from '../../case.ts';

/**
 * A statement whose json columns render, for PGlite, as given. The types are written by hand from
 * what Postgres writes into JSON (json_categorize_type); the seed rows check that they hold.
 */
function j(
    sql: string,
    json: Record<string, string>,
    args?: unknown[],
    note?: string
): Case {
    return {
        ...q(sql, undefined, note),
        json,
        ...(args && { args })
    };
}

/** A float or numeric: NaN and the infinities are strings in JSON. */
const num = 'number | "NaN" | "Infinity" | "-Infinity"';

/**
 * A members row, as to_json writes it: its own column names, with their nullability. `rank` is of
 * a NOT NULL domain, which doesn't keep a NULL out of the column.
 */
const member = `{ id: number; team_id: number | null; name: string; nickname: string | null; rate: ${num} | null; ratio: ${num}; joined: string; birthday: string | null; avatar: string | null; priority: "low" | "high"; level: unknown; spot: { x: number | null; y: number | null } | null; tags: unknown[]; grid: unknown[] | null; rank: ${num} | null }`;

const team =
    '{ id: number; name: string; DisplayName: string | null; founded: string | null; settings: unknown; notes: unknown }';

/** JSON built in statements, over json/schema.sql with json/seed.sql. */
export const cases: Case[] = [
    // How each type is written into JSON
    j(
        "select json_build_object('id', m.id, 'name', m.name, 'nickname', m.nickname, 'rate', m.rate, 'ratio', m.ratio, 'joined', m.joined, 'birthday', m.birthday, 'avatar', m.avatar, 'priority', m.priority) as doc from members m",
        {
            doc: `{ id: number; name: string; nickname: string | null; rate: ${num} | null; ratio: ${num}; joined: string; birthday: string | null; avatar: string | null; priority: "low" | "high" }`
        }
    ),
    j(
        "select jsonb_build_object('level', m.level, 'spot', m.spot, 'tags', m.tags, 'grid', m.grid, 'rank', m.rank) as doc from members m",
        {
            doc: `{ level: unknown; spot: { x: number | null; y: number | null } | null; tags: unknown[]; grid: unknown[] | null; rank: ${num} | null }`
        },
        undefined,
        'an enum with a cast to json of its own is what the cast makes of it; an array may have any dimensions'
    ),
    j(
        "select json_build_object('due', k.due, 'estimate', k.estimate, 'weight', k.weight, 'done', k.done) as doc from tasks k",
        {
            doc: '{ due: string | null; estimate: string | null; weight: number | null; done: boolean }'
        }
    ),
    j("select json_build_object('id', t.id) as doc from teams t", {
        doc: '{ id: number }'
    }),
    j(
        "select json_build_object('naïve 😀', t.\"DisplayName\", 'name', t.name) as doc from teams t",
        { doc: '{ "naïve 😀": string | null; name: string }' }
    ),
    j("select json_build_object('none', null, 'text', 'x') as doc", {
        doc: '{ none: null; text: string }'
    }),
    j("select json_build_object('a', 1, 'a', 'x') as doc", {
        doc: '{ a: string }'
    }),
    j("select jsonb_build_object('a', 1, 'a', 'x') as doc", {
        doc: '{ a: string }'
    }),
    j('select json_build_object(1, m.name) as doc from members m', {
        doc: '{ "1": string }'
    }),
    j('select json_build_object() as o, jsonb_build_array() as a', {
        o: 'Record<string, never>',
        a: '[]'
    }),
    j(
        'select json_build_array(m.id, m.name, m.nickname, m.tags) as doc from members m',
        { doc: '[number, string, string | null, unknown[]]' }
    ),
    j(
        "select json_build_object('id', $1::int, 'label', $2::text) as doc",
        { doc: '{ id: number; label: string }' },
        [1, 'x']
    ),

    // Whole rows
    j('select to_json(m) as doc from members m', { doc: member }),
    j('select to_jsonb(t) as doc from teams t', { doc: team }),
    j(
        'select row_to_json(x) as doc from teams as x(a, b)',
        { doc: team },
        undefined,
        "an alias doesn't rename a table's row: its fields keep the columns' names"
    ),
    j(
        'select row_to_json(s) as doc from (select id, name as label from teams) s(key)',
        { doc: '{ key: number; label: string }' }
    ),
    j("select to_json(v) as doc from (values (1, 'a'), (2, null)) v", {
        doc: '{ column1: number; column2: string | null }'
    }),
    j(
        'with w as (select id, founded from teams) select to_jsonb(w) as doc from w',
        { doc: '{ id: number; founded: string | null }' }
    ),
    j(
        'select to_jsonb(m) as doc from tasks k left join members m on m.id = k.member_id',
        { doc: `${member} | null` }
    ),
    j("select to_json(row(m.id, m.name, 'x')) as doc from members m", {
        doc: '{ f1: number; f2: string; f3: string }'
    }),
    j('select to_json(m.spot) as doc from members m', {
        doc: '{ x: number | null; y: number | null } | null'
    }),
    j('select to_json(f) as doc from generate_series(1, 2) as f', {
        doc: 'number'
    }),

    // Aggregates
    j(
        "select t.id, coalesce(json_agg(m order by m.id) filter (where m.id is not null), '[]') as members from teams t left join members m on m.team_id = t.id group by t.id",
        { members: `(${member})[]` },
        undefined,
        "the one-to-many idiom: FILTER rules out the outer join's NULL rows"
    ),
    j(
        "select t.id, json_agg(json_build_object('id', m.id, 'nickname', m.nickname) order by m.id) filter (where m.id is not null) as members from teams t left join members m on m.team_id = t.id group by t.id",
        { members: '({ id: number; nickname: string | null })[] | null' },
        undefined,
        'the arguments of an aggregate see the rows its FILTER lets through'
    ),
    j(
        "select t.id, json_agg(json_build_object('id', m.id)) filter (where t.id > 0) as members from teams t left join members m on m.team_id = t.id group by t.id",
        { members: '({ id: number | null })[] | null' },
        undefined,
        "a FILTER that tests another table's columns rules out no NULL row"
    ),
    j(
        'select t.id, json_agg(m) as members from teams t left join members m on m.team_id = t.id group by t.id',
        { members: `(${member} | null)[]` }
    ),
    j(
        'select t.id, json_agg(m.name order by m.name desc) as names from teams t left join members m on m.team_id = t.id group by t.id',
        { names: '(string | null)[]' }
    ),
    j(
        'select json_agg(m.nickname) filter (where m.nickname is not null) as names from members m',
        { names: 'string[] | null' }
    ),
    j(
        "select json_agg(m.nickname) filter (where m.priority = 'high') as names from members m",
        { names: '(string | null)[] | null' }
    ),
    j('select json_agg_strict(m.nickname) as names from members m', {
        names: 'string[] | null'
    }),
    j(
        "select m.team_id, jsonb_agg(jsonb_build_object('id', m.id, 'rate', m.rate) order by m.id) as rates from members m group by m.team_id",
        { rates: `({ id: number; rate: ${num} | null })[]` }
    ),
    j('select jsonb_object_agg(k.title, k.done) as done from tasks k', {
        done: 'Record<string, boolean> | null'
    }),
    j(
        'select json_object_agg(t.name, t.founded) as founded from teams t group by t.id',
        { founded: 'Record<string, string | null>' }
    ),
    j(
        'select jsonb_object_agg_strict(m.name, m.nickname) as nicknames from members m',
        { nicknames: 'Record<string, string> | null' }
    ),
    j(
        "select coalesce(jsonb_object_agg(k.title, k.weight), '{}') as weights from tasks k",
        { weights: 'Record<string, number | null>' }
    ),
    j('select json_agg(t.settings) as settings from teams t', {
        settings: 'unknown[] | null'
    }),
    j(
        'select m.team_id, json_agg(m.name) over (partition by m.team_id order by m.id) as names from members m',
        { names: 'string[]' }
    ),
    j(
        "select json_build_object('names', array_agg(m.nickname order by m.id)) as doc from members m",
        { doc: '{ names: (string | null)[] | null }' }
    ),

    // Nesting, subqueries, and what carries a shape through
    j(
        "select json_build_object('team', t.name, 'members', coalesce((select jsonb_agg(jsonb_build_object('name', m.name, 'tasks', coalesce((select json_agg(k.title order by k.id) from tasks k where k.member_id = m.id), '[]'::json))) from members m where m.team_id = t.id), '[]'::jsonb)) as tree from teams t",
        {
            tree: '{ team: string; members: { name: string; tasks: string[] }[] }'
        }
    ),
    j(
        "select json_build_object('titles', array(select k.title from tasks k where k.member_id = m.id order by k.id)) as doc from members m",
        { doc: '{ titles: string[] }' }
    ),
    j("select json_build_object('ids', array[m.id, 2]) as doc from members m", {
        doc: '{ ids: number[] }'
    }),
    j("select (select json_build_object('n', count(*)) from tasks) as doc", {
        doc: '{ n: number }'
    }),
    j(
        'with x as (select json_agg(t.name) as names from teams t) select names from x',
        { names: 'string[] | null' }
    ),
    j(
        "select v.doc from (values (json_build_object('a', 1)), (json_build_object('a', 2))) v(doc)",
        { doc: '{ a: number }' }
    ),
    j(
        "select json_build_object('k', 1) as v union all select json_build_object('k', 'x')",
        { v: '{ k: number } | { k: string }' }
    ),
    j("select json_build_object('a', m.id)::jsonb as doc from members m", {
        doc: '{ a: number }'
    }),
    j(
        "select case when m.nickname is null then '[]'::jsonb else jsonb_build_array(m.nickname) end as doc from members m",
        { doc: '[string | null] | []' }
    ),
    j('select \'{"a": [1, "x", null], "b": {}}\'::jsonb as doc', {
        doc: '{ a: [number, string, null]; b: Record<string, never> }'
    }),
    j(
        "insert into tasks (id, title, done) values (10, 'new', false) returning json_build_object('id', id, 'title', title, 'due', due) as doc",
        { doc: '{ id: number; title: string; due: string | null }' }
    ),

    // Where the shape can't be told: opaque json
    j('select t.settings, t.notes from teams t', {
        settings: 'unknown | null',
        notes: 'unknown | null'
    }),
    j("select coalesce(t.settings, '{}') as settings from teams t", {
        settings: 'unknown'
    }),
    j('select json_build_object(m.name, m.id) as doc from members m', {
        doc: 'unknown'
    }),
    j("select jsonb_build_object(variadic array['a', 'b']) as doc", {
        doc: 'unknown'
    }),
    j('select to_json(m.level) as doc from members m', {
        doc: 'unknown | null'
    }),
    j(
        'select to_json(r) as doc from jsonb_to_record(\'{"a": 1}\') as r(a int, b text)',
        { doc: 'unknown' },
        undefined,
        "a function's row: a function with OUT parameters names its fields, not the alias"
    ),
    j("select json_object('a': 1) as doc", { doc: 'unknown' }),
    j("select t.name::json as doc from teams t where t.name = '1'", {
        doc: 'unknown'
    }),
    j(
        "with recursive r(n, doc) as (select 1, json_build_object('n', 1) union all select n + 1, json_build_object('m', n) from r where n < 3) select doc from r",
        { doc: 'unknown' }
    )
];
