// Packs the package as it's published, installs the tarball with npm, and
// uses it with plain Node from node_modules; then packs the content mapper and
// the typer too, installs the three, and runs tsc and `tssql doctor` with the
// mapper on a project of .tssql files. Packing builds a package in place, and
// test files run at once, so this file packs each package of the workspace,
// and no other does.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import {
    node,
    packageDirectory,
    run,
    succeeded,
    temporaryDirectory,
    tscBin
} from './support/process.ts';

const QUERIES = [
    "import { sql, type Query } from 'tssql';",
    'export function byId(id: number): Query<{ name: string }> {',
    '    return sql<{ name: string }>`select name from users where id = ${id}`;',
    '}',
    ''
].join('\n');

const tarballs = temporaryDirectory();

afterAll(() => {
    tarballs.remove();
});

/** The tarball of a package of the workspace, which Yarn packs the first time it's asked for */
function packed(name: 'tssql' | 'mapper' | 'typer'): string {
    const tarball = join(tarballs.path, `${name}.tgz`);
    if (!existsSync(tarball)) {
        const pack = run('yarn', ['pack', '--out', tarball], {
            cwd: join(packageDirectory, '..', name),
            env: { NODE_OPTIONS: undefined }
        });
        succeeded(pack, `yarn pack of ${name}`);
    }
    return tarball;
}

describe('the packed package, installed from its tarball', () => {
    const directory = temporaryDirectory();
    const project = join(directory.path, 'project');
    const installed = join(project, 'node_modules/tssql');

    beforeAll(() => {
        const tarball = packed('tssql');

        mkdirSync(join(project, 'src'), { recursive: true });
        writeFileSync(
            join(project, 'package.json'),
            JSON.stringify({ name: 'project', private: true, type: 'module' })
        );
        writeFileSync(join(project, 'src/queries.tssql'), QUERIES);
        const npm = run('npm', ['install', '--offline', '--no-audit', '--no-fund', tarball], {
            cwd: project
        });
        succeeded(npm, 'npm install');
    });

    afterAll(() => {
        directory.remove();
    });

    it('holds the built JavaScript and declarations, not the source', () => {
        const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as {
            exports: Record<string, unknown>;
            bin: unknown;
        };
        expect(manifest.exports['.']).toEqual({
            types: './dist/index.d.ts',
            default: './dist/index.js'
        });
        expect(manifest.bin).toEqual({ tssql: './dist/cli.js' });
        expect(existsSync(join(installed, 'source'))).toBe(false);
        expect(existsSync(join(installed, 'dist/index.d.ts'))).toBe(true);
    });

    it('imports under plain Node', () => {
        const script = [
            "import { sql } from 'tssql';",
            "import { prepared } from 'tssql/pg';",
            "import { run } from 'tssql/postgres';",
            'const query = sql`select ${1} ${sql.fragment`and ${2}`}`;',
            'console.log(JSON.stringify([prepared(query), typeof run]));',
            "for (const name of ['tssql/kysely', 'tssql/vite', 'tssql/register']) {",
            '    console.log(import.meta.resolve(name));',
            '}'
        ].join('\n');
        const { status, stdout, stderr } = node(['--input-type=module', '--eval', script], {
            cwd: project
        });
        expect(stderr).toBe('');
        expect(status).toBe(0);
        const [config, ...resolved] = stdout.trim().split('\n');
        expect(JSON.parse(config ?? '')).toEqual([
            {
                name: expect.stringMatching(/^tssql_/) as unknown,
                text: 'select $1 and $2',
                values: [1, 2]
            },
            'function'
        ]);
        expect(resolved.map(url => url.replace(/^.*\/node_modules\//, ''))).toEqual([
            'tssql/dist/kysely.js',
            'tssql/dist/vite.js',
            'tssql/dist/register.js'
        ]);
    });

    // kysely isn't installed: the project installs the tarball alone
    it('throws the CardinalityError of tssql from the adapters, which are entry points of their own', () => {
        const script = [
            "import { sql, CardinalityError } from 'tssql';",
            "import * as pg from 'tssql/pg';",
            "import * as postgres from 'tssql/postgres';",
            'const query = sql`select 1`;',
            'const none = { query: async () => ({ rows: [] }), unsafe: async () => [] };',
            'for (const adapter of [pg, postgres]) {',
            '    const error = await adapter.one(none, query).catch(e => e);',
            '    console.log(error instanceof CardinalityError, error.message);',
            '}'
        ].join('\n');
        const { status, stdout, stderr } = node(['--input-type=module', '--eval', script], {
            cwd: project
        });
        expect(stderr).toBe('');
        expect(status).toBe(0);
        const thrown = 'true tssql: expected exactly one row, got 0 rows, from: select 1';
        expect(stdout.trim().split('\n')).toEqual([thrown, thrown]);
    });

    it('runs .tssql files with tssql/register, with or without --no-strip-types', () => {
        const script = "import { byId } from './src/queries.tssql'; console.log(byId(1).text);";
        for (const flags of [[], ['--no-strip-types']]) {
            const { stdout, stderr } = node(
                [...flags, '--import', 'tssql/register', '--input-type=module', '--eval', script],
                { cwd: project }
            );
            expect(stderr).toBe('');
            expect(stdout).toBe('select name from users where id = $1\n');
        }
    });

    it('strips .tssql files with its command', () => {
        const bin = join(project, 'node_modules/.bin/tssql');
        const stripped = run(bin, ['strip', 'src', 'lib'], { cwd: project });
        expect(stripped.stderr).toBe('');
        expect(stripped.status).toBe(0);
        const { stdout, stderr } = node(
            [
                '--input-type=module',
                '--eval',
                "import { byId } from './lib/queries.js'; console.log(byId(2).values);"
            ],
            { cwd: project }
        );
        expect(stderr).toBe('');
        expect(stdout).toBe('[ 2 ]\n');
    });

    it('gives TypeScript its declarations', () => {
        writeFileSync(
            join(project, 'check.ts'),
            [
                "import { sql, type Query, type RowOf } from 'tssql';",
                "import { prepared, type QueryConfig } from 'tssql/pg';",
                'const query: Query<{ id: number }> = sql<{ id: number }>`select 1 as id`;',
                'const config: QueryConfig = prepared(query);',
                'export const id: RowOf<typeof query>["id"] = 1;',
                'export const name: string = config.name;'
            ].join('\n')
        );
        writeFileSync(
            join(project, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    module: 'nodenext',
                    strict: true,
                    noEmit: true,
                    skipLibCheck: false,
                    types: []
                },
                files: ['check.ts']
            })
        );
        const { status, stdout } = run(tscBin, ['-p', project], { cwd: project });
        expect(stdout).toBe('');
        expect(status).toBe(0);
    });
});

const SCHEMA = [
    'create table users (',
    '    id serial primary key,',
    '    name text not null,',
    '    email text',
    ');',
    ''
].join('\n');

const TYPED_QUERIES = [
    "import { sql } from 'tssql';",
    '',
    'export const byId = (id: number) => sql`select id, name, email from users where id = ${id}`;',
    '',
    'export const misspelled = () => sql`select nmae from users`;',
    ''
].join('\n');

describe('with the content mapper and the typer, packed and installed beside it', () => {
    const directory = temporaryDirectory();
    const project = join(directory.path, 'project');
    const modules = join(project, 'node_modules');

    beforeAll(() => {
        const tarballs = [packed('typer'), packed('mapper'), packed('tssql')];

        mkdirSync(join(project, 'src'), { recursive: true });
        writeFileSync(
            join(project, 'package.json'),
            JSON.stringify({ name: 'project', private: true, type: 'module' })
        );
        writeFileSync(join(project, 'schema.sql'), SCHEMA);
        writeFileSync(join(project, 'src/queries.tssql'), TYPED_QUERIES);
        writeFileSync(
            join(project, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    module: 'nodenext',
                    strict: true,
                    declaration: true,
                    emitDeclarationOnly: true,
                    rewriteRelativeImportExtensions: true,
                    rootDir: 'src',
                    outDir: 'dist',
                    types: []
                },
                contentMappers: [{ package: '@tssql/mapper', options: { schema: 'schema.sql' } }],
                include: ['src']
            })
        );

        // From the registry, for the mapper's dependencies: the parsers,
        // PGlite and the database client
        const npm = run('npm', ['install', '--no-audit', '--no-fund', ...tarballs], {
            cwd: project
        });
        succeeded(npm, 'npm install');
    });

    afterAll(() => {
        directory.remove();
    });

    it('installs the build of the mapper and the typer, not their source', () => {
        const mapper = JSON.parse(
            readFileSync(join(modules, '@tssql/mapper/package.json'), 'utf8')
        ) as {
            exports: Record<string, unknown>;
            imports: Record<string, unknown>;
            dependencies: Record<string, string>;
            typescript: { contentMapper: { exec: string[] } };
        };
        expect(mapper.typescript.contentMapper.exec).toEqual(['node', 'mapper.js']);
        expect(mapper.imports).toEqual({ '#main': './dist/main.js' });
        expect(mapper.exports['.']).toEqual({
            types: './dist/index.d.ts',
            default: './dist/index.js'
        });
        expect(mapper.dependencies['@tssql/typer']).toBe('0.0.0');

        for (const name of ['@tssql/mapper', '@tssql/typer']) {
            expect(existsSync(join(modules, name, 'source'))).toBe(false);
            expect(existsSync(join(modules, name, 'dist/index.d.ts'))).toBe(true);
        }
        expect(existsSync(join(modules, '@tssql/typer/dist/builtins.json'))).toBe(true);
    });

    it('publishes the scoped packages as public, which npm would restrict', () => {
        for (const name of ['@tssql/mapper', '@tssql/typer']) {
            const { publishConfig } = JSON.parse(
                readFileSync(join(modules, name, 'package.json'), 'utf8')
            ) as { publishConfig: { access?: string } };
            expect(publishConfig.access).toBe('public');
        }
    });

    it("holds the repository's licence in each package", () => {
        const licence = readFileSync(join(packageDirectory, '../../LICENSE'), 'utf8');
        for (const name of ['tssql', '@tssql/mapper', '@tssql/typer']) {
            expect(readFileSync(join(modules, name, 'LICENSE'), 'utf8')).toBe(licence);
        }
    });

    it("types the statements under tsc, and reports the SQL error in Postgres' words", () => {
        const { status, stdout } = run(
            tscBin,
            ['-p', '.', '--runExternalCode', '--pretty', 'false'],
            { cwd: project, env: { NODE_OPTIONS: undefined, NODE_TEST_CONTEXT: undefined } }
        );
        expect(stdout).toBe(
            'src/queries.tssql(5,44): error tssql1001: column "nmae" does not exist. ' +
                'Perhaps you meant to reference the column "users.name".\n'
        );
        expect(status).toBe(2);
        expect(readFileSync(join(project, 'dist/queries.d.ts'), 'utf8')).toBe(
            [
                'export declare const byId: (id: number) => import("tssql").Query<{',
                '    id: number;',
                '    name: string;',
                '    email: string | null;',
                '}, "zero-or-one">;',
                // A statement with an error is untyped, so that its uses add no errors to its own
                'export declare const misspelled: () => import("tssql").Query<any, any>;',
                ''
            ].join('\n')
        );
    });

    it('finds nothing wrong with the project with its command, which starts the built mapper', () => {
        const { status, stdout } = node([join(modules, 'tssql/dist/cli.js'), 'doctor'], {
            cwd: project
        });
        expect(stdout).toMatch(
            /^@tssql\/mapper 0\.0\.0, in node_modules\/@tssql\/mapper, runs under node v\d+\.\d+\.\d+ \(.+\)\.$/m
        );
        expect(stdout).toMatch(/\nNo problems found\.\n$/);
        expect(status).toBe(0);
    });

    it('types a statement with the typer under plain Node, from its data in dist', () => {
        const script = [
            "import { Schema, columnType } from '@tssql/typer';",
            "const schema = await Schema.load(['schema.sql']);",
            "const typing = schema.type('select id, email from users');",
            "console.log(JSON.stringify(typing.columns.map(c => [c.name, columnType(c, 'pg')])));"
        ].join('\n');
        const { status, stdout, stderr } = node(['--input-type=module', '--eval', script], {
            cwd: project
        });
        expect(stderr).toBe('');
        expect(JSON.parse(stdout)).toEqual([
            ['id', 'number'],
            ['email', 'string | null']
        ]);
        expect(status).toBe(0);
    });
});
