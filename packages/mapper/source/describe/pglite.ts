// Statements described by PGlite, an in-process Postgres loaded with the project's schema files:
// no database to run, and the same answers in an editor, in CI and on a plane.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { isSyntaxError, type PostgresErrorFields } from '@tssql/typer';
import { runSchemaFile } from '@tssql/typer/pglite';
import type { StatementError } from '../typer.ts';
import type { Described, Describer } from './types.ts';

/**
 * PGlite with the schema files run in it. Throws `SchemaError` of `@tssql/typer` for a file that
 * Postgres refuses, which names the file, line and column.
 */
export async function openPglite(
    files: string[],
    root: string
): Promise<Describer> {
    const pg = new PGlite();
    // One statement at a time: a describe is three protocol messages, and the catalog queries the
    // typer runs between them must not land inside one.
    let queue: Promise<unknown> = pg.waitReady;
    const serial = <T>(work: () => Promise<T>): Promise<T> => {
        const run = queue.then(work);
        queue = run.catch(() => {});
        return run;
    };

    for (const file of files) {
        try {
            await serial(() =>
                runSchemaFile(
                    pg,
                    readFileSync(file, 'utf8'),
                    relative(root, file)
                )
            );
        } catch (e) {
            await pg.close().catch(() => {});
            throw e;
        }
    }

    return {
        describe: text => serial(() => describeStatement(pg, text)),
        query: (text, values = []) =>
            serial(async () => (await pg.query(text, values)).rows),
        close: () => serial(() => pg.close())
    };
}

/** Parse, Describe and Sync, written out: PGlite's own `describeQuery` drops the columns' tables. */
export async function describeStatement(
    pg: PGlite,
    text: string
): Promise<Described | StatementError> {
    const bytes = Buffer.concat([
        message(
            'P',
            Buffer.concat([cstring(''), cstring(text), Buffer.from([0, 0])])
        ),
        message('D', Buffer.concat([Buffer.from('S'), cstring('')])),
        message('S', Buffer.alloc(0))
    ]);
    const { messages } = await pg.execProtocol(new Uint8Array(bytes), {
        throwOnError: false
    });
    const error = messages.find(m => m.name === 'error') as
        | ({
              message: string;
              position?: string;
              hint?: string;
          } & PostgresErrorFields)
        | undefined;
    if (error) {
        return {
            ok: false,
            kind: isSyntaxError(error) ? 'syntax' : 'semantic',
            message: error.message,
            ...(error.position && { position: Number(error.position) }),
            ...(error.hint && { hint: error.hint })
        };
    }
    const params =
        (
            messages.find(m => m.name === 'parameterDescription') as
                | { dataTypeIDs?: number[] }
                | undefined
        )?.dataTypeIDs ?? [];
    const rows = messages.find(m => m.name === 'rowDescription');
    const fields =
        (
            rows as
                | {
                      fields?: Array<{
                          name: string;
                          tableID: number;
                          columnID: number;
                          dataTypeID: number;
                      }>;
                  }
                | undefined
        )?.fields ?? [];
    return {
        ok: true,
        params,
        // NoData, rather than a RowDescription, for a statement that returns no rows
        returnsRows: rows != null,
        columns: fields.map(f => ({
            name: f.name,
            type: f.dataTypeID,
            table: f.tableID,
            attnum: f.columnID
        }))
    };
}

function message(type: string, body: Buffer): Buffer {
    const out = Buffer.alloc(5 + body.length);
    out.write(type, 0, 'ascii');
    out.writeInt32BE(4 + body.length, 1);
    body.copy(out, 5);
    return out;
}

const cstring = (s: string): Buffer => Buffer.from(s + '\0', 'utf8');
