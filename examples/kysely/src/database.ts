// The database: an in-memory PGlite, migrated from the files that the mapper
// types the queries against, behind Kysely's PGlite dialect

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Kysely, PGliteDialect } from 'kysely';
import type { WithDriver } from 'tssql/kysely';

/**
 * The app's Kysely. Its database type names the driver of its dialect,
 * PGlite's, so that `tssql/kysely` runs only the queries that the mapper typed
 * for PGlite's rows. The queries are typed in `.tssql` files, so Kysely's
 * query builder has no tables to know.
 */
export type Database = Kysely<WithDriver<'pglite'>>;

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

/** A Kysely over a new, migrated database */
export async function openDatabase(): Promise<Database> {
    const pglite = await PGlite.create();
    await migrate(pglite);
    return new Kysely({ dialect: new PGliteDialect({ pglite }) });
}
