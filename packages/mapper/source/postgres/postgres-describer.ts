// Statements described by a running Postgres (a dev database, through postgres.js), as a
// describer of `@tssql/typer`, which types what it describes. Nothing is executed: postgres.js's
// `describe()` prepares the statement and reads back its types.
import {
    isSyntaxError,
    type Describer,
    type Description,
    type Failed
} from '@tssql/typer';
import postgres, { PostgresError } from 'postgres';

/** A describer with a connection to end */
export type OpenDescriber = Describer & { close(): Promise<void> };

export class UnreachableError extends Error {}

export async function openPostgres(url: string): Promise<OpenDescriber> {
    const sql = postgres(url, {
        max: 1,
        connect_timeout: 5,
        onnotice: () => {},
        fetch_types: false,
        idle_timeout: 0
    });
    try {
        await sql`select 1`;
    } catch (e) {
        await sql.end({ timeout: 0 }).catch(() => {});
        throw new UnreachableError(
            `Could not connect to the database: ${(e as Error).message}`
        );
    }
    return {
        async describe(text): Promise<Description | Failed> {
            try {
                const d = await sql.unsafe(text).describe();
                // postgres.js takes NoData for a RowDescription without columns, so whether
                // the statement returns rows is left out: the typer reads it from the statement
                return {
                    kind: 'described',
                    columns: (d.columns ?? []).map(c => ({
                        name: c.name,
                        type: c.type,
                        table: c.table,
                        attnum: c.number
                    })),
                    params: [...d.types]
                };
            } catch (error) {
                // Only the database's answer is about the statement: a lost
                // connection rejects, so that the typer doesn't cache it
                if (!(error instanceof PostgresError)) {
                    throw error;
                }
                return {
                    kind: 'error',
                    message: error.message,
                    syntax: isSyntaxError(error),
                    ...(error.position && { position: Number(error.position) }),
                    ...(error.hint && { hint: error.hint })
                };
            }
        },
        async query(text, values = []) {
            return [
                ...(await sql.unsafe(
                    text,
                    values as Array<postgres.ParameterOrJSON<never>>
                ))
            ];
        },
        async close() {
            await sql.end({ timeout: 1 });
        }
    };
}
