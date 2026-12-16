// The TypeScript that `transform` writes for a .tssql file, its map back to the
// file, and where its errors land, over a typer that answers what the test says
import { describe, expect, it } from 'hypotes';
import { drivers } from '../source/drivers.ts';
import { Code, type Diagnostic } from '../source/protocol.ts';
import { report, type Found } from '../source/report.ts';
import { transform, type TransformOptions } from '../source/transform.ts';
import type { Cardinality } from '../source/typer.ts';
import { fakeTyper, independentChoices, nestedChoices, ok } from './helpers.ts';

const src = (body: string): string => `import { sql } from "tssql";\n${body}`;
const run = (
    source: string,
    typer: TransformOptions['typer'] = fakeTyper(() => ok({})),
    sqlErrors: TransformOptions['sqlErrors'] = 'diagnostics'
): ReturnType<typeof transform> =>
    transform(source, { modules: ['tssql'], maxVariants: 64, typer, sqlErrors });
const after = (text: string): string => text.slice(text.indexOf('\n') + 1);
const at = (source: string, needle: string): { start: number; length: number } => ({
    start: source.indexOf(needle),
    length: needle.length
});

describe('transform', () => {
    it('leaves a file without statements as it is', async () => {
        const source = 'export const x = 1;';
        const result = await run(source);
        expect(result.text).toBe(source);
        expect(result.mappings).toEqual([[0, source.length, 0, source.length, 0]]);
    });

    it('puts the row and the parameters after the tag, and maps the rest verbatim', async () => {
        const source = src(
            'export const q = (id: number) => sql`select id, name from users where id = ${id}`;'
        );
        const typer = fakeTyper(() => ok({ id: 'number', name: 'string' }, ['number']));
        const result = await run(source, typer);
        expect(typer.seen).toEqual(['select id, name from users where id = $1']);
        expect(after(result.text)).toBe(
            'export const q = (id: number) => sql<{ id: number; name: string }, [number], "many">`select id, name from users where id = ${id}`;'
        );
        const tagEnd = source.indexOf('sql`') + 3;
        const inserted = '<{ id: number; name: string }, [number], "many">'.length;
        expect(result.mappings).toEqual([
            [0, tagEnd, 0, tagEnd, 0],
            [tagEnd + inserted, source.length - tagEnd, tagEnd, source.length - tagEnd, 0]
        ]);
        expect(result.diagnostics).toBeUndefined();
    });

    it("types fragments and choices, with the union of the variants' rows", async () => {
        const source = src(
            "const pub = sql.fragment`status = 'published'`;\nsql`select id ${b ? sql`, body` : sql``} from posts where ${pub} and author_id = ${a}`;"
        );
        const typer = fakeTyper(text =>
            text.includes('body')
                ? ok({ id: 'number', body: 'string | null' }, ['number'])
                : ok({ id: 'number' }, ['number'])
        );
        const result = await run(source, typer);
        expect(after(result.text)).toBe(
            "const pub = sql.fragment<[]>`status = 'published'`;\n" +
                'sql<{ id: number; body: string | null } | { id: number }, [ReturnType<typeof sql.fragment>, ReturnType<typeof sql.fragment>, number], "many">' +
                '`select id ${b ? sql<never, []>`, body` : sql<never, []>``} from posts where ${pub} and author_id = ${a}`;'
        );
    });

    it('writes how many rows the statement returns', async () => {
        const source = src('sql`select count(*) as n from users`;');
        const result = await run(
            source,
            fakeTyper(() => ok({ n: 'string' }, [], 'one'))
        );
        expect(after(result.text)).toBe(
            'sql<{ n: string }, [], "one">`select count(*) as n from users`;'
        );
    });

    it('takes the widest cardinality of the variants: the fewest rows and the most', async () => {
        const source = src('sql`update t set x = 1 ${c ? sql`returning x` : sql``}`;');
        const cases: Array<[Cardinality, Cardinality, Cardinality]> = [
            ['one', 'one', 'one'],
            ['one', 'zero-or-one', 'zero-or-one'],
            ['none', 'one', 'zero-or-one'],
            ['none', 'none', 'none'],
            ['none', 'many', 'many'],
            ['zero-or-one', 'many', 'many'],
            ['one', 'many', 'many']
        ];
        for (const [a, b, widest] of cases) {
            // Either variant may be either answer
            for (const [returning, plain] of [
                [a, b],
                [b, a]
            ] as const) {
                const typer = fakeTyper(text =>
                    ok({}, [], text.includes('returning') ? returning : plain)
                );
                expect((await run(source, typer)).text, `${returning} and ${plain}`).toContain(
                    `], "${widest}">\`update`
                );
            }
        }
    });

    it('writes the drivers that decode the row so, where it depends on the driver', async () => {
        const source = src('sql`select count(*) as n from users`;');
        const result = await run(
            source,
            fakeTyper(() => ok({ n: 'string' }, [], 'one', ['pg', 'postgres']))
        );
        expect(after(result.text)).toBe(
            'sql<{ n: string }, [], "one", "pg" | "postgres">`select count(*) as n from users`;'
        );
    });

    it('writes the drivers that decode every variant so', async () => {
        const source = src('sql`select id ${c ? sql`, views` : sql``} from posts`;');
        const typer = fakeTyper(text =>
            text.includes('views')
                ? ok({ id: 'number', views: 'number' }, [], 'many', ['pglite'])
                : ok({ id: 'number' })
        );
        expect((await run(source, typer)).text).toContain('], "many", "pglite">`select');
        // Where every variant's row is every driver's, there is nothing to write
        const alike = await run(
            source,
            fakeTyper(() => ok({ id: 'number' }))
        );
        expect(alike.text).toContain('], "many">`select');
    });

    it('sends a name that shadows a fragment as a value', async () => {
        const source = src(
            'const where = sql.fragment`id = 1`;\nexport const f = (where: number) => sql`select id from users where id = ${where}`;'
        );
        const typer = fakeTyper(() => ok({ id: 'number' }, ['number']));
        const result = await run(source, typer);
        expect(typer.seen).toEqual(['select id from users where id = $1']);
        expect(result.text).toContain(
            'sql<{ id: number }, [number], "many">`select id from users where id = ${where}`'
        );
    });

    it('types a query inline in a fragment as part of the statements that use it', async () => {
        const source = src(
            'const written = sql.fragment`exists (${sql`select 1 from posts p where p.author_id = users.id`})`;\n' +
                'sql`select id from users where ${written}`;'
        );
        const typer = fakeTyper(() => ok({ id: 'number' }));
        const result = await run(source, typer);
        expect(typer.seen).toEqual([
            'select id from users where exists (select 1 from posts p where p.author_id = users.id)'
        ]);
        expect(after(result.text)).toBe(
            'const written = sql.fragment<[ReturnType<typeof sql.fragment>]>`exists (${sql<never, []>`select 1 from posts p where p.author_id = users.id`})`;\n' +
                'sql<{ id: number }, [ReturnType<typeof sql.fragment>], "many">`select id from users where ${written}`;'
        );
    });

    it('places a database error where the database points', async () => {
        const source = src('sql`select id, nmae from users`;');
        const typer = fakeTyper(() => ({
            ok: false,
            kind: 'semantic',
            message: 'column "nmae" does not exist',
            position: 12
        }));
        const result = await run(source, typer);
        expect(result.diagnostics).toEqual([
            {
                messageText: 'column "nmae" does not exist',
                ...at(source, 'nmae'),
                code: Code.Database
            }
        ]);
        // A statement that doesn't type gets `any` for its row and cardinality, and takes any
        // values, so that its uses add no errors to its own
        expect(after(result.text)).toBe('sql<any, unknown[], any>`select id, nmae from users`;');
    });

    it('names a parameter as written, and puts its error on it', async () => {
        const source = src('sql`select ${opts.flag} is null`;');
        const typer = fakeTyper(() => ({
            ok: false,
            kind: 'semantic',
            message: 'could not determine data type of parameter $1'
        }));
        const result = await run(source, typer);
        expect(result.diagnostics).toEqual([
            {
                messageText: 'could not determine data type of parameter ${opts.flag}',
                ...at(source, 'opts.flag'),
                code: Code.Database
            }
        ]);
    });

    it("says which variant an error belongs to when the others don't have it", async () => {
        const source = src(
            'sql`select id from posts where ${byTitle ? sql`title = ${q}` : sql`bdy = ${q}`}`;'
        );
        const typer = fakeTyper(text =>
            text.includes('bdy')
                ? {
                      ok: false,
                      kind: 'semantic',
                      message: 'column "bdy" does not exist',
                      position: text.indexOf('bdy') + 1
                  }
                : ok({ id: 'number' }, ['string'])
        );
        const result = await run(source, typer);
        expect(result.diagnostics).toEqual([
            {
                messageText: 'column "bdy" does not exist (when `byTitle` is falsy)',
                ...at(source, 'bdy'),
                code: Code.Database
            }
        ]);
    });

    it('types each path through the choices once, and none that a path never meets', async () => {
        // 64 and 128 combinations of choices, of which a statement can build 7 and 8
        for (const [choices, paths] of [
            [6, 7],
            [7, 8]
        ]) {
            const typer = fakeTyper(() => ok({ n: 'number' }));
            const result = await run(src(nestedChoices(choices)), typer);
            expect(result.diagnostics).toBeUndefined();
            expect(typer.seen).toHaveLength(paths);
            expect(new Set(typer.seen).size).toBe(paths);
            expect(after(result.text)).toMatch(/^sql<\{ n: number \}, \[ReturnType/);
        }
    });

    it('types every combination of choices that are all met', async () => {
        const typer = fakeTyper(() => ok({ n: 'number' }));
        const result = await run(src(independentChoices(6)), typer);
        expect(result.diagnostics).toBeUndefined();
        expect(typer.seen).toHaveLength(64);
    });

    it('refuses a statement with more variants than maxVariants, before typing any', async () => {
        const source = src(independentChoices(7));
        const typer = fakeTyper(() => ok({ n: 'number' }));
        const result = await run(source, typer);
        expect(typer.seen).toEqual([]);
        expect(result.diagnostics).toEqual([
            {
                messageText:
                    'This statement has more than 64 combinations of optional fragments, the most that maxVariants allows tssql to check.',
                ...at(source, 'sql`select'),
                length: 'sql'.length,
                code: Code.TooManyVariants
            }
        ]);
        expect(after(result.text)).toMatch(/^sql<any, unknown\[\], any>`select 1/);
    });

    it('counts the paths up to a maxVariants of its own', async () => {
        const source = src(nestedChoices(6));
        const withLimit = async (
            maxVariants: number
        ): Promise<{ seen: number; codes: number[] }> => {
            const typer = fakeTyper(() => ok({ n: 'number' }));
            const result = await transform(source, {
                modules: ['tssql'],
                maxVariants,
                typer,
                sqlErrors: 'diagnostics'
            });
            return {
                seen: typer.seen.length,
                codes: result.diagnostics?.map(d => d.code) ?? []
            };
        };
        expect(await withLimit(7)).toEqual({ seen: 7, codes: [] });
        expect(await withLimit(6)).toEqual({ seen: 0, codes: [Code.TooManyVariants] });
    });

    it('names only the choices that the failing variant meets, after text outside the BMP', async () => {
        const source = src(
            "sql`select '😀' ${a ? sql`, 1 ${b ? sql`, 2` : sql`, 3`}` : sql`, bdy`}`;"
        );
        // Postgres places an error in characters, and the emoji is one, of two UTF-16 units
        const typer = fakeTyper(text =>
            text.includes('bdy')
                ? {
                      ok: false,
                      kind: 'semantic',
                      message: 'column "bdy" does not exist',
                      position: Array.from(text.slice(0, text.indexOf('bdy'))).length + 1
                  }
                : ok({ '?column?': 'number' })
        );
        const result = await run(source, typer);
        expect(typer.seen).toHaveLength(3);
        expect(result.diagnostics).toEqual([
            {
                messageText: 'column "bdy" does not exist (when `a` is falsy)',
                ...at(source, 'bdy'),
                code: Code.Database
            }
        ]);
    });

    it('places the errors of two arms that build the same SQL at each arm', async () => {
        const source = src('sql`select ${c ? sql`bdy` : sql`bdy`}`;');
        const typer = fakeTyper(text => ({
            ok: false,
            kind: 'semantic',
            message: 'column "bdy" does not exist',
            position: text.indexOf('bdy') + 1
        }));
        const result = await run(source, typer);
        expect(typer.seen).toEqual(['select bdy', 'select bdy']);
        expect(result.diagnostics).toEqual([
            {
                messageText: 'column "bdy" does not exist (when `c` is truthy)',
                ...at(source, 'bdy'),
                code: Code.Database
            },
            {
                messageText: 'column "bdy" does not exist (when `c` is falsy)',
                start: source.lastIndexOf('bdy'),
                length: 3,
                code: Code.Database
            }
        ]);
    });

    it('gives a value that several variants have a type that each of them accepts', async () => {
        // `v` is in three variants, which give it three types, and the variant with both uses of
        // it gives each the same type. Whichever variant comes first, `v` takes all three.
        const source = src(
            'const f = sql.fragment`v = ${v}`;\nsql`select 1 where ${a ? sql`p` : f} and ${b ? sql`q` : f}`;'
        );
        const typer = fakeTyper(text =>
            text.includes('and q')
                ? ok({}, ['number'])
                : text.includes('where p')
                  ? ok({}, ['string'])
                  : ok({}, ['boolean', 'boolean'])
        );
        const result = await run(source, typer);
        expect(typer.seen).toEqual([
            'select 1 where p and q',
            'select 1 where v = $1 and q',
            'select 1 where p and v = $1',
            'select 1 where v = $1 and v = $2'
        ]);
        expect(after(result.text)).toMatch(
            /^const f = sql\.fragment<\[\(number\) & \(string\) & \(boolean\)\]>`v = \$\{v\}`;/
        );
    });

    it('gives a value that no variant types alike a type that no value has', async () => {
        // A text on one of three variants, an int on the others: the review's case on #44. The
        // intersection is `never`, which TypeScript reports at the value, as the fixture
        // `variants` checks with tsc.
        const source = src(
            'sql`select ${x}::${a ? sql`${b ? sql`text` : sql`int`}` : sql`int`} as v`;'
        );
        const typer = fakeTyper(text =>
            ok({ v: 'number' }, [text.includes('::text') ? 'string' : 'number'])
        );
        const result = await run(source, typer);
        expect(result.diagnostics).toBeUndefined();
        expect(after(result.text)).toMatch(
            /^sql<\{ v: number \}, \[\(string\) & \(number\), ReturnType<typeof sql\.fragment>\], "many">/
        );
    });

    it('gives a value the one type that every variant gives it, as it is', async () => {
        const source = src('sql`select ${x}::${a ? sql`int` : sql`int4`} as v`;');
        const result = await run(
            source,
            fakeTyper(() => ok({ v: 'number' }, ['number | null']))
        );
        expect(after(result.text)).toMatch(
            /^sql<\{ v: number \}, \[number \| null, ReturnType<typeof sql\.fragment>\], "many">/
        );
    });

    it('gives a fragment that several statements use the types that each of them accepts', async () => {
        // Typed by the first statement alone, `id` would take a string, which the second can't
        // compare with an int. A statement with an error adds no type.
        const source = src(
            'const byId = sql.fragment`id = ${id}`;\n' +
                'sql`select 1 from names where ${byId}`;\n' +
                'sql`select 1 from numbers where ${byId}`;\n' +
                'sql`select 1 from nowhere where ${byId}`;'
        );
        const typer = fakeTyper(text =>
            text.includes('nowhere')
                ? { ok: false, kind: 'semantic', message: 'relation "nowhere" does not exist' }
                : ok({}, [text.includes('names') ? 'string' : 'number'])
        );
        const result = await run(source, typer);
        expect(after(result.text)).toMatch(
            /^const byId = sql\.fragment<\[\(string\) & \(number\)\]>`id = \$\{id\}`;/
        );
    });

    it('reports a column name that a row object would lose', async () => {
        const source = src('sql`select u.id, p.id from users u, posts p`;');
        const result = await run(
            source,
            fakeTyper(() => ok({ id: 'number', post_id: 'number' }, []))
        );
        expect(result.diagnostics).toBeUndefined();
        const dup = await run(
            source,
            fakeTyper(() => ({
                ok: true,
                columns: [
                    { name: 'id', type: 'number' },
                    { name: 'id', type: 'number' }
                ],
                params: [],
                cardinality: 'many',
                drivers
            }))
        );
        expect(dup.diagnostics?.[0]?.messageText).toMatch(/'id' appears more than once/);
        expect(dup.text).toMatch(/sql<\{ id: number \}, \[\], "many">/);
    });

    it("says why nothing is typed once, on the file's first statement", async () => {
        const source = src(
            'export const a = sql`select 1`;\nexport const b = sql`select 2`;\nexport const c = sql`select 3`;'
        );
        const result = await run(source, { unavailable: 'no database', code: Code.NoDatabase });
        expect(result.diagnostics).toEqual([
            {
                messageText: 'no database',
                start: source.indexOf('sql`'),
                length: 3,
                code: Code.NoDatabase
            }
        ]);
        // Every statement, the first too, is untyped rather than an error at each use
        expect(after(result.text)).toBe(
            'export const a = sql<any, unknown[], any>`select 1`;\nexport const b = sql<any, unknown[], any>`select 2`;\nexport const c = sql<any, unknown[], any>`select 3`;'
        );
    });

    it('untypes only the statements with an error, and leaves the fragments they share', async () => {
        const source = src(
            'const f = sql.fragment`where id = ${1}`;\nsql`select nmae from users ${f}`;\nsql`select id from users ${f}`;'
        );
        const typer = fakeTyper(text =>
            text.includes('nmae')
                ? { ok: false, kind: 'semantic', message: 'column "nmae" does not exist' }
                : ok({ id: 'number' }, ['number'])
        );
        const result = await run(source, typer);
        expect(result.diagnostics?.map(d => d.messageText)).toEqual([
            'column "nmae" does not exist'
        ]);
        // The fragment takes its types from the statement that types
        expect(after(result.text)).toBe(
            'const f = sql.fragment<[number]>`where id = ${1}`;\nsql<any, unknown[], any>`select nmae from users ${f}`;\nsql<{ id: number }, [ReturnType<typeof sql.fragment>], "many">`select id from users ${f}`;'
        );
    });

    it('leaves explicit type arguments alone but still checks the statement', async () => {
        const source = src('sql<{ a: string }>`select 1 as a`;');
        const typer = fakeTyper(() => ok({ a: 'number' }));
        const result = await run(source, typer);
        expect(result.text).toBe(source);
        expect(typer.seen).toHaveLength(1);
    });

    it('places an error after characters outside the BMP, which count as one', async () => {
        const source = src("sql`select '😀😀😀' as e, nmae from users`;");
        const typer = fakeTyper(text => ({
            ok: false,
            kind: 'semantic',
            message: 'column "nmae" does not exist',
            // Postgres counts characters: each of the three emoji is one,
            // and two UTF-16 units
            position: text.indexOf('nmae') - 3 + 1
        }));
        const result = await run(source, typer);
        expect(result.diagnostics?.[0]).toMatchObject(at(source, 'nmae'));
    });

    it('reports a semantic error as an unused expect directive by kind', async () => {
        const source = src('sql`select id, nmae from users`;');
        const typer = fakeTyper(() => ({
            ok: false,
            kind: 'semantic',
            message: 'column "nmae" does not exist',
            position: 12
        }));
        const result = await run(source, typer, 'by-kind');
        expect(result.diagnostics).toBeUndefined();
        const untyped = src('sql<any, unknown[], any>`select id, nmae from users`;');
        expect(result.text).toBe(`${untyped}\n;`);
        expect(result.diagnosticDirectives).toEqual({
            unusedExpectDirectiveDiagnostics: [
                { code: Code.Database, messageText: 'column "nmae" does not exist' }
            ],
            directives: [
                [...Object.values(at(source, 'nmae')), untyped.length + 1, untyped.length + 2, 1, 0]
            ]
        });
    });

    it('reports a syntax error as a transform diagnostic by kind', async () => {
        const source = src('sql`select id from users where`;');
        const typer = fakeTyper(text => ({
            ok: false,
            kind: 'syntax',
            message: 'syntax error at end of input',
            position: text.length + 1
        }));
        const result = await run(source, typer, 'by-kind');
        expect(after(result.text)).toBe('sql<any, unknown[], any>`select id from users where`;');
        expect(result.diagnosticDirectives).toBeUndefined();
        expect(result.diagnostics).toHaveLength(1);
        expect(result.diagnostics?.[0]).toMatchObject({
            messageText: 'syntax error at end of input',
            code: Code.Database
        });
    });

    it('reports what keeps a statement from being typed as a transform diagnostic by kind', async () => {
        const source = src(
            'sql`select ${a ? sql`1` : sql`2`}, ${b ? sql`1` : sql`2`}`;\nsql`select 1`;'
        );
        const variants = await transform(source, {
            modules: ['tssql'],
            maxVariants: 2,
            typer: fakeTyper(() => ok({ a: 'number' })),
            sqlErrors: 'by-kind'
        });
        expect(variants.diagnosticDirectives).toBeUndefined();
        expect(variants.diagnostics?.map(d => d.code)).toEqual([Code.TooManyVariants]);

        const unavailable = await run(
            source,
            { unavailable: 'no database', code: Code.NoDatabase },
            'by-kind'
        );
        expect(unavailable.diagnosticDirectives).toBeUndefined();
        expect(unavailable.diagnostics?.map(d => d.code)).toEqual([Code.NoDatabase]);
    });
});

describe('SqlType', () => {
    const typesOf = (labels: string): ReturnType<typeof fakeTyper> =>
        fakeTyper(text =>
            text === 'select cast(null as post_status)'
                ? ok({ post_status: `${labels} | null` })
                : { ok: false, kind: 'semantic', message: `unexpected: ${text}` }
        );

    it("fills in the type of the schema's type, without its NULL", async () => {
        const source =
            "import type { SqlType } from 'tssql';\nexport type PostStatus = SqlType<'post_status'>;";
        const typer = typesOf('"draft" | "published"');
        const result = await run(source, typer);
        expect(typer.seen).toEqual(['select cast(null as post_status)']);
        expect(after(result.text)).toBe(
            `export type PostStatus = SqlType<'post_status', "draft" | "published">;`
        );
        expect(result.diagnostics).toBeUndefined();
        // Everything but the type maps back as it is
        const end = source.indexOf("'>") + 1;
        expect(result.mappings?.[0]).toEqual([0, end, 0, end, 0]);
    });

    it('takes SqlType under another name, beside the tag, imported as a value', async () => {
        const source =
            "import { sql, SqlType as T } from 'tssql';\ntype S = T<'post_status'>;\nsql`select 1 as one`;";
        const typer = fakeTyper(text =>
            text.startsWith('select cast')
                ? ok({ post_status: '"draft" | null' })
                : ok({ one: 'number' }, [], 'one')
        );
        expect(after((await run(source, typer)).text)).toBe(
            `type S = T<'post_status', "draft">;\nsql<{ one: number }, [], "one">\`select 1 as one\`;`
        );
    });

    it("leaves alone a SqlType that is another module's, a local type's, or already has its type", async () => {
        const typer = typesOf('"draft"');
        const sources = [
            "import type { SqlType } from 'other';\ntype S = SqlType<'post_status'>;",
            "import type { SqlType } from 'tssql';\ntype F<SqlType> = SqlType;\ntype S = SqlType<'post_status'>;",
            "import type { SqlType } from 'tssql';\ntype S = SqlType<'post_status', 'draft'>;"
        ];
        for (const source of sources) {
            const result = await run(source, typer);
            expect(result.text, source).toBe(source);
            expect(result.diagnostics, source).toBeUndefined();
        }
        expect(typer.seen).toEqual([]);
    });

    it('places an error in the name where the typer says it is', async () => {
        const source = "import type { SqlType } from 'tssql';\ntype S = SqlType<'post_stauts'>;";
        const typer = fakeTyper(text => ({
            ok: false,
            kind: 'semantic',
            message: 'type "post_stauts" does not exist',
            position: text.indexOf('post_stauts') + 1
        }));
        const result = await run(source, typer);
        expect(result.diagnostics).toEqual([
            {
                messageText: 'type "post_stauts" does not exist',
                ...at(source, 'post_stauts'),
                code: Code.Database
            }
        ]);
        // `any`, as the row of a statement with an error, so that its uses add no errors
        expect(after(result.text)).toBe("type S = SqlType<'post_stauts', any>;");
    });

    it("refuses what isn't the name of one type", async () => {
        const typer = fakeTyper(() => ok({ a: 'number | null', b: 'number | null' }));
        const cases = [
            ['type S<N extends string> = SqlType<N>;', 'N'],
            ["type S = SqlType<''>;", "''"],
            ["type S = SqlType<'int), (1'>;", "'int), (1'"]
        ];
        for (const [body, argument] of cases) {
            const source = `import type { SqlType } from 'tssql';\n${body}`;
            const result = await run(source, typer);
            expect(result.diagnostics, body).toEqual([
                expect.objectContaining({
                    ...at(source, `${argument}>`),
                    length: argument.length,
                    code: Code.SqlTypeName
                })
            ]);
        }
    });

    it("takes SqlType as a member of the module's namespace", async () => {
        const source = "import type * as t from 'tssql';\ntype S = t.SqlType<'post_status'>;";
        expect(after((await run(source, typesOf('"draft"'))).text)).toBe(
            `type S = t.SqlType<'post_status', "draft">;`
        );

        const other = "import type * as t from 'other';\ntype S = t.SqlType<'post_status'>;";
        expect((await run(other, typesOf('"draft"'))).text).toBe(other);
    });

    // A typer that types whatever it is given, as Postgres types `select cast(null as int4)
    // from users where (true)`: the name alone has to show that it is no type's
    it('refuses a name that would end the cast and go on as a statement', async () => {
        const names = [
            'int4) from users where (true',
            'int4 /* ( */ ) from users where ( /* ) */ true',
            "numeric('(') ) from users where ( ')' = ')'",
            'numeric($$($$) ) from users where ($$)$$ is null',
            'int4); select (1',
            '"int4'
        ];
        for (const name of names) {
            const source = `import type { SqlType } from 'tssql';\ntype S = SqlType<${JSON.stringify(name)}>;`;
            const result = await run(
                source,
                fakeTyper(() => ok({ x: 'number | null' }))
            );
            expect(
                result.diagnostics?.map(d => d.code),
                name
            ).toEqual([Code.SqlTypeName]);
            expect(after(result.text), name).toBe(
                `type S = SqlType<${JSON.stringify(name)}, any>;`
            );
        }
    });

    it('takes a name with a type modifier, a quoted identifier, or a $', async () => {
        for (const name of ['numeric(10, 2)', '"odd) name"[]', 'billing.cost$', '"a""b"']) {
            const source = `import type { SqlType } from 'tssql';\ntype S = SqlType<'${name}'>;`;
            const result = await run(
                source,
                fakeTyper(() => ok({ x: 'string | null' }))
            );
            expect(after(result.text), name).toBe(`type S = SqlType<'${name}', string>;`);
        }
    });

    it('says why nothing is typed once, on the first SqlType or statement of the file', async () => {
        const none = { unavailable: 'no database', code: Code.NoDatabase };

        // A file of types alone
        const types =
            "import type { SqlType } from 'tssql';\ntype S = SqlType<'post_status'>;\ntype T = SqlType<'int8'>;";
        const typed = await run(types, none);
        expect(typed.diagnostics).toEqual([
            { messageText: 'no database', ...at(types, "'post_status'"), code: Code.NoDatabase }
        ]);
        expect(after(typed.text)).toBe(
            "type S = SqlType<'post_status', any>;\ntype T = SqlType<'int8', any>;"
        );

        // A statement before the type takes the error, and a type before the statement does
        const statementFirst =
            "import { sql, type SqlType } from 'tssql';\nsql`select 1`;\ntype S = SqlType<'post_status'>;";
        expect((await run(statementFirst, none)).diagnostics).toEqual([
            {
                messageText: 'no database',
                start: statementFirst.indexOf('sql`'),
                length: 'sql'.length,
                code: Code.NoDatabase
            }
        ]);
        const typeFirst =
            "import { sql, type SqlType } from 'tssql';\ntype S = SqlType<'post_status'>;\nsql`select 1`;";
        const result = await run(typeFirst, none);
        expect(result.diagnostics).toEqual([
            { messageText: 'no database', ...at(typeFirst, "'post_status'"), code: Code.NoDatabase }
        ]);
        expect(after(result.text)).toBe(
            "type S = SqlType<'post_status', any>;\nsql<any, unknown[], any>`select 1`;"
        );
    });
});

describe('report', () => {
    const mapped = { text: 'x', mappings: [] };
    const one = { messageText: 'one', start: 0, length: 1, code: 1, kind: 'semantic' as const };
    const two = { messageText: 'two', start: 1, length: 0, code: 2, kind: 'semantic' as const };
    const semantic = [one, two];
    const syntax = { messageText: 'three', start: 0, length: 1, code: 1, kind: 'syntax' as const };
    const failure = { messageText: 'four', start: 0, length: 0, code: 4, kind: 'failure' as const };
    /** The error as TypeScript gets it: without its kind */
    const sent = (e: Found): Diagnostic => ({
        messageText: e.messageText,
        start: e.start,
        length: e.length,
        code: e.code
    });

    it('adds nothing for a file without errors, either way', () => {
        expect(report(mapped, [], 'diagnostics')).toEqual({ ...mapped, extension: '.ts' });
        expect(report(mapped, [], 'by-kind')).toEqual({ ...mapped, extension: '.ts' });
    });

    it('returns every error as a transform diagnostic with "diagnostics"', () => {
        expect(report(mapped, [...semantic, syntax, failure], 'diagnostics')).toEqual({
            ...mapped,
            extension: '.ts',
            diagnostics: [...semantic, syntax, failure].map(sent)
        });
    });

    it('gives each semantic error an empty statement of its own, as a directive', () => {
        expect(report(mapped, semantic, 'by-kind')).toEqual({
            text: 'x\n;\n;',
            mappings: [],
            extension: '.ts',
            diagnosticDirectives: {
                unusedExpectDirectiveDiagnostics: [
                    { code: 1, messageText: 'one' },
                    { code: 2, messageText: 'two' }
                ],
                directives: [
                    [0, 1, 2, 3, 1, 0],
                    [1, 0, 4, 5, 1, 1]
                ]
            }
        });
    });

    it('returns syntax errors and failures as transform diagnostics, beside the directives', () => {
        const result = report(mapped, [syntax, one, failure], 'by-kind');
        expect(result.diagnostics).toEqual([sent(syntax), sent(failure)]);
        expect(result.text).toBe('x\n;');
        expect(result.diagnosticDirectives?.unusedExpectDirectiveDiagnostics).toEqual([
            { code: 1, messageText: 'one' }
        ]);
    });
});
