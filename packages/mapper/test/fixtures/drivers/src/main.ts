// What each adapter runs of queries typed for PGlite's decoding: a query that
// every driver decodes alike, and one with an int8 only where the driver is
// PGlite's. The `// @ts-expect-error` over each call that the type refuses
// makes it fail where the type doesn't.
import type { Kysely } from 'kysely';
import * as kysely from 'tssql/kysely';
import type { WithDriver } from 'tssql/kysely';
import * as pg from 'tssql/pg';
import * as postgres from 'tssql/postgres';
import {
    titlesBy,
    viewsOf,
    type PostStatus,
    type Tags,
    type Views
} from './queries.tssql';

export const status: PostStatus = 'published';
// @ts-expect-error -- not one of the enum's labels
export const deleted: PostStatus = 'deleted';
export const views: Views = 1;
// @ts-expect-error -- PGlite decodes an int8 to a number
export const asText: Views = '1';
export const tags: Tags = ['sql'];

export async function allowed(
    lite: Kysely<WithDriver<'pglite'>>,
    plain: Kysely<unknown>,
    client: pg.Queryable,
    sql: postgres.Unsafe
): Promise<void> {
    const row: { views: number } | null = await kysely.oneOrNull(
        lite,
        viewsOf(1)
    );
    const titles: Array<{ title: string; status: PostStatus }> =
        await kysely.execute(lite, titlesBy('draft'));
    await kysely.execute(plain, titlesBy('draft'));
    await pg.run(client, titlesBy('draft'));
    await postgres.run(sql, titlesBy('draft'));
    console.log(row, titles);
}

export async function refused(
    onPg: Kysely<WithDriver<'pg'>>,
    plain: Kysely<unknown>,
    client: pg.Queryable,
    sql: postgres.Unsafe
): Promise<void> {
    // @ts-expect-error -- pg decodes an int8 to a string
    await pg.oneOrNull(client, viewsOf(1));
    // @ts-expect-error -- postgres.js decodes it to a string too
    await postgres.run(sql, viewsOf(1));
    // @ts-expect-error -- a Kysely of PostgresDialect is pg's
    await kysely.oneOrNull(onPg, viewsOf(1));
    // @ts-expect-error -- a Kysely that doesn't name its driver
    await kysely.execute(plain, viewsOf(1));
}
