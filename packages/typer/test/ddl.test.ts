// The DDL scenarios through the static typer and Postgres (PGlite): the same scripts refused, and
// after the others the same tables, views, columns and NOT NULLs, but for the differences
// known.ts lists.
import { describe, expect, it } from 'hypotes';
import { scenarios } from './corpus/ddl/scenarios.ts';
import { runScenario } from './ddl.ts';
import { knownDdl } from './known.ts';

describe('DDL scenarios: static catalog vs PGlite', () => {
    for (const scenario of scenarios) {
        it(scenario.name, async () => {
            const { differences } = await runScenario(scenario);
            const got = differences.map(d => `${d.kind} ${d.sql ?? ''}`.trim());
            const expected = (knownDdl[scenario.name] ?? []).map(d =>
                `${d.kind} ${d.sql ?? ''}`.trim()
            );
            expect(
                got.toSorted(),
                differences.map(d => `${d.kind}: ${d.detail}`).join('\n')
            ).toEqual(expected.toSorted());
            // What must never happen, known or not: a NOT NULL or a type Postgres does not have.
            expect(
                differences.filter(d => d.kind === 'unsound-not-null' || d.kind === 'wrong-type')
            ).toEqual([]);
        });
    }
});
