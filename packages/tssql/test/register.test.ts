import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'hypotes';
import { fixture, node, temporaryDirectory, APP_OUTPUT } from './support/process.ts';

const main = join(fixture('app'), 'main.ts');

describe('tssql/register', () => {
    it('runs the imports of .tssql files', () => {
        const { status, stdout, stderr } = node(['--import', 'tssql/register', main]);
        expect(stderr).toBe('');
        expect(stdout).toBe(APP_OUTPUT);
        expect(status).toBe(0);
    });

    it("keeps the file's lines and columns in stack traces", () => {
        const { stdout } = node(['--import', 'tssql/register', main, '--fail']);
        const queries = pathToFileURL(join(fixture('app'), 'queries.tssql'));
        expect(stdout).toBe(`at fail (${queries.href}:16:11)\n`);
    });

    it("is what runs them: Node doesn't know the extension", () => {
        const { status, stderr } = node([main]);
        expect(status).toBe(1);
        expect(stderr).toContain('ERR_UNKNOWN_FILE_EXTENSION');
    });

    it('loads the source through the hooks registered before it', () => {
        const { stdout, stderr } = node([
            '--import',
            join(fixture('hooks'), 'rewrite-source.mjs'),
            '--import',
            'tssql/register',
            main
        ]);
        expect(stderr).toBe('');
        expect(JSON.parse(stdout)).toEqual({
            text: 'select id, name from users where active is not distinct from $1',
            values: [true]
        });
    });

    it('runs with the TypeScript hook of @snovader/node-hooks and --no-strip-types', () => {
        // node-hooks strips main.ts, and tssql's own source; Node strips the
        // .tssql file that tssql's hook hands it
        const { stdout, stderr } = node([
            '--no-strip-types',
            '--import',
            '@snovader/node-hooks/register',
            '--import',
            'tssql/register',
            main
        ]);
        expect(stderr).toBe('');
        expect(stdout).toBe(APP_OUTPUT);
    });

    describe('in node_modules', () => {
        const directory = temporaryDirectory();

        beforeAll(() => {
            mkdirSync(join(directory.path, 'node_modules/library'), {
                recursive: true
            });
            writeFileSync(
                join(directory.path, 'node_modules/library/queries.tssql'),
                'export const x: number = 1;\n'
            );
            writeFileSync(
                join(directory.path, 'main.mjs'),
                "import './node_modules/library/queries.tssql';\n"
            );
        });

        afterAll(() => {
            directory.remove();
        });

        it('points at publishing JavaScript', () => {
            const { status, stderr } = node([
                '--import',
                'tssql/register',
                join(directory.path, 'main.mjs')
            ]);
            expect(status).toBe(1);
            expect(stderr).toContain("Node doesn't strip types in node_modules");
            expect(stderr).toContain('tssql strip');
        });
    });
});
