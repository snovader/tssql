// strictNotNull, the functions whose result the analysis of a described statement calls NOT NULL
// over non-null arguments, against Postgres (PGlite): each strict overload of each function is
// called with edge values of its arguments' types, and none may give NULL. An error is not NULL.
// The overloads that the analysis tells apart, lower() and upper() of a range and substring() by
// a pattern, are left out.
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { strictNotNull } from '../source/strictness.ts';
import { callIsNull, edgeCalls, setup, type Overload } from './edge-values.ts';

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
