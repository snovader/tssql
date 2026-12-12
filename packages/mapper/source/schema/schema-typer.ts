// One statement's types as TypeScript, from the project's schema files: `@tssql/typer` reads the
// files and types the statement with no database. Postgres (PGlite) is behind it, started for the
// first statement that the static typer calls invalid or gives up on, to confirm the error or to
// type the statement itself. A project whose statements all type never starts it. With `confirm:
// 'all'`, Postgres checks every statement too, and the static typer's answer stands where it
// agrees.
import { Schema } from '@tssql/typer';
import { CheckedTyper } from '@tssql/typer/pglite';
import { columnType, paramType } from '@tssql/typer/render';
import type { Driver } from '../config.ts';
import { debug } from '../rpc.ts';
import type { StatementResult, Typer } from '../typer.ts';

export class SchemaTyper implements Typer {
    readonly #typer: CheckedTyper;
    readonly #driver: Driver;

    private constructor(typer: CheckedTyper, driver: Driver) {
        this.#typer = typer;
        this.#driver = driver;
    }

    /**
     * Reads the schema files, in order. Throws `SchemaError` of `@tssql/typer` for a file whose
     * SQL the static typer finds invalid. Postgres confirms the static typer's errors and
     * give-ups, or with `'all'` every answer.
     */
    static async open(
        files: string[],
        root: string,
        driver: Driver,
        confirm: 'failures' | 'all' = 'failures'
    ): Promise<SchemaTyper> {
        const schema = await Schema.load(files, { root });
        const typer = new CheckedTyper(schema, files, {
            root,
            confirm,
            // What Postgres types gets the Postgres typer's nullability
            describer: async () => {
                const { openDescriber } = await import('./pglite-describer.ts');
                return openDescriber(files, root, schema.catalog.searchPath);
            }
        });
        for (const warning of typer.schema.warnings) {
            debug(
                `schema: ${warning.file === undefined ? '' : `${warning.file}: `}${warning.message}`
            );
        }
        return new SchemaTyper(typer, driver);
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
            return {
                ok: true,
                columns: typing.columns.map(c => ({
                    name: c.name,
                    type: columnType(c, this.#driver)
                })),
                params: typing.params.map(paramType)
            };
        }
        if (typing.kind === 'error') {
            // Postgres' hint, or what kept Postgres from confirming the error
            const hint = typing.hint ?? sentence(typing.notes ?? []);
            return {
                ok: false,
                message: typing.message,
                ...(typing.position !== undefined && {
                    position: typing.position
                }),
                ...(hint !== undefined && { hint })
            };
        }
        // Postgres couldn't be asked either: it refuses the schema files that the static typer
        // read, as the note says, so there is no answer about the statement
        return {
            ok: false,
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
