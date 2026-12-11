// The static typer and Postgres (PGlite) over a suite of the corpus: each statement typed by
// both, and their answers compared, with the hand-written nullability truth where there is one.
import { compare, PgliteDescriber, type Difference } from '../source/pglite.ts';
import { Schema, type Typing } from '../source/typer.ts';
import type { Case } from './case.ts';
import type { Suite } from './corpus/index.ts';

export interface Outcome {
    case: Case;
    static: Typing;
    postgres: Typing;
    difference: Difference | undefined;
    /** Columns whose nullability differs from the hand-written truth. */
    wrongNulls: string[];
}

export interface SuiteRun {
    schema: Schema;
    outcomes: Outcome[];
}

export async function runSuite(suite: Suite): Promise<SuiteRun> {
    const [schema, pg] = await Promise.all([
        Schema.load(suite.files),
        PgliteDescriber.open(suite.files)
    ]);
    try {
        const outcomes: Outcome[] = [];
        for (const c of suite.cases) {
            const own = schema.type(c.sql);
            const postgres = await pg.type(c.sql);
            outcomes.push({
                case: c,
                static: own,
                postgres,
                difference: compare(c.sql, own, postgres),
                wrongNulls: wrongNulls(c, own)
            });
        }
        return { schema, outcomes };
    } finally {
        await pg.close();
    }
}

function wrongNulls(c: Case, own: Typing): string[] {
    if (c.nullable === undefined || own.kind !== 'typed') {
        return [];
    }
    const truth = new Set(c.nullable);
    return own.columns
        .filter(col => col.nullable !== truth.has(col.name))
        .map(col => col.name);
}

/** A typing in one line. */
export function short(t: Typing): string {
    if (t.kind === 'error') {
        return `error: ${t.message}${t.position === undefined ? '' : ` @${t.position}`}`;
    }
    if (t.kind === 'gave-up') {
        return `gave up: ${t.reason}`;
    }
    const cols = t.columns
        .map(c => `${c.name} ${c.type.name}${c.nullable ? '?' : ''}`)
        .join(', ');
    const params = t.params
        .map(p => p.type.name + (p.nullable ? '?' : ''))
        .join(', ');
    return params === '' ? cols : `${cols} (${params})`;
}
