// TypeScript gives a content mapper 5 seconds from its start to answer
// `initialize` (10 from 7.2), and an up-to-date check opens every project
// without typing a statement. So the process starts without PGlite, a database
// client or the SQL parser, and loads them for the first statement.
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

    it('loads PGlite and the SQL parser for the first statement, not before', async () => {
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
        expect(loaded()).toEqual(['@electric-sql/pglite', 'libpg-query']);
        await mapper.closeProject({ projectHandle: 'basic' });
    });
});
