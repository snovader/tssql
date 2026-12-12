// TypeScript gives a content mapper 5 seconds from its start to answer
// `initialize` (10 from 7.2), and an up-to-date check opens every project
// without typing a statement. So the process starts without PGlite, a database
// client or the SQL parser, and loads the parser for the first statement.
// PGlite is loaded for the first statement that the static typer calls invalid
// or can't type, and not at all for a project without one, unless the project
// has it check every statement ("typer": "checked").
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'hypotes';
import { fixtures, packageDir } from './helpers.ts';

const heavy = ['@electric-sql/pglite', 'postgres', 'libpg-query'];
const resolved = new Set<string>();
registerHooks({
    resolve(specifier, context, next) {
        resolved.add(specifier);
        return next(specifier, context);
    }
});
const loaded = (): string[] => heavy.filter(m => resolved.has(m));

describe('starting the mapper', () => {
    it('answers initialize from a fresh process at once', async () => {
        const started = performance.now();
        const child = spawn(process.execPath, [join(packageDir, 'source', 'main.ts')], {
            stdio: ['pipe', 'pipe', 'inherit']
        });
        const body = JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { positionEncodings: ['utf-16'] }
        });
        child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        const response = await new Promise<string>(done => {
            let out = '';
            child.stdout.on('data', (chunk: Buffer) => {
                out += chunk.toString();
                const at = out.indexOf('\r\n\r\n');
                if (at !== -1 && out.length > at + 4) {
                    done(out.slice(at + 4));
                }
            });
        });
        const elapsed = performance.now() - started;
        child.stdin.end();
        expect(JSON.parse(response)).toEqual({
            jsonrpc: '2.0',
            id: 1,
            result: { positionEncoding: 'utf-16', diagnosticSource: 'tssql' }
        });
        // Node's start and type stripping take most of it; well under the limit
        expect(elapsed).toBeLessThan(2000);
    });

    it('loads the SQL parser for the first statement, not before, and PGlite not at all', async () => {
        const { handlers } = await import('../source/server.ts');
        const mapper = handlers();
        mapper.initialize({ positionEncodings: ['utf-16'] });
        await mapper.openProject({
            configFileName: join(fixtures, 'basic', 'tsconfig.json'),
            projectHandle: 'basic',
            options: { schema: 'schema.sql' },
            compilerOptions: {}
        });
        expect(loaded()).toEqual([]);
        const fileName = join(fixtures, 'basic', 'src', 'queries.tssql');
        await mapper.transform({
            fileName,
            content: readFileSync(fileName, 'utf8'),
            projectHandle: 'basic'
        });
        expect(loaded()).toEqual(['libpg-query']);
        await mapper.closeProject({ projectHandle: 'basic' });
    });

    it('loads PGlite for a statement that the static typer calls invalid', async () => {
        const { handlers } = await import('../source/server.ts');
        const mapper = handlers();
        mapper.initialize({ positionEncodings: ['utf-16'] });
        await mapper.openProject({
            configFileName: join(fixtures, 'sql-errors', 'tsconfig.json'),
            projectHandle: 'sql-errors',
            options: { schema: '../basic/schema.sql' },
            compilerOptions: {}
        });
        expect(loaded()).toEqual(['libpg-query']);
        const fileName = join(fixtures, 'sql-errors', 'src', 'bad.tssql');
        await mapper.transform({
            fileName,
            content: readFileSync(fileName, 'utf8'),
            projectHandle: 'sql-errors'
        });
        expect(loaded()).toEqual(['@electric-sql/pglite', 'libpg-query']);
        await mapper.closeProject({ projectHandle: 'sql-errors' });
    });

    it('loads PGlite for the first statement with "typer": "checked"', async () => {
        const { handlers } = await import('../source/server.ts');
        const mapper = handlers();
        mapper.initialize({ positionEncodings: ['utf-16'] });
        await mapper.openProject({
            configFileName: join(fixtures, 'basic', 'tsconfig.json'),
            projectHandle: 'checked',
            options: { schema: 'schema.sql', typer: 'checked' },
            compilerOptions: {}
        });
        // What the tests above loaded stays loaded: only what is asked for from here counts
        resolved.clear();
        const fileName = join(fixtures, 'basic', 'src', 'queries.tssql');
        await mapper.transform({
            fileName,
            content: readFileSync(fileName, 'utf8'),
            projectHandle: 'checked'
        });
        expect(loaded()).toContain('@electric-sql/pglite');
        await mapper.closeProject({ projectHandle: 'checked' });
    });
});
