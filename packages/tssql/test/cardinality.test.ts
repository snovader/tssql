// How many rows: each adapter's `one`, `oneOrNull`, `run` and `none` over
// PGlite, which a query's type allows each of them, and the error for rows
// that contradict the type. The type arguments are written by hand, as the
// content mapper would write them for these statements.
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { Kysely, PostgresDialect } from 'kysely';
import { Client, Pool } from 'pg';
import postgres from 'postgres';
import { sql, CardinalityError, type Query } from '../source/index.ts';
import * as kysely from '../source/kysely.ts';
import * as pg from '../source/pg.ts';
import * as postgresJs from '../source/postgres.ts';
import { startDatabase, type Database } from './support/database.ts';

interface Name {
    name: string;
}

/** An adapter's functions, bound to a connection */
interface Adapter {
    run<Row>(query: Query<Row>): Promise<Row[]>;
    one<Row>(query: Query<Row, 'one'>): Promise<Row>;
    oneOrNull<Row>(query: Query<Row, 'one' | 'zero-or-one'>): Promise<Row | null>;
    none(query: Query<unknown, 'none'>): Promise<void>;
}

const byId = (id: number): Query<Name, 'zero-or-one'> =>
    sql<Name, [number], 'zero-or-one'>`select name from users where id = ${id}`;
const count = sql<{ n: number }, [], 'one'>`select count(*)::int as n from users`;
const rename = (id: number, name: string): Query<never, 'none'> =>
    sql<never, [string, number], 'none'>`update users set name = ${name} where id = ${id}`;

describe('with each adapter over PGlite', () => {
    let database: Database;
    let client: Client;
    let js: postgres.Sql;
    let db: Kysely<unknown>;
    const adapters: Record<string, () => Adapter> = {
        pg: () => ({
            run: q => pg.run(client, q),
            one: q => pg.one(client, q),
            oneOrNull: q => pg.oneOrNull(client, q),
            none: q => pg.none(client, q)
        }),
        postgres: () => ({
            run: q => postgresJs.run(js, q),
            one: q => postgresJs.one(js, q),
            oneOrNull: q => postgresJs.oneOrNull(js, q),
            none: q => postgresJs.none(js, q)
        }),
        kysely: () => ({
            run: q => kysely.execute(db, q),
            one: q => kysely.one(db, q),
            oneOrNull: q => kysely.oneOrNull(db, q),
            none: q => kysely.none(db, q)
        })
    };

    beforeAll(async () => {
        database = await startDatabase();
        client = new Client({ connectionString: database.url });
        await client.connect();
        js = postgres(database.url, { max: 1, onnotice: () => {} });
        db = new Kysely({
            dialect: new PostgresDialect({
                pool: new Pool({ connectionString: database.url, max: 1 })
            })
        });
    });

    afterAll(async () => {
        await client.end();
        await js.end();
        await db.destroy();
        await database.close();
    });

    for (const [name, adapter] of Object.entries(adapters)) {
        describe(name, () => {
            it('returns the one row of a query of exactly one', async () => {
                expect(await adapter().one(count)).toEqual({ n: 3 });
            });

            it('returns the row of a query of at most one, or null', async () => {
                expect(await adapter().oneOrNull(byId(2))).toEqual({ name: 'brian' });
                expect(await adapter().oneOrNull(byId(9))).toBeNull();
                // Exactly one row is at most one
                expect(await adapter().oneOrNull(count)).toEqual({ n: 3 });
            });

            it('returns nothing for a query of no rows', async () => {
                await expect(adapter().none(rename(9, 'x'))).resolves.toBeUndefined();
            });

            it('returns the rows of any query as an array', async () => {
                expect(await adapter().run(byId(1))).toEqual([{ name: 'ada' }]);
                expect(await adapter().run(byId(9))).toEqual([]);
                expect(await adapter().run(count)).toEqual([{ n: 3 }]);
            });

            it('throws where the rows contradict the type, and says what it ran', async () => {
                const wrong = sql<Name, [], 'one'>`select name from users order by id`;
                await expect(adapter().one(wrong)).rejects.toThrow(
                    new CardinalityError('exactly one row', wrong.text, 3)
                );
                await expect(adapter().oneOrNull(wrong)).rejects.toThrow(
                    'tssql: expected at most one row, got 3 rows, from: select name from users order by id'
                );
                const nothing = sql<Name, [], 'one'>`select name from users where false`;
                await expect(adapter().one(nothing)).rejects.toMatchObject({
                    name: 'CardinalityError',
                    text: 'select name from users where false',
                    rows: 0
                });
                const rows = sql<never, [], 'none'>`select name from users where id = 1`;
                await expect(adapter().none(rows)).rejects.toThrow(
                    'tssql: expected no rows, got 1 row, from: select name from users where id = 1'
                );
            });
        });
    }
});

describe('the types', () => {
    it('let a query be run only as its cardinality allows', () => {
        const many = sql<Name>`select name from users`;
        // Type-checked, not run
        const calls = (c: pg.Queryable): Array<Promise<unknown>> => [
            pg.one(c, count),
            pg.oneOrNull(c, count),
            pg.oneOrNull(c, byId(1)),
            pg.run(c, count),
            pg.run(c, byId(1)),
            pg.run(c, many),
            pg.run(c, rename(1, 'a')),
            pg.none(c, rename(1, 'a')),
            // @ts-expect-error -- at most one row may be none
            pg.one(c, byId(1)),
            // @ts-expect-error -- any number of rows may be more than one
            pg.oneOrNull(c, many),
            // @ts-expect-error -- a query of rows has rows
            pg.none(c, count),
            // @ts-expect-error -- a query without a known cardinality may have any
            pg.one(c, many as Query<Name>)
        ];
        expect(calls).toBeInstanceOf(Function);
    });

    it('give each function its result', () => {
        const results = async (c: pg.Queryable): Promise<void> => {
            const exactly: { n: number } = await pg.one(c, count);
            // @ts-expect-error -- at most one row may be null
            const maybe: Name = await pg.oneOrNull(c, byId(1));
            const rows: Name[] = await pg.run(c, byId(1));
            expect([exactly, maybe, rows]).toBeDefined();
        };
        type Nothing = Awaited<ReturnType<typeof pg.none>>;
        const nothing: Nothing extends void ? true : false = true;
        expect([results, nothing]).toHaveLength(2);
    });

    it("keep a query's cardinality where it's assigned to a plain Query", () => {
        const plain: Query<Name> = byId(1);
        const kept: Query<Name, 'zero-or-one'> = byId(1);
        // @ts-expect-error -- a plain Query's cardinality is any
        const narrowed: Query<Name, 'zero-or-one'> = plain;
        expect([plain, kept, narrowed]).toHaveLength(3);
    });
});
