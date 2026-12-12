// tssql/kysely: a query as Kysely's compiled query, and run through Kysely with
// pg over PGlite
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { Kysely, PostgresDialect } from 'kysely';
import { Pool } from 'pg';
import { sql } from '../source/index.ts';
import { compile, execute } from '../source/kysely.ts';
import { startDatabase, type Database, type User } from './support/database.ts';

describe('compile', () => {
    it('makes a raw compiled query of the text and values', () => {
        const query = sql`select ${1} as x`;
        const compiled = compile(query);
        expect(compiled.sql).toBe('select $1 as x');
        expect(compiled.parameters).toEqual([1]);
        expect(compiled.query.kind).toBe('RawNode');
        expect(compiled.parameters).not.toBe(query.values);
    });
});

describe('execute, with Kysely and pg over PGlite', () => {
    let database: Database;
    let db: Kysely<unknown>;

    beforeAll(async () => {
        database = await startDatabase();
        db = new Kysely({
            dialect: new PostgresDialect({
                pool: new Pool({ connectionString: database.url, max: 1 })
            })
        });
    });

    afterAll(async () => {
        await db.destroy();
        await database.close();
    });

    it('returns the rows', async () => {
        const rows = await execute(
            db,
            sql<User>`select id, name from users where active = ${true} order by id`
        );
        expect(rows).toEqual([
            { id: 1, name: 'ada' },
            { id: 3, name: 'cleo' }
        ]);
    });

    it('runs in a transaction', async () => {
        const rows = await db
            .transaction()
            .execute(async trx => execute(trx, sql`select name from users where id = ${2}`));
        expect(rows).toEqual([{ name: 'brian' }]);
    });
});
