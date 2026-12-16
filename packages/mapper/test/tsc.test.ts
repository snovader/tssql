// The mapper as tsc runs it: `tsc --runExternalCode` over the projects in
// test/fixtures
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { at, fixtures, linkFailingMapper, linkMapper, tsc, tsrsBin } from './helpers.ts';

const noDatabase = { DATABASE_URL: undefined };

const outDirs: string[] = [];

/** An empty folder for tsc's output, inside a package of the given module type */
function outDir(type: 'module' | 'commonjs'): string {
    const dir = mkdtempSync(join(tmpdir(), 'tssql-out-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type }));
    outDirs.push(dir);
    return dir;
}

const emit = (out: string): string[] => [
    '--noEmit',
    'false',
    '--declaration',
    '--rootDir',
    'src',
    '--outDir',
    out
];

beforeAll(linkMapper);

afterAll(() => {
    for (const dir of outDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('tsc', () => {
    it('passes a project whose statements all type', async () => {
        expect(await tsc('basic', [], noDatabase)).toEqual({ code: 0, output: '' });
    });

    it("lets a query be run only as its statement's cardinality allows", async () => {
        // main.ts runs each statement of queries.tssql with what its type allows, and has a
        // `// @ts-expect-error` over each call that the type refuses
        expect(await tsc('cardinality', [], noDatabase)).toEqual({ code: 0, output: '' });
    });

    it("lets each adapter run only a query typed for its driver's decoding", async () => {
        // The project's driver is PGlite's. main.ts runs each statement of queries.tssql with
        // each adapter, and has a `// @ts-expect-error` over each call that the type refuses
        expect(await tsc('drivers', [], noDatabase)).toEqual({ code: 0, output: '' });
    });

    it('refuses a value that one variant of its statement takes as another type', async () => {
        // queries.tssql has a `// @ts-expect-error` over a statement that casts a string value to
        // an int in two of its variants and to a text in the third
        expect(await tsc('variants', [], noDatabase)).toEqual({ code: 0, output: '' });
    });

    it('writes the drivers and the types of SqlType into the declarations', async () => {
        const out = outDir('module');
        expect((await tsc('drivers', emit(out), noDatabase)).output).toBe('');
        const d = readFileSync(join(out, 'queries.d.ts'), 'utf8');
        expect(d).toMatch(
            /^export type PostStatus = SqlType<'post_status', "draft" \| "published" \| "archived">;$/m
        );
        expect(d).toMatch(/^export type Views = SqlType<'int8', number>;$/m);
        expect(d).toMatch(/^export type Tags = SqlType<'text\[\]', string\[\]>;$/m);
        expect(d).toMatch(
            /viewsOf: \(id: number\) => import\("tssql"\)\.Query<\{\s*views: number;\s*\}, "zero-or-one"> & import\("tssql"\)\.TypedFor<"pglite">;/
        );
        // Every driver decodes a text and an enum alike
        expect(d).toMatch(/status: "draft" \| "published" \| "archived";\s*\}, "many">;/);
    });

    it("keeps a column's note out of the statement's lines and out of the declarations", async () => {
        // queries.tssql has a `// @ts-expect-error` over a statement whose row type has notes
        const out = outDir('module');
        expect(await tsc('extension-type', emit(out), noDatabase)).toEqual({ code: 0, output: '' });
        expect(readFileSync(join(out, 'queries.d.ts'), 'utf8')).toMatch(
            /^export declare const emails: \(\) => import\("tssql"\)\.Query<\{\s*id: number;\s*email: string;\s*\}, "many">;$/m
        );
    });

    it("writes the database's types into the declarations, as queries.d.ts", async () => {
        const out = outDir('module');
        expect((await tsc('basic', emit(out), noDatabase)).output).toBe('');
        const d = readFileSync(join(out, 'queries.d.ts'), 'utf8');
        expect(d).toMatch(
            /export declare function getUser\(id: number\): import\("tssql"\)\.Query<\{\s*id: number;\s*name: string;\s*email: string \| null;\s*created_at: Date;\s*\}, "zero-or-one">/
        );
        expect(d).toMatch(/status: "draft" \| "published" \| "archived";/);
        expect(d).toMatch(/latest_title: string \| null;\s*n: string;\s*body: string;/);
        expect(d).toMatch(
            /createUser: \(name: string, email: string \| null\) => import\("tssql"\)\.Query<\{\s*id: number;\s*\}, "one">/
        );
        // JSON built in the statement, as the static typer works it out
        expect(d).toMatch(
            /authorsWithPosts: \(\) => import\("tssql"\)\.Query<\{\s*id: number;\s*posts: \{\s*id: number;\s*title: string;\s*tags: unknown\[\];\s*views: number;\s*\}\[\];\s*\}, "many">/
        );
    });

    it('emits ES modules that import ./queries.js, for a build step to write', async () => {
        const out = outDir('module');
        expect((await tsc('basic', emit(out), noDatabase)).output).toBe('');
        expect(readFileSync(join(out, 'main.js'), 'utf8')).toMatch(
            /^import \{ createUser, getUser, listPosts, usersWithLatestPost \} from '\.\/queries\.js';$/m
        );
        expect(readFileSync(join(out, 'main.d.ts'), 'utf8')).toMatch(/from '\.\/queries\.js';/);
        // TypeScript emits no JavaScript for a mapped file
        expect(existsSync(join(out, 'queries.js'))).toBe(false);
    });

    it("refuses declarations in another module format than the .tssql file's (TS18125)", async () => {
        const result = await tsc('basic', emit(outDir('commonjs')), noDatabase);
        expect(result.output).toBe(
            "src/queries.tssql(1,1): error TS18125: The content mapper '@tssql/mapper' returned virtual extension '.ts', whose module format does not match declaration output 'queries.d.ts'."
        );
    });

    it("reports the database's errors at their place in the .tssql file", async () => {
        const result = await tsc('sql-errors', [], noDatabase);
        const file = 'src/bad.tssql';
        expect(result.output.split('\n')).toEqual([
            `${at('sql-errors', file, 'nmae')}: error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".`,
            `${at('sql-errors', file, 'bdy')}: error tssql1001: column "bdy" does not exist (when \`byTitle\` is falsy). Perhaps you meant to reference the column "posts.body".`,
            `${at('sql-errors', file, 'flag} is null')}: error tssql1001: could not determine data type of parameter \${flag}`
        ]);
    });

    it("reports TypeScript's errors: a value of the wrong type, a column that isn't there", async () => {
        const result = await tsc('ts-errors', [], noDatabase);
        expect(result.output.split('\n')).toEqual([
            `${at('ts-errors', 'src/main.ts', 'nmae')}: error TS2339: Property 'nmae' does not exist on type '{ id: number; name: string; }'.`,
            `${at('ts-errors', 'src/queries.tssql', 'email}`')}: error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.`
        ]);
    });

    it('reports invalid options at their place in tsconfig.json', async () => {
        const result = await tsc('bad-options', [], noDatabase);
        expect(
            result.output.split('\n').map(l => l.replace(/^tsconfig\.json\(\d+,\d+\): /, ''))
        ).toEqual([
            "error tssql1100: No file matches 'missing/*.sql'.",
            `error tssql1100: 'typer' must be one of "static", "checked", "pglite".`,
            `error tssql1100: 'driver' must be one of "pg", "postgres", "pglite".`,
            `error tssql1100: 'sqlErrors' must be one of "by-kind", "diagnostics".`,
            "error tssql1100: Unknown tssql option 'colour'. Known options: schema, typer, databaseUrlEnv, driver, modules, maxVariants, sqlErrors."
        ]);
    });

    it('says when there is nothing to type against', async () => {
        const result = await tsc('no-db', [], noDatabase);
        expect(result.output).toMatch(
            /^src\/q\.tssql\(3,26\): error tssql1003: tssql has nothing to type the statements against/
        );
    });
});

// What the user sees of each kind of SQL error, alone and with a type error,
// in projects under test/fixtures/mixed-errors: tsconfig.json has a type error
// in main.ts, tsconfig.alone.json leaves main.ts out
const mixed = (kind: string, config = 'tsconfig.json'): string => `mixed-errors/${kind}/${config}`;
const lines = (...diagnostics: string[]): string => diagnostics.join('\n');
const typeError = (kind: string): string =>
    `${at(`mixed-errors/${kind}`, 'src/main.ts', 'views')}: error TS2322: Type 'string' is not assignable to type 'number'.`;
const semanticError = (kind: string): string =>
    `${at(`mixed-errors/${kind}`, 'src/queries.tssql', 'nmae')}: error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".`;
const syntaxError = (kind: string): string =>
    `${at(`mixed-errors/${kind}`, 'src/queries.tssql', '`;\n\nexport const getPost')}: error tssql1001: syntax error at end of input`;
const noDatabaseError = `${at('mixed-errors/failure', 'src/queries.tssql', 'sql`')}: error tssql1003: tssql has nothing to type the statements against: set "schema" in the tssql entry of contentMappers in tsconfig.json, or TSSQL_FIXTURE_NEVER_SET in the environment or in .env.`;

describe('tsrs', () => {
    // The comparison below holds too when neither compiler loads the mapper,
    // as each then reports TS18075 alike
    it('passes a project whose statements all type, as tsc does, checking or not', async () => {
        const passed = { code: 0, output: '' };
        expect(await tsc('basic', [], noDatabase)).toEqual(passed);
        expect(await tsc('basic', ['--noCheck'], noDatabase)).toEqual(passed);
        expect(await tsc('basic', ['--fast'], noDatabase, tsrsBin)).toEqual(passed);
        expect(await tsc('basic', ['--fast', '--noCheck'], noDatabase, tsrsBin)).toEqual(passed);
    });

    it.each([
        'basic',
        'cardinality',
        'sql-errors',
        'ts-errors',
        ...['semantic', 'syntax', 'failure', 'combined'].flatMap(kind => [
            mixed(kind),
            mixed(kind, 'tsconfig.alone.json')
        ]),
        mixed('semantic', 'tsconfig.diagnostics.json'),
        'cascade/sql-error',
        'cascade/broken-schema'
    ])('runs the mapper as tsc does, for %s', async project => {
        const [byTsc, byTsrs, byTscNoCheck, byTsrsNoCheck] = await Promise.all([
            tsc(project, [], noDatabase),
            tsc(project, ['--fast'], noDatabase, tsrsBin),
            tsc(project, ['--noCheck'], noDatabase),
            tsc(project, ['--fast', '--noCheck'], noDatabase, tsrsBin)
        ]);
        expect(byTsrs).toEqual(byTsc);
        expect(byTsrsNoCheck).toEqual(byTscNoCheck);
    });
});

describe('tsc, with a semantic SQL error', () => {
    it('prints it with the type error, as a directive', async () => {
        expect(await tsc(mixed('semantic'), [], noDatabase)).toEqual({
            code: 2,
            output: lines(typeError('semantic'), semanticError('semantic'))
        });
        expect(await tsc(mixed('semantic', 'tsconfig.alone.json'), [], noDatabase)).toEqual({
            code: 2,
            output: semanticError('semantic')
        });
    });

    // What a directive costs: it is part of checking, so a run that skips
    // checking skips the semantic error too
    it('prints nothing under --noCheck', async () => {
        expect(await tsc(mixed('semantic'), ['--noCheck'], noDatabase)).toEqual({
            code: 0,
            output: ''
        });
    });

    it('prints only the SQL error with sqlErrors: "diagnostics", checking or not', async () => {
        const config = mixed('semantic', 'tsconfig.diagnostics.json');
        const sqlError = { code: 2, output: semanticError('semantic') };
        expect(await tsc(config, [], noDatabase)).toEqual(sqlError);
        expect(await tsc(config, ['--noCheck'], noDatabase)).toEqual(sqlError);
    });
});

// A syntax error and a failure are transform diagnostics, which tsc takes for
// parse errors: it prints them under --noCheck, and no type error beside them,
// as for a syntax error of TypeScript's own
describe('tsc, with a SQL syntax error', () => {
    it('prints only the syntax error, checking or not', async () => {
        const sqlError = { code: 2, output: syntaxError('syntax') };
        for (const config of ['tsconfig.json', 'tsconfig.alone.json']) {
            expect(await tsc(mixed('syntax', config), [], noDatabase), config).toEqual(sqlError);
            expect(await tsc(mixed('syntax', config), ['--noCheck'], noDatabase), config).toEqual(
                sqlError
            );
        }
    });

    it('prints a semantic error beside it only once the syntax error is gone', async () => {
        const sqlError = { code: 2, output: syntaxError('combined') };
        expect(await tsc(mixed('combined'), [], noDatabase)).toEqual(sqlError);
        expect(await tsc(mixed('combined'), ['--noCheck'], noDatabase)).toEqual(sqlError);
    });
});

describe('tsc, with nothing to type against', () => {
    it('prints only the failure, checking or not', async () => {
        const failure = { code: 2, output: noDatabaseError };
        for (const config of ['tsconfig.json', 'tsconfig.alone.json']) {
            expect(await tsc(mixed('failure', config), [], noDatabase), config).toEqual(failure);
            expect(await tsc(mixed('failure', config), ['--noCheck'], noDatabase), config).toEqual(
                failure
            );
        }
    });
});

// One SQL mistake, one error: the projects under test/fixtures/cascade use the
// rows of statements that don't type, in .tssql files and in main.ts
describe('tsc, with a statement whose row other code uses', () => {
    const sqlError = `${at('cascade/sql-error', 'src/users.tssql', 'nmae')}: error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".`;

    it('prints the SQL error alone: the row is any, so its uses raise nothing', async () => {
        expect(await tsc('cascade/sql-error', [], noDatabase)).toEqual({
            code: 2,
            output: sqlError
        });
    });

    it('prints nothing under --noCheck, which drops the semantic error', async () => {
        expect(await tsc('cascade/sql-error', ['--noCheck'], noDatabase)).toEqual({
            code: 0,
            output: ''
        });
    });

    it('declares the row as any, where it would have been the columns', async () => {
        const out = outDir('module');
        await tsc('cascade/sql-error', emit(out), noDatabase);
        expect(readFileSync(join(out, 'users.d.ts'), 'utf8')).toMatch(
            /^export declare const userByEmail: \(email: string\) => import\("tssql"\)\.Query<any, any>;$/m
        );
    });
});

describe('tsc, with migrations that Postgres refuses', () => {
    // Postgres gives no position for a foreign key to a missing table: the error is at the
    // start of the statement, which the migration's line 4 begins
    const refused = (file: string): string =>
        `${at('cascade/broken-schema', file, 'sql`')}: error tssql1004: Postgres refuses the schema files, so tssql types none of the statements: migrations/002_posts.sql:4:1: relation "accounts" does not exist`;
    const once = { code: 2, output: lines(refused('src/posts.tssql'), refused('src/users.tssql')) };

    it("prints Postgres' error once per file, at the migration's line, checking or not", async () => {
        expect(await tsc('cascade/broken-schema', [], noDatabase)).toEqual(once);
        expect(await tsc('cascade/broken-schema', ['--noCheck'], noDatabase)).toEqual(once);
    });
});

describe('tsc, with a SQL error in a file that starts with // @ts-nocheck', () => {
    const sqlError = `${at('nocheck', 'src/queries.tssql', 'nmae')}: error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".`;

    // What `any` for the row of a statement with an error costs: main.ts reads the row, and
    // nothing there fails either
    it('drops a semantic SQL error by default: TypeScript reports no directive of such a file', async () => {
        expect(await tsc('nocheck', [], noDatabase)).toEqual({ code: 0, output: '' });
    });

    it('prints the SQL error, and nothing else, with sqlErrors: "diagnostics"', async () => {
        expect(await tsc('nocheck/tsconfig.diagnostics.json', [], noDatabase)).toEqual({
            code: 2,
            output: sqlError
        });
    });
});

// "tssql failed on this file" is an error at offset 0 with no length
describe('tsc, with a mapper whose transform throws', () => {
    const failure = 'src/q.tssql(1,1): error tssql1005: tssql failed on this file: boom';

    beforeAll(linkFailingMapper);

    it('prints only the failure, whatever sqlErrors says, checking or not', async () => {
        for (const config of ['failing', 'failing/tsconfig.diagnostics.json']) {
            expect(await tsc(config, [], noDatabase), config).toEqual({
                code: 2,
                output: failure
            });
            expect(await tsc(config, ['--noCheck'], noDatabase), config).toEqual({
                code: 2,
                output: failure
            });
        }
    });
});

describe('tsc, with a running database named by an environment variable', () => {
    let pglite: PGlite;
    let server: PGLiteSocketServer;

    beforeAll(async () => {
        pglite = await PGlite.create();
        await pglite.exec(readFileSync(join(fixtures, 'basic', 'schema.sql'), 'utf8'));
        server = new PGLiteSocketServer({ db: pglite, port: 0 });
        await server.start();
    });

    afterAll(async () => {
        await server.stop();
        await pglite.close();
    });

    it('types the statements', async () => {
        const out = outDir('module');
        const url = `postgres://postgres@${server.getServerConn()}/postgres`;
        const result = await tsc('live', emit(out), { TSSQL_TEST_DATABASE_URL: url });
        expect(result.output).toBe('');
        expect(readFileSync(join(out, 'q.d.ts'), 'utf8')).toMatch(
            /name: string;\s*title: string \| null;\s*status: "draft" \| "published" \| "archived" \| null;/
        );
    });

    it("says when it can't be reached", async () => {
        const result = await tsc('live', [], {
            TSSQL_TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:1/postgres'
        });
        expect(result.output).toMatch(/error tssql1004: Could not connect to the database/);
    });
});
