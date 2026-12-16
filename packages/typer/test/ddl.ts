// The DDL scenarios through the static typer and Postgres (PGlite): whether each accepts the
// script, and then every relation's columns, types and NOT NULL, and the scenario's statements.
import { SchemaError } from '../source/ddl.ts';
import { compare, PgliteDescriber } from '../source/pglite.ts';
import { Schema, type Typing } from '../source/typer.ts';
import type { Scenario } from './corpus/ddl/scenarios.ts';
import { short } from './oracle.ts';

export type DdlKind =
    /** The static typer refuses a script Postgres accepts. */
    | 'schema-false-error'
    /** The static typer accepts a script Postgres refuses. */
    | 'schema-missed-error'
    /** Both refuse the script, with different messages. */
    | 'schema-error-message'
    /** A column the static typer calls NOT NULL that Postgres lets be NULL. */
    | 'unsound-not-null'
    /** A NOT NULL column the static typer calls nullable. */
    | 'missed-not-null'
    | 'false-error'
    | 'missed-error'
    | 'wrong-type'
    | 'gave-up'
    | 'error-message';

export interface DdlDifference {
    kind: DdlKind;
    /** The statement compared, when the difference is in one. */
    sql?: string;
    detail: string;
}

export interface ScenarioRun {
    scenario: Scenario;
    /** How many comparisons were made: the script itself, and each statement. */
    checks: number;
    differences: DdlDifference[];
}

// Generated columns are left out of the NOT NULL comparison: Postgres records none for them, and
// the static typer derives theirs from the expression.
// A column's truth is its own NOT NULL: a NOT NULL domain lets a NULL of its type in unchecked.
const relations = `
    select n.nspname, c.relname, c.relkind::text,
        coalesce(
            (select json_agg(json_build_array(a.attname, a.attnotnull) order by a.attnum)
            from pg_attribute a
            where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''),
            '[]'
        )::text
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'v', 'm', 'p') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    order by 1, 2`;

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

async function attempt<T>(load: () => Promise<T>): Promise<T | SchemaError> {
    try {
        return await load();
    } catch (e) {
        if (e instanceof SchemaError) {
            return e;
        }
        throw e;
    }
}

export async function runScenario(scenario: Scenario): Promise<ScenarioRun> {
    const sources = [{ file: 'schema.sql', sql: scenario.ddl }];
    const [schema, pg] = await Promise.all([
        attempt(() => Schema.load(sources)),
        attempt(() => PgliteDescriber.open(sources))
    ]);
    const differences: DdlDifference[] = [];
    const run: ScenarioRun = { scenario, checks: 1, differences };
    if (pg instanceof SchemaError) {
        if (!(schema instanceof SchemaError)) {
            differences.push({
                kind: 'schema-missed-error',
                detail: pg.message
            });
        } else if (schema.reason !== pg.reason) {
            // Postgres places an error it finds while running a statement at the statement's
            // start, where the static typer may place it at the name: the messages are compared
            differences.push({
                kind: 'schema-error-message',
                detail: `static "${schema.message}", Postgres "${pg.message}"`
            });
        }
        return run;
    }
    try {
        if (schema instanceof SchemaError) {
            differences.push({
                kind: 'schema-false-error',
                detail: schema.message
            });
            return run;
        }
        const check = async (sql: string): Promise<Typing> => {
            run.checks++;
            const own = schema.type(sql);
            const postgres = await pg.type(sql);
            const d = compare(sql, own, postgres);
            if (d != null) {
                differences.push({
                    kind: d.kind,
                    sql,
                    detail: `static: ${short(own)}; Postgres: ${short(postgres)}`
                });
            }
            return own;
        };
        for (const [ns, name, kind, columns] of (await pg.run(
            relations
        )) as string[][]) {
            const sql = `select * from ${quote(ns ?? '')}.${quote(name ?? '')}`;
            const own = await check(sql);
            if (own.kind !== 'typed' || (kind !== 'r' && kind !== 'p')) {
                continue;
            }
            const truth = new Map(
                JSON.parse(columns ?? '[]') as Array<[string, boolean]>
            );
            for (const column of own.columns) {
                const notNull = truth.get(column.name);
                if (notNull != null && notNull === column.nullable) {
                    differences.push({
                        kind: notNull ? 'missed-not-null' : 'unsound-not-null',
                        sql,
                        detail: `column ${column.name}`
                    });
                }
            }
        }
        for (const sql of scenario.statements ?? []) {
            await check(sql.replaceAll(/\s+/g, ' ').trim());
        }
        return run;
    } finally {
        await pg.close();
    }
}
