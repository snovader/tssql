// A typing of `@tssql/typer` as what the mapper writes into a file: each column's and parameter's
// TypeScript type, as the project's driver decodes it, and the drivers that decode the row alike.
// Every typer of the mapper answers through this, whether the static typer, PGlite or a database
// typed the statement, so that a Postgres type and its NULL become the same TypeScript from each.
import type { SqlType, Typing } from '@tssql/typer';
import { columnType, paramType } from '@tssql/typer/render';
import { decodedAlike } from './drivers.ts';
import type { Driver, StatementResult } from './typer.ts';

export interface ResultOptions {
    /**
     * Postgres described the statement, or checked the static typer's answer and agreed: a type
     * that the schema files don't define is then Postgres' own, and needs no note.
     */
    confirmed?: boolean;
}

export function statementResult(
    typing: Typing,
    driver: Driver,
    options: ResultOptions = {}
): StatementResult {
    if (typing.kind === 'typed') {
        const row = decodedAlike(typing.columns, columnType, driver);
        return {
            ok: true,
            columns: typing.columns.map((c, i) => {
                const opaque = options.confirmed
                    ? undefined
                    : opaqueType(c.type);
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
            ...(typing.position != null && { position: typing.position }),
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
