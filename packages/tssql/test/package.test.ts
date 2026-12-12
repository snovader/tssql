// Packs the package as it's published, installs the tarball with npm, and
// uses it with plain Node from node_modules

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { node, packageDirectory, run, succeeded, temporaryDirectory } from './support/process.ts';

const QUERIES = [
    "import { sql, type Query } from 'tssql';",
    'export function byId(id: number): Query<{ name: string }> {',
    '    return sql<{ name: string }>`select name from users where id = ${id}`;',
    '}',
    ''
].join('\n');

describe('the packed package, installed from its tarball', () => {
    const directory = temporaryDirectory();
    const project = join(directory.path, 'project');
    const installed = join(project, 'node_modules/tssql');

    beforeAll(() => {
        const tarball = join(directory.path, 'tssql.tgz');
        const packed = run('yarn', ['pack', '--out', tarball], {
            env: { NODE_OPTIONS: undefined }
        });
        succeeded(packed, 'yarn pack');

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
        const tsc = join(packageDirectory, '../../node_modules/.bin/tsc');
        const { status, stdout } = run(tsc, ['-p', project], { cwd: project });
        expect(stdout).toBe('');
        expect(status).toBe(0);
    });
});
