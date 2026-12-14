// The typer over a describer: that a type read from a database's pg_type is the plain data that
// the static typer makes of the same schema, that an answer is kept by the statement's text
// unless it was none, whether a statement returns rows where the describer doesn't say, and
// which search_path PGlite describes with.
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { DescribedTyper, type Describer, type Description } from '../source/describer.ts';
import { PgliteDescriber } from '../source/pglite.ts';
import { Schema, type SqlType, type Typing } from '../source/typer.ts';
import { typed } from './helpers.ts';

// A column of each kind of type that pg_type has, and of types under types
const kinds = [
    {
        file: 'kinds.sql',
        sql: `
            create type mood as enum ('sad', 'ok', 'happy');
            alter type mood add value 'elated' before 'happy';
            create domain email as text check (value like '%@%');
            create domain moods as mood[];
            create domain work_email as email;
            create type pair as (a int, b text);
            create type span as range (subtype = float8);
            create table kinds (
                id int primary key,
                big int8 not null,
                label text,
                m mood,
                ms mood[],
                e email,
                d moods,
                w work_email,
                p pair,
                ps pair[],
                r int4range,
                mr int4multirange,
                s span,
                ss span[],
                grid int[][],
                doc jsonb
            );`
    }
];

describe('a type read from the database', () => {
    let pg: PgliteDescriber;
    let schema: Schema;

    beforeAll(async () => {
        schema = await Schema.load(kinds);
        pg = await PgliteDescriber.open(kinds);
    });

    afterAll(() => pg.close());

    // The oracle is the static typer, whose catalog the corpus checks against Postgres by each
    // type's name: here every field of the type must agree, its labels, element, base and
    // subtype among them
    it("is what the static typer makes of the schema files' type", async () => {
        const sql = 'select * from kinds where m = $1 and ms = $2 and s = $3 and w = $4';
        const described = typed(await new DescribedTyper(pg).type(sql));
        const own = typed(schema.type(sql));

        const types = (t: typeof own): Array<[string, SqlType]> => [
            ...t.columns.map((c): [string, SqlType] => [c.name, c.type]),
            ...t.params.map((p, i): [string, SqlType] => [`$${i + 1}`, p.type])
        ];
        expect(types(described)).toEqual(types(own));
        // An enum's labels are in the enum's order, not the order they were added in
        expect(described.columns.find(c => c.name === 'm')?.type.labels).toEqual([
            'sad',
            'ok',
            'elated',
            'happy'
        ]);
    });

    // Types two statements over the same types, the second while the first waits for the answer
    // to one of its queries, by that query's number
    async function typeDuringQuery(held: number): Promise<Typing[]> {
        let asked = 0;
        let second: Promise<Typing> | undefined;
        const holding: Describer = {
            describe: sql => pg.describe(sql),
            query: async (text, values) => {
                const mine = ++asked;
                const rows = await pg.query(text, values);
                if (mine === held) {
                    second = typer.type('select ms, d, ss from kinds limit 1');
                    await second;
                }
                return rows;
            }
        };
        const typer = new DescribedTyper(holding);

        const first = await typer.type('select ms, d, ss from kinds');
        // The first statement has fewer queries than this: nothing was held
        second ??= typer.type('select ms, d, ss from kinds limit 1');
        return [first, await second];
    }

    // Two files of a project are typed at once, so a statement may ask for a type while another
    // is still reading it. Each of the first statement's queries in turn is held, so that every
    // point the first can be at is tried.
    it('is whole for a statement typed while another reads the same type', async () => {
        const own = typed(schema.type('select ms, d, ss from kinds')).columns.map(c => c.type);

        for (let held = 1; held <= 12; held++) {
            for (const answer of await typeDuringQuery(held)) {
                expect(typed(answer).columns.map(c => c.type)).toEqual(own);
            }
        }
    });

    // Postgres 13's pg_range has no rngmultitypid, which came with multiranges in 14. A view
    // without it shadows pg_catalog's, through a search_path that names pg_catalog after it, so
    // that naming the column fails as on 13: `column m.rngmultitypid does not exist`. Postgres 13
    // has no multirange to type, so neither has the statement.
    it("is read from a catalog that has no pg_range.rngmultitypid, as Postgres 13's", async () => {
        const pg13 = await PgliteDescriber.open(
            [
                ...kinds,
                {
                    file: 'pg13.sql',
                    sql: `
                        create schema pg13;
                        create view pg13.pg_range as
                            select rngtypid, rngsubtype, rngcollation, rngsubopc, rngcanonical,
                                rngsubdiff
                            from pg_catalog.pg_range;`
                }
            ],
            { searchPath: ['pg13', 'pg_catalog', 'public'] }
        );
        try {
            const sql = 'select m, ms, d, w, ps, r, s, ss, grid from kinds';
            const described = typed(await new DescribedTyper(pg13).type(sql));
            expect(described.columns).toEqual(typed(schema.type(sql)).columns);
            await expect(pg13.query('select rngmultitypid from pg_range')).rejects.toThrow(
                'column "rngmultitypid" does not exist'
            );
        } finally {
            await pg13.close();
        }
    });

    it('is a pseudo-type named for its OID where the catalog has no such type', async () => {
        const stale: Describer = {
            describe: () =>
                Promise.resolve({
                    kind: 'described',
                    columns: [{ name: 'gone', type: 999999, table: 0, attnum: 0 }],
                    params: [],
                    returnsRows: true
                }),
            query: (text, values) => pg.query(text, values)
        };
        expect(typed(await new DescribedTyper(stale).type('select gone')).columns).toEqual([
            {
                name: 'gone',
                type: { name: 'oid:999999', schema: '', kind: 'pseudo', category: 'X' },
                nullable: true
            }
        ]);
    });
});

describe('DescribedTyper', () => {
    const description: Description = {
        kind: 'described',
        columns: [],
        params: [],
        returnsRows: false
    };

    it('asks the describer once for a statement, and gives each caller its own answer', async () => {
        const asked: string[] = [];
        const typer = new DescribedTyper({
            describe: sql => {
                asked.push(sql);
                return Promise.resolve(description);
            },
            query: () => Promise.resolve([])
        });
        const first = await typer.type('delete from t');
        const again = await typer.type('delete from t');
        await typer.type('delete from u');
        expect(asked).toEqual(['delete from t', 'delete from u']);
        expect(again).toEqual(first);
        expect(again).not.toBe(first);
        expect(first).toMatchObject({ kind: 'typed', cardinality: 'none' });
    });

    it("gives Postgres' error as the statement's answer", async () => {
        const typer = new DescribedTyper({
            describe: () =>
                Promise.resolve({
                    kind: 'error',
                    message: 'column "nope" does not exist',
                    syntax: false,
                    position: 8,
                    hint: 'Perhaps you meant "name".'
                }),
            query: () => Promise.resolve([])
        });
        expect(await typer.type('select nope from t')).toEqual({
            kind: 'error',
            message: 'column "nope" does not exist',
            syntax: false,
            position: 8,
            hint: 'Perhaps you meant "name".'
        });
    });

    it('rejects where the describer does, and asks again: a lost connection is no answer', async () => {
        let asked = 0;
        const typer = new DescribedTyper({
            describe: () => {
                asked++;
                return asked === 1
                    ? Promise.reject(new Error('connection lost'))
                    : Promise.resolve(description);
            },
            query: () => Promise.resolve([])
        });
        await expect(typer.type('delete from t')).rejects.toThrow('connection lost');
        expect((await typer.type('delete from t')).kind).toBe('typed');
        expect(asked).toBe(2);
    });
});

// The corpus holds every statement of its own to this. These are statements that the static
// typer gives up on or that are no statement at all, which the corpus has no place for.
describe("a describer that doesn't say whether a statement returns rows", () => {
    let pg: PgliteDescriber;

    beforeAll(async () => {
        pg = await PgliteDescriber.open(kinds);
    });

    afterAll(() => pg.close());

    it('gets what PGlite says, from the statement', async () => {
        const untold = new DescribedTyper({
            async describe(sql) {
                const described = await pg.describe(sql);
                if (described.kind === 'described') {
                    delete described.returnsRows;
                }
                return described;
            },
            query: (text, values) => pg.query(text, values)
        });
        const statements = {
            'select from kinds': 'many',
            'table kinds': 'many',
            'select id into copied from kinds': 'none',
            // libpg-query puts the INTO on the first SELECT, not on the set operation
            'select into copied from kinds union select from kinds': 'none',
            'with k as (select from kinds) select into copied from k except select from k': 'none',
            'create table copied as select from kinds': 'none',
            // A prepared statement's and a cursor's rows, which have no columns here
            'execute nothing': 'many',
            'fetch 2 from cursor': 'many',
            'fetch backward 1 from cursor': 'many',
            'move 1 in cursor': 'none',
            'explain select from kinds': 'many',
            'call noop()': 'none',
            'set search_path = public': 'none',
            'do $$ begin end $$': 'none',
            '': 'none',
            '   ': 'none'
        };
        await pg.exec(`
            create procedure noop() language sql as $$ select 1 $$;
            prepare nothing as select from kinds;
            begin;
            declare cursor scroll cursor for select from kinds;`);
        for (const [sql, cardinality] of Object.entries(statements)) {
            const told = typed(await pg.type(sql));
            expect(told.cardinality, sql).toBe(cardinality);
            expect(await untold.type(sql), sql).toEqual(told);
        }

        // The syntax doesn't show what was prepared: EXECUTE is taken to return rows, as it may
        await pg.exec('prepare gone as delete from kinds');
        expect(typed(await pg.type('execute gone')).cardinality).toBe('none');
        expect(typed(await untold.type('execute gone')).cardinality).toBe('many');
    });

    it('takes a statement that its parser refuses to return rows', async () => {
        // Postgres 19 takes what libpg-query's Postgres 18 grammar doesn't
        const newer = new DescribedTyper({
            describe: () => Promise.resolve({ kind: 'described', columns: [], params: [] }),
            query: () => Promise.resolve([])
        });
        expect(await newer.type('selec from a later grammar')).toMatchObject({
            kind: 'typed',
            cardinality: 'many'
        });
    });
});

describe('the search_path that PgliteDescriber describes with', () => {
    const named = async (
        sql: string,
        searchPath?: string[]
    ): Promise<Record<string, string> | string> => {
        const pg = await PgliteDescriber.open(
            [{ file: 'schema.sql', sql }],
            searchPath && { searchPath }
        );
        try {
            const typing = await pg.type('select * from t');
            return typing.kind === 'typed'
                ? Object.fromEntries(typing.columns.map(c => [c.name, c.type.name]))
                : typing.kind === 'error'
                  ? typing.message
                  : typing.reason;
        } finally {
            await pg.close();
        }
    };
    const tables =
        'create schema app; create table app.t (in_app int); create table public.t (in_public text);';

    it("is the schema files' own", async () => {
        expect(await named(`${tables} set search_path = app, public;`)).toEqual({
            in_app: 'int4'
        });
    });

    // As Schema.load has it, with a warning: pg_dump's files empty it for their own session
    it('is public where the schema files leave it empty, as pg_dump writes them', async () => {
        const dumped = `select pg_catalog.set_config('search_path', '', false); ${tables}`;
        expect(await named(dumped)).toEqual({ in_public: 'text' });
        expect(await named(`${tables} set search_path = '';`)).toEqual({ in_public: 'text' });

        const schema = await Schema.load([{ file: 'schema.sql', sql: dumped }]);
        expect(schema.catalog.searchPath).toEqual(['public']);
    });

    it('is the one given, an empty one too', async () => {
        expect(await named(tables, ['app'])).toEqual({ in_app: 'int4' });
        expect(await named(tables, [])).toBe('relation "t" does not exist');
    });
});
