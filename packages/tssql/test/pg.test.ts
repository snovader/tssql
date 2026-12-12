// tssql/pg: a query as a named prepared statement, and run with pg over PGlite
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { Client, Pool } from 'pg';
import { sql, type Query } from '../source/index.ts';
import { prepared, run, statementName } from '../source/pg.ts';
import { startDatabase, type Database, type User } from './support/database.ts';

describe('prepared', () => {
    it('names the statement after its text', () => {
        const query = sql`select ${1}`;
        const config = prepared(query);
        expect(config.text).toBe('select $1');
        expect(config.values).toEqual([1]);
        expect(config.values).not.toBe(query.values);
        expect(config.name).toBe(statementName('select $1'));
    });

    it('gives a name of 28 characters that Postgres takes as it is', () => {
        const name = statementName('a'.repeat(10_000));
        expect(name).toMatch(/^tssql_[\w-]{22}$/);
        expect(statementName('select $1')).not.toBe(statementName('select $2'));
    });
});

describe('run, with pg over PGlite', () => {
    let database: Database;
    let client: Client;
    let pool: Pool;

    const byActive = (active: boolean): Query<User> =>
        sql<User>`select id, name from users where active = ${active} order by id`;

    beforeAll(async () => {
        database = await startDatabase();
        client = new Client({ connectionString: database.url });
        await client.connect();
        pool = new Pool({ connectionString: database.url, max: 1 });
    });

    afterAll(async () => {
        await client.end();
        await pool.end();
        await database.close();
    });

    it('returns the rows', async () => {
        expect(await run(client, byActive(true))).toEqual([
            { id: 1, name: 'ada' },
            { id: 3, name: 'cleo' }
        ]);
    });

    it('prepares the statement on the server once, under its name', async () => {
        expect(await run(client, byActive(false))).toEqual([{ id: 2, name: 'brian' }]);
        const { text } = byActive(true);
        const statements = await client.query<{ name: string }>(
            'select name from pg_prepared_statements where statement = $1',
            [text]
        );
        expect(statements.rows).toEqual([{ name: statementName(text) }]);
    });

    it('runs through a pool', async () => {
        expect(await run(pool, sql`select ${'x'}::text as x`)).toEqual([{ x: 'x' }]);
    });
});
