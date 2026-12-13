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
    date: ["'infinity'", "'-infinity'", "'2020-01-01'"],
    'timestamp without time zone': [
        "'infinity'",
        "'-infinity'",
        "'2020-01-01'"
    ],
    'timestamp with time zone': ["'infinity'", "'-infinity'", "'2020-01-01'"],
    'time without time zone': ["'00:00'"],
    'time with time zone': ["'00:00+00'"],
    interval: ["'infinity'", "'-infinity'", "'1 day'", "'0'"],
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

/** At most this many calls of an overload: the first values of each argument come first. */
const maxCalls = 200;

export interface Overload {
    name: string;
    /** The arguments' types, as format_type() names them. */
    args: string[];
}

/** Calls of an overload with each combination of edge values; none where a type has none. */
export function edgeCalls(o: Overload): string[] {
    const lists = o.args.map(type =>
        (edgeValues[type] ?? []).map(v =>
            type.startsWith('any') || type === 'record' ? v : `${v}::${type}`
        )
    );
    if (lists.some(l => l.length === 0)) {
        return [];
    }
    let combos: string[][] = [[]];
    for (const list of lists) {
        const longer: string[][] = [];
        for (const c of combos) {
            for (const v of list) {
                if (longer.length < maxCalls) {
                    longer.push(c.concat(v));
                }
            }
        }
        combos = longer;
    }
    return combos.map(c => `pg_catalog."${o.name}"(${c.join(', ')})`);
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
