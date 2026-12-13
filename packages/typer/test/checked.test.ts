// The static typer with Postgres (PGlite) behind it, the verify run over both, and where
// PGlite places the error of a schema file that it refuses.
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { SchemaError } from '../source/ddl.ts';
import { verify, CheckedTyper, PgliteDescriber } from '../source/pglite.ts';
import { Schema, type SqlType, type Typing } from '../source/typer.ts';
import { shopSchema } from './corpus/index.ts';

const schemaSql = [
    {
        file: 'schema.sql',
        sql: 'create table t (id int primary key, name text not null);'
    }
];

describe('CheckedTyper with a stand-in describer', () => {
    let starts = 0;
    let asked: string[] = [];
    const answer: Typing = {
        kind: 'typed',
        columns: [],
        params: [],
        cardinality: 'many'
    };
    const describer = (): Promise<{
        type: (sql: string) => Promise<Typing>;
        close: () => Promise<void>;
    }> => {
        starts++;
        return Promise.resolve({
            type: (sql: string) => {
                asked.push(sql);
                return Promise.resolve(
                    sql.includes('nope')
                        ? {
                              kind: 'error',
                              message: 'from postgres',
                              syntax: false,
                              position: 8
                          }
                        : answer
                );
            },
            close: () => Promise.resolve()
        });
    };

    it('does not start Postgres while the static typer types every statement', async () => {
        starts = 0;
        const typer = await CheckedTyper.open(schemaSql, { describer });
        const got = await typer.type('select id, name from t where id = $1');
        expect(got.kind).toBe('typed');
        expect(typer.started).toBe(false);
        expect(starts).toBe(0);
    });

    it('asks Postgres about a static error, once, and returns its answer', async () => {
        starts = 0;
        asked = [];
        const typer = await CheckedTyper.open(schemaSql, { describer });
        const got = await typer.type('select nope from t');
        expect(got).toEqual({
            kind: 'error',
            message: 'from postgres',
            syntax: false,
            position: 8
        });
        await typer.type('select nope from t');
        await typer.type('select nope, 1 from t');
        expect(starts).toBe(1);
        expect(asked).toEqual(['select nope from t', 'select nope, 1 from t']);
        expect(typer.started).toBe(true);
        await typer.close();
        expect(typer.started).toBe(false);
    });

    it('does not start Postgres once it is closed, and still gives the static answers', async () => {
        starts = 0;
        const typer = await CheckedTyper.open(schemaSql, { describer });
        await typer.close();
        await expect(typer.type('select nope from t')).rejects.toThrow(/the typer is closed/);
        expect(starts).toBe(0);
        expect(typer.started).toBe(false);
        expect((await typer.type('select id from t')).kind).toBe('typed');
    });

    it("keeps the describer's nullability where Postgres types the statement", async () => {
        const text: SqlType = { name: 'text', schema: 'pg_catalog', kind: 'base', category: 'S' };
        const typer = await CheckedTyper.open(schemaSql, {
            describer: () =>
                Promise.resolve({
                    type: () =>
                        Promise.resolve<Typing>({
                            kind: 'typed',
                            columns: [{ name: 'name', type: text, nullable: false }],
                            params: [{ type: text, nullable: true }],
                            cardinality: 'many'
                        }),
                    close: () => Promise.resolve()
                })
        });
        const got = await typer.type('select json_array(select name from t where name = $1)');
        expect(got.kind === 'typed' && [got.columns[0]?.nullable, got.params[0]?.nullable]).toEqual(
            [false, true]
        );
        await typer.close();
    });
});

describe('CheckedTyper over PGlite', () => {
    let typer: CheckedTyper;
    beforeAll(async () => {
        typer = await CheckedTyper.open(shopSchema);
    });
    afterAll(async () => {
        await typer.close();
    });

    it('returns a confirmed error with Postgres’ message, position and hint', async () => {
        expect(await typer.type('select nope from orders')).toEqual({
            kind: 'error',
            message: 'column "nope" does not exist',
            syntax: false,
            position: 8,
            hint: 'Perhaps you meant to reference the column "orders.note".'
        });
    });

    it('returns Postgres’ types for what the static typer gives up on, with a note, and nullable where the analysis of the statement does not follow it', async () => {
        const got = await typer.type('select json_array(select id from orders) as ids');
        expect(got.kind).toBe('typed');
        if (got.kind !== 'typed') {
            return;
        }
        expect(got.columns).toEqual([
            {
                name: 'ids',
                type: { name: 'json', schema: 'pg_catalog', kind: 'base', category: 'U' },
                nullable: true
            }
        ]);
        expect(got.notes?.[0]).toMatch(/^typed by Postgres \(PGlite\): the static typer gave up/);
    });

    it('keeps the static answer, nullability and cardinality included, where there is one', async () => {
        const own = (await Schema.load(shopSchema)).type('select id from orders where id = $1');
        expect(await typer.type('select id from orders where id = $1')).toEqual(own);
    });
});

describe('verify', () => {
    it('lists only the statements where the static typer and Postgres differ', async () => {
        const report = await verify(shopSchema, [
            'select id, status from orders',
            'select 1::text(5)',
            'select json_array(select id from orders)',
            'select nope from orders'
        ]);
        expect(report.statements).toBe(4);
        expect(report.agree).toBe(2);
        expect(report.differences.map(d => [d.kind, d.sql])).toEqual([
            ['missed-error', 'select 1::text(5)'],
            ['gave-up', 'select json_array(select id from orders)']
        ]);
    });
});

describe('PgliteDescriber.open, with a schema file that Postgres refuses', () => {
    async function refusal(sql: string): Promise<SchemaError> {
        const error: unknown = await PgliteDescriber.open([
            { file: 'a.sql', sql: 'create table a (id int primary key);' },
            { file: 'b.sql', sql }
        ]).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SchemaError);
        return error as SchemaError;
    }

    it("places the error at Postgres' position, as a line and column of the file", async () => {
        const error = await refusal('create table b (id int);\ncreate table c (x nosuch);');
        expect(error.message).toBe('b.sql:2:19: type "nosuch" does not exist');
        expect(error.reason).toBe('type "nosuch" does not exist');
        expect(error).toMatchObject({ file: 'b.sql', position: 44, line: 2, column: 19 });
    });

    // Where Postgres gives no position, the place is the start of the statement that it
    // refused: the expected lines are those of each statement's first word, by hand
    it('places an error without a position at the start of its statement, past comments', async () => {
        const fk = await refusal(
            '-- b\ncreate table b (id int);\n/* a /* nested */ comment */\ncreate table c (\n  a int references nope (id)\n);'
        );
        expect(fk.message).toBe('b.sql:4:1: relation "nope" does not exist');
    });

    it('counts the statements before the error, a COMMIT among them', async () => {
        const again = await refusal(
            'begin;\ncreate table b (id int);\ncommit;\n    create table b (id int);'
        );
        expect(again.message).toBe('b.sql:4:5: relation "b" already exists');
    });

    it('counts a character outside the BMP as two, as a TypeScript column does', async () => {
        const astral = await refusal(
            'create table "😀" (id int);  create table c (a int references nope (id));'
        );
        expect(astral.message).toBe('b.sql:1:30: relation "nope" does not exist');
    });

    // Postgres counts characters in its positions: the expected places are those of `nosuch`
    // and `xyz` in UTF-16 code units, by hand
    it("counts a character outside the BMP as two in Postgres' own position too", async () => {
        const sameLine = await refusal(
            'create table "😀😀😀" (id int); create table c (x nosuch);'
        );
        expect(sameLine.message).toBe('b.sql:1:51: type "nosuch" does not exist');
        expect(sameLine.position).toBe(51);

        const nextLine = await refusal('create table "😀😀😀" (id int);\nxyz;');
        expect(nextLine.message).toBe('b.sql:2:1: syntax error at or near "xyz"');
    });
});
