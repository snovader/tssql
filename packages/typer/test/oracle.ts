// The static typer and Postgres (PGlite) over a suite of the corpus: each statement typed by
// both, and their answers compared, with the hand-written nullability truth where there is one.
import { readFileSync } from 'node:fs';
import { compare, PgliteDescriber, type Difference } from '../source/pglite.ts';
import { Schema, type Typed, type Typing } from '../source/typer.ts';
import type { Case } from './case.ts';
import type { Suite } from './corpus/index.ts';

export interface Outcome {
    case: Case;
    static: Typing;
    postgres: Typing;
    difference: Difference | undefined;
    /** Columns whose nullability differs from the hand-written truth. */
    wrongNulls: string[];
    /**
     * What running the statement against the seed rows showed to be wrong in the static answer:
     * a column called NOT NULL that came back NULL, or a row count the cardinality rules out.
     */
    unsound: string[];
    /** Whether the statement was run. */
    ran: boolean;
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
        if (suite.seed !== undefined) {
            await pg.exec(readFileSync(suite.seed, 'utf8'));
        }
        const outcomes: Outcome[] = [];
        for (const c of suite.cases) {
            const own = schema.type(c.sql);
            const postgres = await pg.type(c.sql);
            const run =
                suite.seed !== undefined &&
                own.kind === 'typed' &&
                postgres.kind === 'typed' &&
                (own.params.length === 0 || c.args !== undefined)
                    ? await execute(pg, c, own)
                    : undefined;
            outcomes.push({
                case: c,
                static: own,
                postgres,
                difference: compare(c.sql, own, postgres),
                wrongNulls: wrongNulls(c, own),
                unsound: run ?? [],
                ran: run !== undefined
            });
        }
        return { schema, outcomes };
    } finally {
        await pg.close();
    }
}

/** Runs a statement, rolls it back, and holds the rows against the static answer. */
async function execute(
    pg: PgliteDescriber,
    c: Case,
    own: Typed
): Promise<string[] | undefined> {
    let rows: unknown[][];
    await pg.exec('begin');
    try {
        rows = await pg.query(c.sql, c.args ?? []);
    } catch {
        // An error of the data's, not of the statement's types: nothing to hold against.
        return undefined;
    } finally {
        await pg.exec('rollback');
    }
    const out: string[] = [];
    for (const [i, column] of own.columns.entries()) {
        if (!column.nullable && rows.some(r => r[i] === null)) {
            out.push(`column ${i + 1} "${column.name}" is NULL in a row`);
        }
    }
    const n = rows.length;
    if (
        (own.cardinality === 'one' && n !== 1) ||
        (own.cardinality === 'zero-or-one' && n > 1) ||
        (own.cardinality === 'none' && n > 0)
    ) {
        out.push(`cardinality ${own.cardinality}, but ${n} rows`);
    }
    return out;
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
