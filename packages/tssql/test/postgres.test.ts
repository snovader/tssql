// tssql/postgres: a query run with postgres.js over PGlite
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import postgres from 'postgres';
import { sql } from '../source/index.ts';
import { run } from '../source/postgres.ts';
import { startDatabase, type Database, type User } from './support/database.ts';

describe('run, with postgres.js over PGlite', () => {
    let database: Database;
    let db: postgres.Sql;

    beforeAll(async () => {
        database = await startDatabase();
        db = postgres(database.url, { max: 1, onnotice: () => {} });
    });

    afterAll(async () => {
        await db.end();
        await database.close();
    });

    it('returns the rows as a plain array', async () => {
        const rows = await run(
            db,
            sql<User>`select id, name from users where active = ${true} order by id`
        );
        expect(rows).toEqual([
            { id: 1, name: 'ada' },
            { id: 3, name: 'cleo' }
        ]);
        expect(Object.keys(rows)).toEqual(['0', '1']);
    });

    it('prepares the statement on the server', async () => {
        const { text } = sql`select name from users where id = ${1}`;
        expect(await run(db, sql`select name from users where id = ${1}`)).toEqual([
            { name: 'ada' }
        ]);
        const [row] =
            await db`select count(*)::int as count from pg_prepared_statements where statement = ${text}`;
        expect(row).toEqual({ count: 1 });
    });

    it('runs in a transaction', async () => {
        const rows = await db.begin(async trx =>
            run(trx, sql`select name from users where id = ${3}`)
        );
        expect(rows).toEqual([{ name: 'cleo' }]);
    });
});
