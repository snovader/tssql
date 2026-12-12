// The database: an in-memory PGlite, migrated from the files that the mapper
// types the queries against, behind Kysely's PGlite dialect

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Kysely, PGliteDialect } from 'kysely';

const migrations = join(import.meta.dirname, '..', 'migrations');

/**
 * Runs each migration in name order, the order in which the mapper reads them.
 * A migration may hold several statements, which only PGlite's `exec` runs:
 * Kysely sends one statement at a time.
 */
export async function migrate(pglite: PGlite): Promise<void> {
    const files = (await readdir(migrations)).filter(f => f.endsWith('.sql'));
    files.sort();

    for (const file of files) {
        await pglite.exec(await readFile(join(migrations, file), 'utf8'));
    }
}

/**
 * A Kysely over a new, migrated database. Its type is `Kysely<unknown>`: the
 * queries are typed in `.tssql` files, so Kysely's query builder has no
 * tables to know.
 */
export async function openDatabase(): Promise<Kysely<unknown>> {
    const pglite = await PGlite.create();
    await migrate(pglite);
    return new Kysely({ dialect: new PGliteDialect({ pglite }) });
}
