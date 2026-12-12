// One statement's types as TypeScript, from the project's schema files: `@tssql/typer` reads the
// files and types the statement with no database. Postgres (PGlite) is behind it, started for the
// first statement that the static typer calls invalid or gives up on, to confirm the error or to
// type the statement itself. A project whose statements all type never starts it. With `confirm:
// 'all'`, Postgres checks every statement too, and the static typer's answer stands where it
// agrees.
import { Schema, type SqlType, type Warning } from '@tssql/typer';
import { CheckedTyper } from '@tssql/typer/pglite';
import { columnType, paramType } from '@tssql/typer/render';
import { decodedAlike } from '../drivers.ts';
import { debug } from '../rpc.ts';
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
        const typer = new CheckedTyper(schema, files, {
            root,
            confirm,
            // What Postgres types gets the Postgres typer's nullability
            describer: async () => {
                const { openDescriber } = await import('./pglite-describer.ts');
                return openDescriber(files, root, schema.catalog.searchPath);
            }
        });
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
        if (typing.kind === 'typed') {
            // A type of Postgres' answer is never opaque; the static typer's answer is
            // Postgres' too where Postgres checked it and said nothing
            const confirmed = this.#confirmAll && typing.notes == null;
            const row = decodedAlike(typing.columns, columnType, this.#driver);
            return {
                ok: true,
                columns: typing.columns.map((c, i) => {
                    const opaque = confirmed ? undefined : opaqueType(c.type);
                    return {
                        name: c.name,
                        type: row.types[i],
                        ...(opaque != null && {
                            note: `tssql: type "${opaque}" is defined nowhere in the schema files. The static typer takes it for an extension's, whose values arrive as text. If no extension makes it, the schema files are wrong.`
                        })
                    };
                }),
                params: typing.params.map(paramType),
                // Where Postgres typed the statement, the describer's: `many`, or `none`
                cardinality: typing.cardinality,
                drivers: row.drivers
            };
        }
        if (typing.kind === 'error') {
            // Postgres' hint, or what kept Postgres from confirming the error
            const hint = typing.hint ?? sentence(typing.notes ?? []);
            return {
                ok: false,
                kind: typing.syntax ? 'syntax' : 'semantic',
                message: typing.message,
                ...(typing.position != null && {
                    position: typing.position
                }),
                ...(hint != null && { hint })
            };
        }
        // Postgres couldn't be asked either: it refuses the schema files that the static typer
        // read, as the note says, so there is no answer about the statement
        return {
            ok: false,
            kind: 'failure',
            message: `tssql can't type this statement from the schema files: ${[typing.reason, ...(typing.notes ?? [])].join('; ')}`
        };
    }

    close(): Promise<void> {
        return this.#typer.close();
    }
}

/** Notes as a hint, which follows the message as a sentence */
function sentence(notes: string[]): string | undefined {
    const text = notes.join('; ');
    return text === ''
        ? undefined
        : `${text.charAt(0).toUpperCase()}${text.slice(1)}${text.endsWith('.') ? '' : '.'}`;
}

/** The name of a type that the schema files don't define, in or under the type */
function opaqueType(t: SqlType | undefined): string | undefined {
    if (t == null) {
        return undefined;
    }
    if (t.opaque) {
        return t.schema === 'public' ? t.name : `${t.schema}.${t.name}`;
    }
    return opaqueType(t.element) ?? opaqueType(t.base) ?? opaqueType(t.subtype);
}
