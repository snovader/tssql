// The Postgres typer: the types, the errors and what can be NULL, over PGlite
// with each driver's profile, and over a served Postgres through postgres.js
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PgliteDescriber } from '@tssql/typer/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import type { Driver } from '../source/config.ts';
import { openPostgres, type OpenDescriber } from '../source/postgres/postgres-describer.ts';
import { PostgresTyper } from '../source/postgres/postgres-typer.ts';

const schema = `
    create type mood as enum ('happy', 'sad');
    create domain email_address as text check (value like '%@%');
    create table users (
        id serial primary key,
        name text not null,
        email email_address,
        moods mood[] not null default '{}',
        created_at timestamptz not null default now()
    );
    create table posts (
        id serial primary key,
        author_id int not null references users(id),
        title text not null,
        body text,
        views int8 not null default 0,
        tags text[] not null default '{}'
    );
    create table things (
        id int primary key,
        meta jsonb not null,
        done_at timestamptz
    );
    create table lefts (x int not null);
    create table rights (x int not null);
    create table derived (
        id int primary key,
        a text,
        g text generated always as (a || '!') stored,
        k int not null default 1
    );
`;

let db: PgliteDescriber;
const typers = new Map<Driver, PostgresTyper>();

async function types(
    text: string,
    driver: Driver = 'pg'
): Promise<{ row: Record<string, string>; params: string[] }> {
    const typer = typers.get(driver) ?? new PostgresTyper(db, driver);
    typers.set(driver, typer);
    const result = await typer.statement(text);
    if (!result.ok) {
        throw new Error(`expected types, got: ${result.message}`);
    }
    return {
        row: Object.fromEntries(result.columns.map(c => [c.name, c.type])),
        params: result.params
    };
}

const row = async (text: string, driver?: Driver): Promise<Record<string, string>> =>
    (await types(text, driver)).row;
const params = async (text: string): Promise<string[]> => (await types(text)).params;

beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tssql-'));
    writeFileSync(join(dir, 'schema.sql'), schema);
    db = await PgliteDescriber.open([join(dir, 'schema.sql')], { root: dir });
});

afterAll(() => db.close());

describe('types', () => {
    it("a table's columns, NOT NULL or not", async () => {
        expect(await types('select id, name, email, created_at from users where id = $1')).toEqual({
            row: { id: 'number', name: 'string', email: 'string | null', created_at: 'Date' },
            params: ['number']
        });
    });

    it('enums, domains and arrays', async () => {
        expect(await row('select moods, email, tags from users, posts')).toEqual({
            moods: 'string',
            email: 'string | null',
            tags: 'string[]'
        });
        // postgres.js parses arrays of every type, enums included
        expect((await row('select moods from users', 'postgres')).moods).toBe(
            '("happy" | "sad")[]'
        );
        expect((await row("select 'happy'::mood as m")).m).toBe('"happy" | "sad"');
    });

    it('what each driver makes of an int8', async () => {
        expect((await row('select views from posts', 'pg')).views).toBe('string');
        expect((await row('select views from posts', 'pglite')).views).toBe('number');
        expect(await params('select id from posts where views > $1')).toEqual([
            'number | bigint | string'
        ]);
    });

    it('which drivers decode the row to its types', async () => {
        const decodedBy = async (text: string, driver: Driver): Promise<unknown> => {
            const typer = new PostgresTyper(db, driver);
            const result = await typer.statement(text);
            return result.ok && result.drivers;
        };
        // An int8 is a string in pg and postgres.js, a number in PGlite
        expect(await decodedBy('select views from posts', 'pg')).toEqual(['pg', 'postgres']);
        expect(await decodedBy('select views from posts', 'pglite')).toEqual(['pglite']);
        // Every driver decodes an int4 and a text alike, and a parameter changes nothing
        expect(await decodedBy('select id, name from users where id > $1', 'pg')).toEqual([
            'pg',
            'postgres',
            'pglite'
        ]);
        expect(await decodedBy('update users set name = $1', 'pglite')).toEqual([
            'pg',
            'postgres',
            'pglite'
        ]);
    });

    it('how many rows: none where the database says so, any number otherwise', async () => {
        const typer = new PostgresTyper(db, 'pg');
        const cardinality = async (text: string): Promise<unknown> => {
            const result = await typer.statement(text);
            return result.ok && result.cardinality;
        };
        expect(await cardinality('update users set name = $1 where id = $2')).toBe('none');
        expect(await cardinality('update users set name = $1 where id = $2 returning id')).toBe(
            'many'
        );
        // Rows of no columns are rows
        expect(await cardinality('select from users')).toBe('many');
        expect(await cardinality('select count(*) from users')).toBe('many');
    });

    it('an error, where the database places it', async () => {
        expect(await new PostgresTyper(db, 'pg').statement('select nmae from users')).toEqual({
            ok: false,
            kind: 'semantic',
            message: 'column "nmae" does not exist',
            position: 8,
            hint: 'Perhaps you meant to reference the column "users.name".'
        });
    });

    it("a syntax error, which is what Postgres' parser raises, whatever its SQLSTATE", async () => {
        const typer = new PostgresTyper(db, 'pg');
        expect(await typer.statement('select id from users where')).toMatchObject({
            ok: false,
            kind: 'syntax'
        });
        // windowing_error (42P20), from the grammar
        expect(
            await typer.statement(
                'select sum(views) over (order by id rows between 1 following and current row) from posts'
            )
        ).toMatchObject({ ok: false, kind: 'syntax' });
        // syntax_error (42601), from the analyzer
        expect(await typer.statement('insert into users (name, email) values ($1)')).toMatchObject({
            ok: false,
            kind: 'semantic'
        });
    });
});

describe('nullability', () => {
    it('the null side of an outer join', async () => {
        expect(
            await row(
                'select u.id, u.name, p.title, p.id as post_id from users u left join posts p on p.author_id = u.id'
            )
        ).toEqual({
            id: 'number',
            name: 'string',
            title: 'string | null',
            post_id: 'number | null'
        });
        expect(
            await row(
                'select u.name, p.title from users u right join posts p on p.author_id = u.id'
            )
        ).toEqual({ name: 'string | null', title: 'string' });
        expect(
            (await row('select p.* from users u left join posts p on p.author_id = u.id')).title
        ).toBe('string | null');
    });

    it('a strict test in WHERE rules the null side out', async () => {
        expect(
            await types(
                'select u.id, p.title, p.body from users u left join posts p on p.author_id = u.id where p.title ilike $1'
            )
        ).toEqual({
            row: { id: 'number', title: 'string', body: 'string | null' },
            params: ['string']
        });
        expect((await row('select body from posts where body is not null')).body).toBe('string');
    });

    it('expressions', async () => {
        expect(
            await row(
                "select count(*) as n, count(*)::int as m, coalesce(body, '') as b, max(views) as top, exists(select 1) as e, 1 as one, title || '!' as t from posts group by body, title"
            )
        ).toEqual({
            n: 'string',
            m: 'number',
            b: 'string',
            top: 'string | null',
            e: 'boolean',
            one: 'number',
            t: 'string'
        });
    });

    it("doesn't follow a CTE or a set operation", async () => {
        expect((await row('with x as (select id from users) select id from x')).id).toBe(
            'number | null'
        );
        expect((await row('select id from users union select id from posts')).id).toBe(
            'number | null'
        );
    });

    it('parameters that the statement lets be NULL', async () => {
        expect(
            await params('insert into users (name, email) values ($1, $2) returning id')
        ).toEqual(['string', 'string | null']);
        expect(await params('update users set email = $1, name = $2 where id = $3')).toEqual([
            'string | null',
            'string',
            'number'
        ]);
        expect(
            await params('select id from posts where ($1::int is null or author_id = $1)')
        ).toEqual(['number | null']);
        expect(await params('select id from posts where body is not distinct from $1')).toEqual([
            'string | null'
        ]);
    });
});

describe('nullability where a non-null input can give NULL', () => {
    it('an operator that is NULL for some non-null operands', async () => {
        // jsonb -> text is NULL where the key is missing
        expect((await row("select meta -> 'k' as v from things")).v).toMatch(/\| null$/);
        expect((await row("select meta ->> 'k' as v from things")).v).toBe('string | null');
    });

    it("UPDATE's RETURNING gives a column the value SET assigns, not the one WHERE tested", async () => {
        expect(
            (
                await row(
                    'update things set done_at = null where done_at is not null returning done_at'
                )
            ).done_at
        ).toBe('Date | null');
        expect(
            (
                await row(
                    'update things set done_at = $1 where done_at is not null returning done_at'
                )
            ).done_at
        ).toBe('Date | null');
    });

    it('a function of the catalog, which is NULL for an object that is not there', async () => {
        // Each is NULL here, run on PGlite: no comment, no such role, no such relation
        const r = await row(
            "select obj_description('things'::regclass, 'pg_class') as d, to_regrole('nope') as r, pg_relation_size(0::oid) as s"
        );
        expect(r.d).toBe('string | null');
        expect(r.r).toMatch(/\| null$/);
        expect(r.s).toMatch(/\| null$/);
    });

    it('a function it lists keeps a value for non-null arguments', async () => {
        expect(
            await row('select lower(title) as l, length(title) as n, now() as t from posts')
        ).toEqual({ l: 'string', n: 'number', t: 'Date' });
    });

    it('ntile() of a NULL, and a VARIADIC call of a NULL array', async () => {
        expect((await row('select ntile(body::int) over () as n from posts')).n).toBe(
            'number | null'
        );
        expect((await row('select ntile(2) over () as n from posts')).n).toBe('number');
        expect((await row('select concat(variadic null::text[]) as c')).c).toBe('string | null');
        expect((await row("select concat(variadic array['a']) as c")).c).toBe('string');
    });

    it('extract() by its field and the type of its value, time() and area() by their overloads', async () => {
        // Of an infinite timestamp, run on PGlite: the epoch is infinite, the day is NULL
        expect(
            await row(
                'select extract(epoch from created_at) as e, extract(day from created_at) as d from users'
            )
        ).toEqual({ e: 'string', d: 'string | null' });
        // A time of day is never infinite, and only an open path has no area
        expect(
            await row(
                "select extract(hour from $1::time) as h, pg_catalog.time(created_at) as t, area('((0,0),(1,1))'::box) as a from users"
            )
        ).toEqual({ h: 'string', t: 'string | null', a: 'number' });
    });

    it("UPDATE's RETURNING gives a generated column the value Postgres computes again", async () => {
        expect((await row('update derived set a = null where g is not null returning g')).g).toBe(
            'string | null'
        );
    });

    it('RETURNING old.* of an INSERT and new.* of a DELETE, rows that are not there', async () => {
        expect(await row("insert into derived (id, a) values (3, 'b') returning old.*")).toEqual({
            id: 'number | null',
            a: 'string | null',
            g: 'string | null',
            k: 'number | null'
        });
        expect((await row('delete from derived where id = 3 returning new.*')).k).toBe(
            'number | null'
        );
        expect((await row('delete from derived where id = 3 returning old.*')).k).toBe('number');
    });

    it("a table's column as its alias renames it", async () => {
        // `id` is done_at
        expect((await row("select id + interval '1 day' as v from things as x(a, b, id)")).v).toBe(
            'Date | null'
        );
        expect((await row('select a + 1 as v from things as x(a, b, id)')).v).toBe('number');
    });

    it('an operator that is NULL where a path or an intersection is not there', async () => {
        expect((await row("select meta @? 'strict $.a' as e from things")).e).toBe(
            'boolean | null'
        );
        expect((await row("select '((0,0),(1,1))'::box # '((5,5),(6,6))'::box as b")).b).toMatch(
            /\| null$/
        );
        // Only the overloads that the operands may resolve to count: not `path + path` here
        expect((await row('select id + 1 as v from things')).v).toBe('number');
    });

    it('a strict test narrows the column it names, not another of the same name', async () => {
        // `x` is the merged column of USING, which is lefts.x in a LEFT JOIN
        expect(
            (await row('select rights.x from lefts left join rights using (x) where x = 1')).x
        ).toBe('number | null');
        expect(
            (await row('select rights.x from lefts left join rights using (x) where rights.x = 1'))
                .x
        ).toBe('number');
    });
});

describe('a running Postgres, through postgres.js', () => {
    let server: PGLiteSocketServer;
    let pglite: PGlite;
    let live: OpenDescriber;

    beforeAll(async () => {
        pglite = await PGlite.create();
        await pglite.exec(schema);
        server = new PGLiteSocketServer({ db: pglite, port: 0 });
        await server.start();
        live = await openPostgres(`postgres://postgres@${server.getServerConn()}/postgres`);
    });

    afterAll(async () => {
        await live.close();
        await server.stop();
        await pglite.close();
    });

    it('describes like PGlite does', async () => {
        const typer = new PostgresTyper(live, 'postgres');
        expect(
            await typer.statement(
                'select u.id, p.title, u.moods from users u left join posts p on p.author_id = u.id where u.id = $1'
            )
        ).toEqual({
            ok: true,
            columns: [
                { name: 'id', type: 'number' },
                { name: 'title', type: 'string | null' },
                { name: 'moods', type: '("happy" | "sad")[]' }
            ],
            params: ['number'],
            cardinality: 'many',
            // Only postgres.js parses an array of an enum
            drivers: ['postgres']
        });
        // postgres.js reads no rows as rows of no columns: the statement tells an UPDATE from
        // `select from users`
        expect(await typer.statement('update users set name = $1')).toMatchObject({
            cardinality: 'none'
        });
        expect(await typer.statement('select from users')).toMatchObject({
            cardinality: 'many'
        });
        expect(await typer.statement('select nmae from users')).toMatchObject({
            ok: false,
            kind: 'semantic',
            position: 8
        });
        expect(await typer.statement('select id from users where')).toMatchObject({
            ok: false,
            kind: 'syntax'
        });
        expect(await typer.statement('insert into users (name, email) values ($1)')).toMatchObject({
            ok: false,
            kind: 'semantic'
        });
    });

    // The same Postgres behind both: what differs between a project on PGlite and one on a
    // database is then the client alone, and that must change no type
    it('types each statement as PGlite does, whatever the driver', async () => {
        const statements = [
            'select * from users',
            'select * from posts where id = $1 and tags = $2 and views > $3',
            'select u.email, p.body from users u left join posts p on p.author_id = u.id',
            "select meta -> 'k' as k, meta ->> 'k' as t, done_at from things where id = $1",
            'insert into users (name, email, moods) values ($1, $2, $3) returning id, created_at',
            'update things set done_at = $1 where done_at is not null returning id, done_at',
            'select count(*), array_agg(name), max(created_at) from users',
            "select 'sad'::mood as m, array['sad']::mood[] as ms, null as n, row(1, 'a') as r",
            'select from users',
            'update users set name = $1 where id = $2',
            'delete from posts',
            'insert into things (id, meta) values ($1, $2)',
            'select nmae from users',
            'select id from users where'
        ];
        for (const driver of ['pg', 'postgres', 'pglite'] as const) {
            const overDatabase = new PostgresTyper(live, driver);
            const overPglite = new PostgresTyper(db, driver);
            for (const statement of statements) {
                expect(await overDatabase.statement(statement), `${driver}: ${statement}`).toEqual(
                    await overPglite.statement(statement)
                );
            }
        }
    });

    it('rejects for a lost connection, rather than call the statement invalid', async () => {
        const db = await PGlite.create();
        const lost = new PGLiteSocketServer({ db, port: 0 });
        await lost.start();
        const describer = await openPostgres(
            `postgres://postgres@${lost.getServerConn()}/postgres`
        );
        await lost.stop();
        await db.close();
        const typer = new PostgresTyper(describer, 'postgres');
        // ECONNRESET, or ECONNREFUSED on reconnecting, by the timing
        await expect(typer.statement('select 1 as one')).rejects.toBeInstanceOf(Error);
        // Not cached as the statement's answer: it's asked again
        await expect(typer.statement('select 1 as one')).rejects.toBeInstanceOf(Error);
        await describer.close().catch(() => undefined);
    });

    it("says when the database can't be reached", async () => {
        await expect(openPostgres('postgres://postgres@127.0.0.1:1/postgres')).rejects.toThrow(
            /Could not connect to the database/
        );
    });
});
