// Which driver's decoding a query's row is typed for: each adapter runs a query
// that every driver decodes alike, or one typed for its own driver, and refuses
// one typed for another. The type arguments are written by hand, as the content
// mapper writes them for a statement with an int8 column. The types are
// checked by the type check, and the functions aren't run.
import { describe, expect, it } from 'hypotes';
import type { ControlledTransaction, Kysely, Transaction } from 'kysely';
import { sql, type Query, type RowOf, type SqlType, type TypedFor } from '../source/index.ts';
import * as kysely from '../source/kysely.ts';
import type { WithDriver } from '../source/kysely.ts';
import * as pg from '../source/pg.ts';
import * as postgresJs from '../source/postgres.ts';

/** count(*) is an int8: a string in pg and postgres.js, a number in PGlite */
const forPg = sql<{ n: string }, [], 'one', 'pg' | 'postgres'>`select count(*) as n from users`;
const forPglite = sql<{ n: number }, [], 'one', 'pglite'>`select count(*) as n from users`;
/** An int4 and a text, which every driver decodes alike */
const anyDriver = sql<{ id: number; name: string }, [], 'one'>`select id, name from users limit 1`;
/** A statement typed without the content mapper */
const untyped = sql`select 1`;

interface Tables {
    users: { id: number; name: string };
}

describe('the types', () => {
    it("let pg and postgres.js run only a query typed for their driver's decoding", () => {
        const calls = (c: pg.Queryable, js: postgresJs.Unsafe): Array<Promise<unknown>> => [
            pg.one(c, forPg),
            pg.one(c, anyDriver),
            pg.run(c, untyped),
            postgresJs.one(js, forPg),
            postgresJs.oneOrNull(js, anyDriver),
            postgresJs.run(js, untyped),
            // @ts-expect-error -- PGlite's count(*) is a number, and pg's a string
            pg.one(c, forPglite),
            // @ts-expect-error -- as for pg
            pg.run(c, forPglite),
            // @ts-expect-error -- as for pg
            postgresJs.one(js, forPglite)
        ];
        expect(calls).toBeInstanceOf(Function);
    });

    it('let a Kysely run a query typed for the driver that its database type names', () => {
        const calls = (
            lite: Kysely<WithDriver<'pglite'>>,
            tables: Kysely<Tables & WithDriver<'pg'>>,
            trx: Transaction<WithDriver<'pg'>>,
            controlled: ControlledTransaction<WithDriver<'pglite'>>
        ): Array<Promise<unknown>> => [
            kysely.one(lite, forPglite),
            kysely.one(lite, anyDriver),
            kysely.execute(lite, untyped),
            kysely.one(tables, forPg),
            kysely.oneOrNull(trx, forPg),
            kysely.execute(controlled, forPglite),
            // @ts-expect-error -- PGliteDialect decodes count(*) to a number
            kysely.one(lite, forPg),
            // @ts-expect-error -- PostgresDialect is pg's, which decodes it to a string
            kysely.one(tables, forPglite),
            // @ts-expect-error -- as for a Kysely
            kysely.execute(trx, forPglite)
        ];
        expect(calls).toBeInstanceOf(Function);
    });

    it("let a Kysely that doesn't name its driver run only what every driver decodes alike", () => {
        const calls = (db: Kysely<unknown>, tables: Kysely<Tables>): Array<Promise<unknown>> => [
            kysely.one(db, anyDriver),
            kysely.execute(db, untyped),
            kysely.one(tables, anyDriver),
            // @ts-expect-error -- the dialect may be any driver's
            kysely.one(db, forPg),
            // @ts-expect-error -- as for any dialect
            kysely.one(tables, forPglite)
        ];
        expect(calls).toBeInstanceOf(Function);
    });

    it("keep a query of one driver's decoding a plain query", () => {
        const plain: Query<{ n: number }, 'one'> = forPglite;
        const parts: { text: string; values: unknown[] } = forPglite;
        const row: RowOf<typeof forPglite> = { n: 1 };
        const typed: Query<{ n: string }> & TypedFor<'pg' | 'postgres'> = forPg;
        // @ts-expect-error -- typed for pg and postgres.js, not PGlite
        const other: TypedFor<'pglite'> = forPg;
        expect([plain, parts, row, typed, other]).toHaveLength(5);
    });

    it("type a schema's type only where the content mapper fills it in", () => {
        const unfilled: SqlType<'post_status'> = Symbol('anything');
        const filled: SqlType<'post_status', 'draft' | 'published'> = 'draft';
        // @ts-expect-error -- not one of the labels
        const label: SqlType<'post_status', 'draft' | 'published'> = 'archived';
        expect([unfilled, filled, label]).toHaveLength(3);
    });
});

describe('at run time', () => {
    it('is the same query whatever driver it is typed for', () => {
        expect(forPg).toEqual(forPglite);
        expect({ text: forPg.text, values: forPg.values }).toEqual({
            text: 'select count(*) as n from users',
            values: []
        });
    });
});
