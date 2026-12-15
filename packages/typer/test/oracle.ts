// The static typer and Postgres (PGlite) over a suite of the corpus: each statement typed by
// both, and their answers compared, with the hand-written nullability truth where there is one.
// Postgres' answer has the nullability that nullability.ts reads from the described statement,
// which may call a column nullable that is not, but never the reverse.
// Postgres describes a json column as json only, so the shape the static typer gives one is
// checked by running the statement: every value that comes back must fit it.
// Not every client says whether a statement returns rows, so each statement is typed once more
// through a describer that leaves it out, which must get the same answer.
import { readFileSync } from 'node:fs';
import { DescribedTyper, type Describer } from '../source/describer.ts';
import { compare, PgliteDescriber, type Difference } from '../source/pglite.ts';
import {
    Schema,
    type JsonShape,
    type Typed,
    type Typing
} from '../source/typer.ts';
import type { Case } from './case.ts';
import type { Suite } from './corpus/index.ts';

export interface Outcome {
    case: Case;
    static: Typing;
    postgres: Typing;
    /**
     * Postgres' answer through a describer that doesn't say whether a statement returns rows,
     * as postgres.js doesn't: the statement must tell.
     */
    untold: Typing;
    difference: Difference | undefined;
    /** Columns whose nullability differs from the hand-written truth. */
    wrongNulls: string[];
    /**
     * Columns that Postgres' answer, the analysis of the described statement, calls NOT NULL,
     * though they can be NULL: by the hand-written truth, or else by the static typer, where its
     * types agree with Postgres'.
     */
    describedNotNull: string[];
    /**
     * What running the statement against the seed rows showed to be wrong in the static answer:
     * a column called NOT NULL that came back NULL, a row count the cardinality rules out, or a
     * JSON value that doesn't fit its column's shape.
     */
    unsound: string[];
    /** Whether the statement was run. */
    ran: boolean;
    /** How many JSON values that came back were held against a shape. */
    jsonChecked: number;
}

/** The describer, as a client that doesn't tell a statement without rows from rows without columns */
function withoutReturnsRows(pg: PgliteDescriber): Describer {
    return {
        async describe(sql) {
            const described = await pg.describe(sql);
            if (described.kind === 'described') {
                delete described.returnsRows;
            }
            return described;
        },
        query: (text, values) => pg.query(text, values)
    };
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
        if (suite.seed != null) {
            await pg.exec(readFileSync(suite.seed, 'utf8'));
        }
        const untold = new DescribedTyper(withoutReturnsRows(pg));
        const outcomes: Outcome[] = [];
        for (const c of suite.cases) {
            const own = schema.type(c.sql);
            const postgres = await pg.type(c.sql);
            const run =
                suite.seed != null &&
                own.kind === 'typed' &&
                postgres.kind === 'typed' &&
                (own.params.length === 0 || c.args != null)
                    ? await execute(pg, c, own)
                    : undefined;
            const difference = compare(c.sql, own, postgres);
            outcomes.push({
                case: c,
                static: own,
                postgres,
                untold: await untold.type(c.sql),
                difference,
                wrongNulls: wrongNulls(c, own),
                describedNotNull: describedNotNull(
                    c,
                    own,
                    postgres,
                    difference
                ),
                unsound: run?.unsound ?? [],
                ran: run != null,
                jsonChecked: run?.jsonChecked ?? 0
            });
        }
        return { schema, outcomes };
    } finally {
        await pg.close();
    }
}

/** Runs a statement after its setup, rolls back, and holds the rows against the static answer. */
async function execute(
    pg: PgliteDescriber,
    c: Case,
    own: Typed
): Promise<{ unsound: string[]; jsonChecked: number } | undefined> {
    let rows: unknown[][];
    await pg.exec('begin');
    try {
        // A setup that fails is the case's mistake: it fails the suite.
        if (c.setup != null) {
            await pg.exec(c.setup);
        }
        try {
            rows = await pg.run(c.sql, c.args ?? []);
        } catch {
            // An error of the data's, not of the statement's types: nothing to hold against.
            return undefined;
        }
    } finally {
        await pg.exec('rollback');
    }
    const out: string[] = [];
    let jsonChecked = 0;
    for (const [i, column] of own.columns.entries()) {
        if (!column.nullable && rows.some(r => r[i] === null)) {
            out.push(`column ${i + 1} "${column.name}" is NULL in a row`);
        }
        const shape = column.json;
        if (shape == null) {
            continue;
        }
        for (const row of rows) {
            if (row[i] === null) {
                continue;
            }
            jsonChecked++;
            // PGlite hands json over as its text, which a driver parses as JSON.parse does.
            const misfit = jsonMisfit(JSON.parse(row[i] as string), shape, '');
            if (misfit != null) {
                out.push(`column ${i + 1} "${column.name}": ${misfit}`);
                break;
            }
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
    return { unsound: out, jsonChecked };
}

/** Where a JSON value, as JSON.parse gives it, doesn't fit the shape; undefined where it fits. */
export function jsonMisfit(
    value: unknown,
    shape: JsonShape,
    at: string
): string | undefined {
    const wrong = `${JSON.stringify(value)} at ${at === '' ? 'the top' : at} is no ${shape.kind}`;
    switch (shape.kind) {
        case 'unknown':
            return undefined;
        case 'null':
            return value === null ? undefined : wrong;
        case 'boolean':
        case 'number':
            return typeof value === shape.kind ? undefined : wrong;
        case 'string':
            return typeof value === 'string' &&
                (shape.values == null || shape.values.includes(value))
                ? undefined
                : wrong;
        case 'array':
            return Array.isArray(value)
                ? firstMisfit(
                      value.map((v, i) => [`${at}[${i}]`, v, shape.element])
                  )
                : wrong;
        case 'tuple':
            return Array.isArray(value) &&
                value.length === shape.elements.length
                ? firstMisfit(
                      shape.elements.map((e, i) => [`${at}[${i}]`, value[i], e])
                  )
                : wrong;
        case 'object': {
            if (!isObject(value)) {
                return wrong;
            }
            const keys = Object.keys(value).toSorted().join(', ');
            const names = shape.fields
                .map(f => f.name)
                .toSorted()
                .join(', ');
            if (keys !== names) {
                return `keys ${keys} at ${at === '' ? 'the top' : at}, not ${names}`;
            }
            return firstMisfit(
                shape.fields.map(f => [
                    `${at}.${f.name}`,
                    value[f.name],
                    f.value
                ])
            );
        }
        case 'record':
            return isObject(value)
                ? firstMisfit(
                      Object.entries(value).map(([k, v]) => [
                          `${at}.${k}`,
                          v,
                          shape.value
                      ])
                  )
                : wrong;
        case 'union':
            return shape.members.some(m => jsonMisfit(value, m, at) == null)
                ? undefined
                : `${JSON.stringify(value)} at ${at === '' ? 'the top' : at} fits none of ${shape.members.map(m => m.kind).join(', ')}`;
    }
}

function firstMisfit(
    checks: Array<[string, unknown, JsonShape]>
): string | undefined {
    for (const [at, value, shape] of checks) {
        const misfit = jsonMisfit(value, shape, at);
        if (misfit != null) {
            return misfit;
        }
    }
    return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === 'object' && !Array.isArray(value);
}

function wrongNulls(c: Case, own: Typing): string[] {
    if (c.nullable == null || own.kind !== 'typed') {
        return [];
    }
    const truth = new Set(c.nullable);
    return own.columns
        .filter(col => col.nullable !== truth.has(col.name))
        .map(col => col.name);
}

function describedNotNull(
    c: Case,
    own: Typing,
    postgres: Typing,
    difference: Difference | undefined
): string[] {
    if (postgres.kind !== 'typed') {
        return [];
    }
    if (c.nullable != null) {
        const truth = new Set(c.nullable);
        return postgres.columns
            .filter(col => truth.has(col.name) && !col.nullable)
            .map(col => col.name);
    }
    if (own.kind !== 'typed' || difference != null) {
        return [];
    }
    return postgres.columns
        .filter((col, i) => own.columns[i]?.nullable && !col.nullable)
        .map(col => col.name);
}

/** A typing in one line. */
export function short(t: Typing): string {
    if (t.kind === 'error') {
        return `${t.syntax ? 'syntax error' : 'error'}: ${t.message}${t.position == null ? '' : ` @${t.position}`}`;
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
