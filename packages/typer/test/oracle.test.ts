// The static typer against Postgres (PGlite) over the whole corpus: names, column types,
// parameter types and errors must agree, and nullability must match the hand-written truth.
import { beforeAll, describe, expect, it } from 'hypotes';
import type { DifferenceKind } from '../source/pglite.ts';
import { suites } from './corpus/index.ts';
import { runSuite, short, type Outcome } from './oracle.ts';

/**
 * Where the static typer and Postgres are known to disagree: a fragment of the statement, the
 * kind of difference, and why.
 */
const known: Array<[string, DifferenceKind, string]> = [
    [
        "tags || 'new' as more",
        'missed-error',
        "Postgres resolves text[] || unknown to array || array, then rejects 'new' as an array literal; the static typer does not parse literals"
    ],
    [
        'select id, count(*) from orders',
        'missed-error',
        'Postgres checks that ungrouped columns are not used outside aggregates'
    ]
];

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
                if (o === undefined) {
                    throw new Error('not run');
                }
                const expected = known.find(([fragment]) => c.sql.includes(fragment));
                const got = o.difference;
                if (expected !== undefined) {
                    expect(got?.kind, expected[2]).toBe(expected[1]);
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
