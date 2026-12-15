// One statement's types as TypeScript, from the project's schema files: `@tssql/typer` reads the
// files and types the statement with no database. Postgres (PGlite) is behind it, started for the
// first statement that the static typer calls invalid or gives up on, to confirm the error or to
// type the statement itself. A project whose statements all type never starts it. With `confirm:
// 'all'`, Postgres checks every statement too, and the static typer's answer stands where it
// agrees.
import { Schema, type Warning } from '@tssql/typer';
import { CheckedTyper } from '@tssql/typer/pglite';
import { debug } from '../rpc.ts';
import { statementResult } from '../statement-result.ts';
import type { Driver, StatementResult, Typer } from '../typer.ts';

/**
 * Schema files that the static typer can't follow to the end, such as a DO block that may run
 * DDL: every statement would need Postgres, so the project is the Postgres typer's.
 */
export class Unfollowed extends Error {}

/** A warning as the user reads it: where, then what */
export const located = (w: Warning): string =>
    `${w.file == null ? '' : `${w.file}: `}${w.message}`;

export class SchemaTyper implements Typer {
    readonly #typer: CheckedTyper;
    readonly #driver: Driver;
    readonly #confirmAll: boolean;

    private constructor(
        typer: CheckedTyper,
        driver: Driver,
        confirmAll: boolean
    ) {
        this.#typer = typer;
        this.#driver = driver;
        this.#confirmAll = confirmAll;
    }

    /**
     * Reads the schema files, in order. Throws `SchemaError` of `@tssql/typer` for a file whose
     * SQL the static typer finds invalid, and `Unfollowed` for files it can't follow to the end.
     * Postgres confirms the static typer's errors and give-ups, or with `'all'` every answer.
     */
    static async open(
        files: string[],
        root: string,
        driver: Driver,
        confirm: 'failures' | 'all' = 'failures'
    ): Promise<SchemaTyper> {
        const schema = await Schema.load(files, { root });
        // Before the files turn out not to be followed: the warnings say what the static typer
        // made of them either way
        for (const warning of schema.warnings) {
            debug(`schema: ${located(warning)}`);
        }
        if (schema.unfollowed != null) {
            throw new Unfollowed(located(schema.unfollowed));
        }
        // What Postgres types gets the nullability that `@tssql/typer` reads from the statement
        // and PGlite's catalog
        const typer = new CheckedTyper(schema, files, { root, confirm });
        return new SchemaTyper(typer, driver, confirm === 'all');
    }

    /** Whether a statement has needed Postgres (PGlite) */
    get startedPostgres(): boolean {
        return this.#typer.started;
    }

    /** Answers are cached by the statement's text, in the typer underneath */
    async statement(text: string): Promise<StatementResult> {
        const typing = await this.#typer.type(text);
        for (const note of typing.notes ?? []) {
            debug(`${JSON.stringify(text)}: ${note}`);
        }
        return statementResult(typing, this.#driver, {
            // The static typer's answer is Postgres' too where Postgres checked it and said
            // nothing; what Postgres typed itself has no type that the schema files don't define
            confirmed: this.#confirmAll && typing.notes == null
        });
    }

    close(): Promise<void> {
        return this.#typer.close();
    }
}
