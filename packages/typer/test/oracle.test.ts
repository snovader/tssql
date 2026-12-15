// The static typer against Postgres (PGlite) over the whole corpus: names, column types,
// parameter types and errors must agree, but for the differences known.ts lists; nullability
// must match the hand-written truth; and where a suite has seed rows, the rows a statement
// returns must fit the static answer. Postgres' answer gets its nullability from the analysis of
// the described statement, which must call nullable every column that can be NULL. A describer
// that doesn't say whether a statement returns rows must get Postgres' answer all the same.
import { beforeAll, describe, expect, it } from 'hypotes';
import { columnType } from '../source/render.ts';
import type { Typing } from '../source/typer.ts';
import { suites } from './corpus/index.ts';
import { known, knownDescribed } from './known.ts';
import { runSuite, short, type Outcome } from './oracle.ts';

/** Statements whose hand-written nullability the checker cannot judge column by column. */
const unjudged = new Set([
    // Two columns named total_cents: the truth names a column once.
    'select * from big_orders join order_summaries using (id)'
]);

for (const suite of suites) {
    describe(`static typer vs PGlite: ${suite.name}`, () => {
        const outcomes = new Map<string, Outcome>();
        beforeAll(async () => {
            for (const o of (await runSuite(suite)).outcomes) {
                outcomes.set(o.case.sql, o);
            }
        });

        for (const c of suite.cases) {
            it(c.sql, () => {
                const o = outcomes.get(c.sql);
                if (o == null) {
                    throw new Error('not run');
                }
                // Whatever else differs, what the static typer says of a statement must hold when
                // it is run.
                expect(o.unsound, `static: ${short(o.static)}`).toEqual([]);
                // A suite with seed rows runs every statement that both typers accept: one with
                // parameters needs its arguments in the corpus.
                if (
                    suite.seed != null &&
                    o.static.kind === 'typed' &&
                    o.postgres.kind === 'typed'
                ) {
                    expect(o.ran, 'not run: the case needs args').toBe(true);
                }
                // Where the case says what its json columns render as, they do.
                if (c.json != null) {
                    expect(jsonColumns(o.static), `static: ${short(o.static)}`).toEqual(c.json);
                }
                // Where the statement's author said whether Postgres refuses it, Postgres agrees.
                if (c.invalid != null) {
                    expect(o.postgres.kind === 'error', `postgres: ${short(o.postgres)}`).toBe(
                        c.invalid
                    );
                }
                if (c.syntax != null) {
                    expect(
                        o.postgres.kind === 'error' && o.postgres.syntax,
                        `postgres: ${short(o.postgres)}`
                    ).toBe(c.syntax);
                }
                // Whether a statement returns rows is read from it where the describer doesn't
                // say, and must be what Postgres says
                expect(o.untold, 'by a describer that leaves out returnsRows').toEqual(o.postgres);
                // The analysis of the described statement calls no column NOT NULL that can be
                // NULL, but where known.ts says why.
                const notNull = knownDescribed.get(c.sql);
                if (notNull == null) {
                    expect(o.describedNotNull, `postgres: ${short(o.postgres)}`).toEqual([]);
                } else {
                    expect(o.describedNotNull, notNull.why).toEqual(notNull.columns);
                }
                const expected = known.get(c.sql);
                const got = o.difference;
                if (expected != null) {
                    expect(got?.kind, expected.why).toBe(expected.kind);
                    return;
                }
                expect(
                    got,
                    `static: ${short(o.static)}\npostgres: ${short(o.postgres)}`
                ).toBeUndefined();
                if (!unjudged.has(c.sql)) {
                    expect(o.wrongNulls, `nullability: ${short(o.static)}`).toEqual([]);
                }
            });
        }
    });
}

/** Each json or jsonb column of a typed statement, as it renders for PGlite. */
function jsonColumns(t: Typing): Record<string, string> | undefined {
    if (t.kind !== 'typed') {
        return undefined;
    }
    return Object.fromEntries(
        t.columns
            .filter(c => c.type.name === 'json' || c.type.name === 'jsonb')
            .map(c => [c.name, columnType(c, 'pglite')])
    );
}
