// strictNotNull, the functions whose result the analysis of a described statement calls NOT NULL
// over non-null arguments, against Postgres (PGlite): each strict overload of each function is
// called with edge values of its arguments' types, and none may give NULL. An error is not NULL.
// The overloads that the analysis tells apart, lower() and upper() of a range and substring() by
// a pattern, are left out. Then the functions that strictCallMayReturnNull() tells apart by their
// calls, for both typers: each call that it says gives a value, of an overload and literal
// arguments, is made with edge values of the others, and none may give NULL.
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import {
    strictCallMayReturnNull,
    strictCallsToldApart,
    strictNotNull
} from '../source/strictness.ts';
import { callIsNull, edgeCalls, edgeValuesOf, setup, type Overload } from './edge-values.ts';

let pg: PGlite;

beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    pg = await PGlite.create();
    await pg.exec(setup);
});

afterAll(() => pg.close());

describe('strictNotNull against PGlite', () => {
    const names = [...strictNotNull].sort();
    for (const name of names) {
        it(`${name}() gives a value for non-null arguments`, () => expectValues(name));
    }
});

describe('the calls that strictCallMayReturnNull() tells apart, against PGlite', () => {
    const names = [...strictCallsToldApart].sort();
    for (const name of names) {
        it(`${name}() gives a value where its call says it does`, () => expectToldValues(name));
    }
});

/**
 * Fields of extract() and date_part(): the names of datetime.c's tables for units; then names in
 * other cases, longer than the 10 characters that Postgres compares, and names that aren't
 * fields, the empty one among them.
 */
const fields = [
    'c cent centuries century dec decade decades decs mil millennia millennium mils',
    'y year years yr yrs d day days h hour hours hr hrs m min mins minute minutes',
    'mon mons month months qtr quarter s sec second seconds secs w week weeks',
    'ms msec msecond mseconds msecs millisecon milliseconds',
    'us usec usecond useconds usecs microsecon microseconds',
    'dow doy isodow isoyear epoch j jd julian mm ago @',
    'timezone timezone_h timezone_hour timezone_m timezone_minute',
    'Year EPOCH Millennium millenniums MILLENNIUMS microsecondsxyz',
    'nope infinity now today jan bc z'
]
    .flatMap(names => names.split(' '))
    .concat('');

/** Formats of to_number(), and the text edge values. */
const formats = ['9', '99', '9.99', 'FM9', '9G9', 'D', 'S9', 'PL99', 'V9', '9V9', 'RN', 'TH'];

/** String literals, by the index of the argument, that the functions are called with. */
const literals: Record<string, Record<number, string[]>> = {
    extract: { 0: fields },
    date_part: { 0: fields },
    to_number: { 1: [...formats, '', 'a', 'x y', '1', 'nope'] }
};

async function expectToldValues(name: string): Promise<void> {
    const nulls: string[] = [];
    let values = 0;
    for (const overload of await strictOverloads(name)) {
        for (const call of toldCalls(overload)) {
            const isNull = await callIsNull(pg, call);
            if (isNull === true) {
                nulls.push(call);
            } else if (isNull === false) {
                values++;
            }
        }
    }
    expect(nulls).toEqual([]);
    expect(values).toBeGreaterThan(0);
}

/**
 * The calls of an overload that strictCallMayReturnNull() says give a value: of each literal of
 * `literals` with each edge value of the other arguments, or of the edge values alone.
 */
function toldCalls(o: Overload & { types: number[] }): string[] {
    const own = literals[o.name] ?? {};
    const lists = o.args.map((type, i) =>
        own[i] == null ? edgeValuesOf(type) : own[i].map(quote)
    );
    const literal = (values: string[]) => (i: number) =>
        own[i] == null ? undefined : unquote(values[i]);

    const calls: string[] = [];
    for (const values of product(lists)) {
        if (!strictCallMayReturnNull(o.name, o.types, literal(values))) {
            calls.push(`pg_catalog."${o.name}"(${values.join(', ')})`);
        }
    }
    return calls;
}

/** Every combination of one value of each list. */
function product(lists: string[][]): string[][] {
    let all: string[][] = [[]];
    for (const list of lists) {
        const longer: string[][] = [];
        for (const values of all) {
            for (const v of list) {
                longer.push(values.concat(v));
            }
        }
        all = longer;
    }
    return all;
}

function quote(value: string): string {
    return `'${value.replaceAll("'", "''")}'`;
}

function unquote(literal: string): string {
    return literal.slice(1, -1).replaceAll("''", "'");
}

/** The function's strict overloads, with their arguments' types. */
async function strictOverloads(name: string): Promise<Array<Overload & { types: number[] }>> {
    const result = await pg.query<{ args: string[]; types: number[] }>(
        `select array(select format_type(t, null) from unnest(p.proargtypes) t) as args,
            p.proargtypes::oid[]::int[] as types
        from pg_proc p
        where p.pronamespace = 'pg_catalog'::regnamespace and p.proname = $1 and p.proisstrict
            and p.prokind = 'f'`,
        [name]
    );
    return result.rows.map(r => ({ name, args: r.args, types: r.types }));
}

async function expectValues(name: string): Promise<void> {
    const nulls: string[] = [];
    let values = 0;
    for (const overload of await overloads(name)) {
        for (const call of edgeCalls(overload)) {
            const isNull = await callIsNull(pg, call);
            if (isNull === true) {
                nulls.push(call);
            } else if (isNull === false) {
                values++;
            }
        }
    }
    expect(nulls).toEqual([]);
    // Some call gave a value: the edge values reached the function.
    expect(values).toBeGreaterThan(0);
}

/** The function's strict overloads, but those that the analysis tells apart. */
async function overloads(name: string): Promise<Overload[]> {
    const result = await pg.query<{ args: string[]; second: string | null }>(
        `select array(select format_type(t, null) from unnest(p.proargtypes) t) as args,
            (select typcategory::text from pg_type where oid = p.proargtypes[1]) as second
        from pg_proc p
        where p.pronamespace = 'pg_catalog'::regnamespace and p.proname = $1 and p.proisstrict
            and p.prokind = 'f'`,
        [name]
    );
    return result.rows
        .filter(r => !toldApart(name, r.args, r.second))
        .map(r => ({ name, args: r.args }));
}

function toldApart(name: string, args: string[], second: string | null): boolean {
    if (name === 'lower' || name === 'upper') {
        return args.some(a => a === 'anyrange' || a === 'anymultirange');
    }
    return name === 'substring' && second === 'S';
}
