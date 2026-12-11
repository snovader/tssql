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
        'range between 1 preceding and current row',
        'missed-error',
        'Postgres checks that a RANGE frame with an offset orders by one column of a type with in_range support; the static typer does not check window frames'
    ],
    [
        'MERGE INTO vehicles',
        'gave-up',
        'MERGE is not typed statically; the cross-check answers it'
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
