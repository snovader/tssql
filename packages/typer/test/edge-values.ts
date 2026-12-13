// Calls of Postgres' own functions with edge values of their arguments' types, on PGlite: empty,
// zero, NaN, infinity, an empty array, a JSON null, an OID of nothing. They tell where a strict
// function gives NULL for arguments that are not, for strictness.test.ts, which checks the
// functions that the analysis calls NOT NULL, and for scripts/strictness-sweep.ts, which finds
// the exceptions that the static typer follows.
import type { PGlite } from '@electric-sql/pglite';

/** What the calls need in the database: a sequence with a value in the session, and a table. */
export const setup =
    "create sequence seq; select nextval('seq'); create table tbl (a int)";

/** Values of each type, by format_type()'s name for it; polymorphic types get an int and a text. */
const edgeValues: Record<string, string[]> = {
    text: ["''", "'a'", "'x y'", "'1'", "'nope'"],
    'character varying': ["''", "'a'"],
    name: ["''", "'a'", "'nope'"],
    character: ["''", "'a'"],
    '"char"': ["'a'"],
    smallint: ['0', '1', '-1'],
    integer: ['0', '1', '-1', '2'],
    bigint: ['0', '1', '-1'],
    oid: ['0', "'tbl'::regclass::oid"],
    numeric: ['0', '-1', '1.5', "'NaN'", "'Infinity'", "'-Infinity'"],
    real: ['0', '-1', "'NaN'", "'Infinity'"],
    'double precision': [
        '0',
        '-1',
        '0.5',
        "'NaN'",
        "'Infinity'",
        "'-Infinity'"
    ],
    boolean: ['true', 'false'],
    date: [
        "'infinity'",
        "'-infinity'",
        "'2020-01-01'",
        "'4713-01-01 BC'",
        "'5874897-12-31'"
    ],
    'timestamp without time zone': [
        "'infinity'",
        "'-infinity'",
        "'2020-01-01 12:34:56.789'",
        "'4713-01-01 BC'",
        "'294276-12-31 23:59:59.999999'"
    ],
    'timestamp with time zone': [
        "'infinity'",
        "'-infinity'",
        "'2020-01-01 12:34:56.789+00'",
        "'4713-01-01 00:00+00 BC'",
        "'294276-12-30 23:59:59.999999+00'"
    ],
    'time without time zone': ["'00:00'", "'24:00'", "'23:59:59.999999'"],
    'time with time zone': ["'00:00+00'", "'24:00-15:59'", "'00:00+15:59'"],
    interval: [
        "'infinity'",
        "'-infinity'",
        "'1 day'",
        "'0'",
        "'1 mon 2 days 03:04:05.678'",
        "'178000000 years'",
        "'-178000000 years'"
    ],
    bytea: ["''", "'\\x00'"],
    json: ["'null'", "'{}'", "'[]'", "'1'", "'[null]'", '\'{"a": null}\''],
    jsonb: ["'null'", "'{}'", "'[]'", "'1'", "'[null]'", '\'{"a": null}\''],
    jsonpath: ["'$.a'", "'strict $.a'"],
    'text[]': ["'{}'", "'{NULL}'", "'{a,b}'"],
    uuid: ["'00000000-0000-0000-0000-000000000000'"],
    regclass: ["'seq'", "'tbl'", '0'],
    regconfig: ["'simple'"],
    regtype: ["'int4'", '0'],
    regproc: ["'now'", '0'],
    regprocedure: ["'now()'", '0'],
    regrole: ['0'],
    regnamespace: ['0'],
    tsvector: ["''", "'a'"],
    tsquery: ["''", "'a'"],
    xid: ["'0'", "'1'"],
    xid8: ["'0'", "'1'"],
    inet: ["'1.2.3.4'", "'::1'"],
    cidr: ["'1.2.3.0/24'"],
    macaddr: ["'00:00:00:00:00:00'"],
    point: ["'(0,0)'", "'(NaN,NaN)'"],
    lseg: ["'[(0,0),(1,0)]'", "'[(0,0),(0,0)]'", "'[(0,1),(1,1)]'"],
    line: ["'{1,0,0}'", "'{0,1,0}'", "'{1,0,-1}'"],
    box: ["'((0,0),(1,1))'", "'((5,5),(6,6))'"],
    path: ["'((0,0),(1,1))'", "'[(0,0)]'"],
    polygon: ["'((0,0),(1,0),(0,1))'", "'((0,0))'"],
    circle: ["'<(0,0),1>'", "'<(0,0),0>'"],
    int4range: ["'empty'", "'[1,)'", "'[1,2)'"],
    int4multirange: ["'{}'", "'{[1,)}'"],
    xml: ["'<a/>'"],
    money: ['0'],
    bit: ["'1'"],
    pg_lsn: ["'0/0'"],
    record: ['row(1)', 'row(null)'],
    anyelement: ['1', "'a'::text"],
    anynonarray: ['1', "'a'::text"],
    anyarray: [
        "'{}'::int[]",
        "'{NULL}'::int[]",
        "'{1,2}'::int[]",
        "'{{1}}'::int[]",
        "'{}'::text[]"
    ],
    anycompatible: ['1'],
    anycompatiblearray: ["'{}'::int[]", "'{NULL}'::int[]", "'{1,2}'::int[]"],
    anyrange: ["'empty'::int4range", "'[1,)'::int4range"],
    anymultirange: ["'{}'::int4multirange", "'{[1,)}'::int4multirange"]
};

/** The edge values of a type, by format_type()'s name for it, cast to it; none where it has none. */
export function edgeValuesOf(type: string): string[] {
    const values = edgeValues[type] ?? [];
    return type.startsWith('any') || type === 'record'
        ? values
        : values.map(v => `${v}::${type}`);
}

/**
 * Calls of an overload beyond those that try each value of each argument: the whole product of
 * the values where it is no larger, else this many spread evenly over it.
 */
const maxCalls = 200;

export interface Overload {
    name: string;
    /** The arguments' types, as format_type() names them. */
    args: string[];
}

/**
 * Calls of an overload with edge values; none where a type has none. Every value of each
 * argument is tried with the others at their first, so that a function of many arguments meets
 * NaN and infinity in each, and then combinations of them.
 */
export function edgeCalls(o: Overload): string[] {
    const lists = o.args.map(edgeValuesOf);
    if (lists.some(l => l.length === 0)) {
        return [];
    }
    const call = (values: string[]): string =>
        `pg_catalog."${o.name}"(${values.join(', ')})`;
    const calls = new Set<string>();

    for (const [i, list] of lists.entries()) {
        for (const v of list) {
            calls.add(call(lists.map((l, j) => (j === i ? v : l[0]))));
        }
    }

    // The product's combinations, numbered with the last argument varying fastest
    const total = lists.reduce((n, l) => n * l.length, 1);
    const count = Math.min(total, maxCalls);
    for (let k = 0; k < count; k++) {
        calls.add(call(combination(lists, Math.floor((k * total) / count))));
    }
    return [...calls];
}

/** The combination of values that an index into the product of the lists numbers. */
function combination(lists: string[][], index: number): string[] {
    const values: string[] = [];
    let rest = index;
    for (let i = lists.length - 1; i >= 0; i--) {
        const list = lists[i];
        values.push(list[rest % list.length]);
        rest = Math.floor(rest / list.length);
    }
    return values.reverse();
}

/**
 * Whether a call gives NULL: undefined where it errors, since an error is not NULL. A
 * set-returning function's first rows are looked at: generate_series() to infinity has no end.
 */
export async function callIsNull(
    pg: PGlite,
    call: string
): Promise<boolean | undefined> {
    try {
        const result = await pg.query<{ null: boolean }>(
            `select exists (select from (select ${call} as v limit 10) s where v is null) as null`
        );
        return result.rows[0]?.null;
    } catch {
        return undefined;
    }
}
