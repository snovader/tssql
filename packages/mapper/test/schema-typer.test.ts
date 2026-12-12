// The schema-file typer (static first, PGlite behind it) against the PGlite typer it replaces as
// the default: the same TypeScript for the same statements, apart from the columns and
// parameters that the static typer knows can't be NULL, and the statements that it knows return
// at most one row.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { drivers, type Driver } from '../source/config.ts';
import { openPglite } from '../source/describe/pglite.ts';
import type { Describer } from '../source/describe/types.ts';
import { PostgresTyper } from '../source/postgres/postgres-typer.ts';
import { SchemaTyper } from '../source/schema/schema-typer.ts';
import { transform } from '../source/transform.ts';
import type { Cardinality, StatementResult, Typer } from '../source/typer.ts';
import { fixtures } from './helpers.ts';
import { schema, statements } from './statements.ts';

const dir = mkdtempSync(join(tmpdir(), 'tssql-'));
const file = join(dir, 'schema.sql');
writeFileSync(file, schema);

const withoutNull = (type: string): string => type.replace(/ \| null$/, '');

/** What Postgres says of how many rows a statement returns: whether it returns any */
const widened = (cardinality: Cardinality): Cardinality =>
    cardinality === 'none' ? 'none' : 'many';

/**
 * The result with every `| null` dropped and its cardinality widened to Postgres' (`many` for
 * rows, `none` for none), and the names of what had a `| null`
 */
function split(result: StatementResult): { types: StatementResult; nullable: string[] } {
    if (!result.ok) {
        return { types: result, nullable: [] };
    }
    const named = [
        ...result.columns.map(c => ({ name: c.name, type: c.type })),
        ...result.params.map((type, i) => ({ name: `$${i + 1}`, type }))
    ];
    return {
        types: {
            ok: true,
            columns: result.columns.map(c => ({ name: c.name, type: withoutNull(c.type) })),
            params: result.params.map(withoutNull),
            cardinality: widened(result.cardinality)
        },
        nullable: named.filter(n => n.type.endsWith(' | null')).map(n => n.name)
    };
}

/**
 * Where the PGlite typer says `| null` and the static typer doesn't, by statement: the whole
 * difference between the two over `statements`, for every driver. In each, the static typer is
 * right, and the PGlite typer errs toward nullable as its nullability.ts says it does.
 */
const narrowed: Record<string, string[]> = {
    // max() of a NOT NULL column over GROUP BY's groups, which are never empty
    "select count(*) as n, count(*)::int as m, coalesce(body, '') as b, max(views) as top, exists(select 1) as e, 1 as one, title || '!' as t from posts group by body, title":
        ['top'],
    // A CTE and a set operation, which nullability.ts doesn't follow
    'with x as (select id from users) select id from x': ['id'],
    'select id from users union select id from posts': ['id'],
    // A column whose domain is NOT NULL
    'select * from things': ['score'],
    'select * from things where id = $1': ['score'],
    'update things set big = $1, ratio = $2, cost = $3, at = $4, clock = $5, span = $6, during = $7, slots = $8, doc = $9, raw = $10, spot = $11, addr = $12, home = $13, homes = $14, score = $15, scores = $16, bigs = $17, stamps = $18, docs = $19, code = $20, bits = $21 where id = $22':
        ['$15'],
    // A view's columns: Postgres keeps no NOT NULL for them, the static typer types its query
    'select * from authors': ['id', 'name', 'posts'],
    'select id, posts from authors where name = $1': ['id', 'posts'],
    // A strict function of constants
    "select array_agg(id) as ids, array_agg(mood) as moods, json_agg(name) as names, jsonb_build_object('a', 1) as o from users":
        ['o']
};

let db: Describer;
beforeAll(async () => {
    db = await openPglite([file], dir);
});
afterAll(() => db.close());

/** Every statement through both typers: the same, NULL apart, and what was narrowed */
async function compared(driver: Driver): Promise<Record<string, string[]>> {
    const pglite = new PostgresTyper(db, driver);
    const typer = await SchemaTyper.open([file], dir, driver);
    const differences: Record<string, string[]> = {};
    for (const text of statements) {
        const before = split(await pglite.statement(text));
        const after = split(await typer.statement(text));
        expect(after.types, text).toEqual(before.types);
        // Never nullable where the PGlite typer says it isn't
        expect(
            after.nullable.filter(n => !before.nullable.includes(n)),
            text
        ).toEqual([]);
        const lost = before.nullable.filter(n => !after.nullable.includes(n));
        if (lost.length > 0) {
            differences[text] = lost;
        }
    }
    await typer.close();
    return differences;
}

describe('the schema-file typer against the PGlite typer', () => {
    for (const driver of drivers) {
        it(`gives the same types and errors for the ${driver} driver, NULL and cardinality apart`, async () => {
            expect(await compared(driver)).toEqual(narrowed);
        });
    }

    it('renders every kind of type', async () => {
        const typer = await SchemaTyper.open([file], dir, 'postgres');
        const result = await typer.statement(
            'select mood, moods, email, score, scores, during, slots, doc, meta, docs, home, homes, big, bigs, span, spot, raw, day from things, users'
        );
        expect(result.ok && Object.fromEntries(result.columns.map(c => [c.name, c.type]))).toEqual({
            mood: '"happy" | "sad" | null',
            moods: '("happy" | "sad")[]',
            email: 'string | null',
            score: 'number',
            scores: 'number[] | null',
            during: 'string | null',
            slots: 'string | null',
            doc: 'unknown | null',
            meta: 'unknown',
            docs: 'unknown[] | null',
            home: 'string | null',
            homes: 'string[] | null',
            big: 'string | null',
            bigs: 'string[] | null',
            span: 'string | null',
            spot: 'string | null',
            raw: 'Uint8Array | null',
            day: 'Date'
        });
        const cast = await typer.statement(
            'select $1::mood as m, $2::mood[] as ms, $3::int8[] as ns'
        );
        expect(cast.ok && cast.params).toEqual([
            '"happy" | "sad"',
            'readonly ("happy" | "sad")[]',
            'readonly (number | bigint | string)[]'
        ]);
        await typer.close();
    });
});

describe('PGlite behind the schema-file typer', () => {
    it("isn't started for statements that all type statically", async () => {
        const typer = await SchemaTyper.open([file], dir, 'pg');
        const pglite = new PostgresTyper(db, 'pg');
        let typed = 0;
        for (const text of statements) {
            if ((await pglite.statement(text)).ok) {
                expect((await typer.statement(text)).ok, text).toBe(true);
                typed++;
            }
        }
        expect(typed).toBeGreaterThan(30);
        expect(typer.startedPostgres).toBe(false);
        await typer.close();
    });

    it("is started for an error, and reports it in Postgres' words, hint included", async () => {
        const typer = await SchemaTyper.open([file], dir, 'pg');
        expect(await typer.statement('select nmae from users')).toEqual({
            ok: false,
            kind: 'semantic',
            message: 'column "nmae" does not exist',
            position: 8,
            hint: 'Perhaps you meant to reference the column "users.name".'
        });
        expect(typer.startedPostgres).toBe(true);
        await typer.close();
    });

    it('types what the static typer gives up on, NULL as the PGlite typer has it', async () => {
        const typer = await SchemaTyper.open([file], dir, 'pg');
        const pglite = new PostgresTyper(db, 'pg');
        const gaveUp = {
            'select json_array(select id from users) as ids': {
                columns: [{ name: 'ids', type: 'unknown | null' }],
                params: [],
                cardinality: 'many'
            },
            // A NOT NULL column stays so
            'select id, email from users tablesample system (50) where id = $1': {
                columns: [
                    { name: 'id', type: 'number' },
                    { name: 'email', type: 'string | null' }
                ],
                params: ['number'],
                // Postgres doesn't say that the key makes it at most one row
                cardinality: 'many'
            },
            // A parameter that MERGE inserts or sets into a nullable column may be NULL
            'merge into users u using (select 1 as id) s on u.id = s.id when matched then update set email = $3 when not matched then insert (name, email) values ($1, $2)':
                {
                    columns: [],
                    params: ['string', 'string | null', 'string | null'],
                    cardinality: 'none'
                }
        };
        for (const [text, types] of Object.entries(gaveUp)) {
            const result = await typer.statement(text);
            expect(result, text).toEqual({ ok: true, ...types });
            expect(result, text).toEqual(await pglite.statement(text));
        }
        expect(typer.startedPostgres).toBe(true);
        await typer.close();
    });
});

describe('the schema-file typer checking every statement', () => {
    // json has no equality operator: the static typer doesn't check what DISTINCT compares
    const missed = 'select distinct doc from things';

    it('reports an error that only Postgres finds', async () => {
        const typer = await SchemaTyper.open([file], dir, 'pg', 'all');
        expect(await typer.statement(missed)).toEqual({
            ok: false,
            kind: 'semantic',
            message: 'could not identify an equality operator for type json',
            position: 17,
            hint: 'Reported by Postgres (PGlite): the static typer typed the statement.'
        });
        await typer.close();
        const unchecked = await SchemaTyper.open([file], dir, 'pg');
        expect((await unchecked.statement(missed)).ok).toBe(true);
        expect(unchecked.startedPostgres).toBe(false);
        await unchecked.close();
    });

    it("starts Postgres for the first statement, and keeps the static typer's nullability", async () => {
        const typer = await SchemaTyper.open([file], dir, 'pg', 'all');
        const pglite = new PostgresTyper(db, 'pg');
        // A CTE, which the PGlite typer doesn't follow
        const text = 'with x as (select id from users) select id from x';
        expect(await typer.statement(text)).toEqual({
            ok: true,
            columns: [{ name: 'id', type: 'number' }],
            params: [],
            cardinality: 'many'
        });
        expect(await pglite.statement(text)).toEqual({
            ok: true,
            columns: [{ name: 'id', type: 'number | null' }],
            params: [],
            cardinality: 'many'
        });
        expect(typer.startedPostgres).toBe(true);
        await typer.close();
    });
});

describe("the fixtures' .tssql files", () => {
    const basicSchema = join(fixtures, 'basic', 'schema.sql');
    const projects = [
        'basic',
        'sql-errors',
        'mixed-errors/semantic',
        'mixed-errors/syntax',
        'mixed-errors/combined',
        'ts-errors'
    ];
    const mapped = (typer: Typer, content: string): Promise<unknown> =>
        transform(content, {
            modules: ['tssql'],
            maxVariants: 64,
            typer,
            // By kind, so that each error's kind is compared too
            sqlErrors: 'by-kind'
        });

    it('map to the same TypeScript and diagnostics as with the PGlite typer, cardinality apart', async () => {
        const pglite = await openPglite([basicSchema], fixtures);
        const driver: Driver = 'pg';
        const typer = await SchemaTyper.open([basicSchema], fixtures, driver);
        // The fixtures' statements, in the cardinality that Postgres gives them
        const asPostgres: Typer = {
            async statement(text) {
                const result = await typer.statement(text);
                return result.ok ? { ...result, cardinality: widened(result.cardinality) } : result;
            }
        };
        let files = 0;
        for (const project of projects) {
            const src = join(fixtures, project, 'src');
            for (const name of readdirSync(src).filter(f => f.endsWith('.tssql'))) {
                const content = readFileSync(join(src, name), 'utf8');
                expect(await mapped(asPostgres, content), `${project}/${name}`).toEqual(
                    await mapped(new PostgresTyper(pglite, driver), content)
                );
                files++;
            }
        }
        expect(files).toBe(projects.length);
        await typer.close();
        await pglite.close();
    });
});
