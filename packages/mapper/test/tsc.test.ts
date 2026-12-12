// The mapper as tsc runs it: `tsc --runExternalCode` over the projects in
// test/fixtures
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { at, fixtures, linkFailingMapper, tsc, tsrsBin } from './helpers.ts';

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
            `error tssql1100: 'sqlErrors' must be one of "directives", "diagnostics".`,
            "error tssql1100: Unknown tssql option 'colour'. Known options: schema, typer, databaseUrlEnv, driver, modules, maxVariants, sqlErrors."
        ]);
    });

    it('says when there is nothing to type against', async () => {
        const result = await tsc('no-db', [], noDatabase);
        expect(result.output).toMatch(
            /^src\/q\.tssql\(3,26\): error tssql1003: tssql has nothing to type this statement against/
        );
    });
});

describe('tsrs', () => {
    it.each([
        'basic',
        'cardinality',
        'sql-errors',
        'ts-errors',
        'mixed-errors',
        'mixed-errors/tsconfig.diagnostics.json'
    ])('runs the mapper as tsc does, for %s', async project => {
        const [byTsc, byTsrs] = await Promise.all([
            tsc(project, [], noDatabase),
            tsc(project, ['--fast'], noDatabase, tsrsBin)
        ]);
        expect(byTsrs).toEqual(byTsc);
    });
});

describe('tsc, with one SQL error and one type error', () => {
    const sqlError = `${at('mixed-errors', 'src/queries.tssql', 'nmae')}: error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".`;
    const typeError = `${at('mixed-errors', 'src/main.ts', 'views')}: error TS2322: Type 'string' is not assignable to type 'number'.`;

    it('prints both by default, with the SQL error as a directive', async () => {
        const result = await tsc('mixed-errors', [], noDatabase);
        expect(result).toEqual({ code: 2, output: [typeError, sqlError].join('\n') });
    });

    it('prints only the SQL error with sqlErrors: "diagnostics"', async () => {
        const result = await tsc('mixed-errors/tsconfig.diagnostics.json', [], noDatabase);
        expect(result).toEqual({ code: 2, output: sqlError });
    });

    // What the default costs: a directive is part of checking, so a run that
    // skips checking skips the SQL error too
    it('prints nothing by default under --noCheck, and the SQL error with "diagnostics"', async () => {
        expect(await tsc('mixed-errors', ['--noCheck'], noDatabase)).toEqual({
            code: 0,
            output: ''
        });
        expect(
            await tsc('mixed-errors/tsconfig.diagnostics.json', ['--noCheck'], noDatabase)
        ).toEqual({ code: 2, output: sqlError });
    });

    // The mapper's own errors take the same path as a statement's
    it('prints nothing by default under --noCheck for a project with nothing to type against', async () => {
        expect(await tsc('no-db', ['--noCheck'], noDatabase)).toEqual({ code: 0, output: '' });
    });
});

describe('tsc, with a SQL error in a file that starts with // @ts-nocheck', () => {
    const sqlError = `${at('nocheck', 'src/queries.tssql', 'nmae')}: error tssql1001: column "nmae" does not exist. Perhaps you meant to reference the column "users.name".`;
    // What follows from the statement failing, in the file that reads its row
    const unknownRow = `${at('nocheck', 'src/main.ts', 'user.id')}: error TS18046: 'user' is of type 'unknown'.`;

    it('drops the SQL error by default: TypeScript reports no directive of such a file', async () => {
        expect(await tsc('nocheck', [], noDatabase)).toEqual({ code: 2, output: unknownRow });
    });

    it('prints the SQL error, and nothing else, with sqlErrors: "diagnostics"', async () => {
        expect(await tsc('nocheck/tsconfig.diagnostics.json', [], noDatabase)).toEqual({
            code: 2,
            output: sqlError
        });
    });
});

// "tssql failed on this file" is an error at offset 0 with no length. As a
// directive, it has an empty range for TypeScript to report it at
describe('tsc, with a mapper whose transform throws', () => {
    const failure = 'src/q.tssql(1,1): error tssql1005: tssql failed on this file: boom';
    const typeError = `${at('failing', 'src/main.ts', 'n:')}: error TS2322: Type 'string' is not assignable to type 'number'.`;

    beforeAll(linkFailingMapper);

    it('prints the failure by default, as a directive, with the type error', async () => {
        expect(await tsc('failing', [], noDatabase)).toEqual({
            code: 2,
            output: [typeError, failure].join('\n')
        });
    });

    it('prints only the failure with sqlErrors: "diagnostics"', async () => {
        expect(await tsc('failing/tsconfig.diagnostics.json', [], noDatabase)).toEqual({
            code: 2,
            output: failure
        });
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
