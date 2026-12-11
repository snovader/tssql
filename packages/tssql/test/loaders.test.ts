// Builds the fixture app, which imports a `.tssql` file, with each bundler,
// and runs what they wrote with plain Node

import { join } from 'node:path';
import { build as esbuild } from 'esbuild';
import { afterAll, describe, expect, it } from 'hypotes';
import { build as rolldown } from 'rolldown';
import { createServer, build as vite } from 'vite';
import type { Query } from '../source/index.ts';
import { tssql } from '../source/vite.ts';
import { fixture, node, temporaryDirectory, APP_OUTPUT } from './support/process.ts';

const app = fixture('app');
const main = join(app, 'main.ts');

describe('bundlers', () => {
    const out = temporaryDirectory();

    afterAll(() => {
        out.remove();
    });

    it('Vite builds it with tssql/vite', async () => {
        const outDir = join(out.path, 'vite');
        await vite({
            root: app,
            configFile: false,
            logLevel: 'silent',
            plugins: [tssql()],
            // Bundles `tssql` too, so that the output runs on its own
            ssr: { noExternal: true },
            build: { ssr: main, outDir }
        });
        const { stdout, stderr } = node([join(outDir, 'main.js')]);
        expect(stderr).toBe('');
        expect(stdout).toBe(APP_OUTPUT);
    });

    it("Vite's dev server runs it with tssql/vite", async () => {
        const server = await createServer({
            root: app,
            configFile: false,
            logLevel: 'silent',
            plugins: [tssql()],
            server: { middlewareMode: true, ws: false }
        });
        try {
            const queries = (await server.ssrLoadModule('/queries.tssql')) as {
                activeUsers(active: boolean): Query;
            };
            const { text, values } = queries.activeUsers(true);
            expect(`${JSON.stringify({ text, values })}\n`).toBe(APP_OUTPUT);
        } finally {
            await server.close();
        }
    });

    it('Vite fails without it', async () => {
        await expect(
            vite({
                root: app,
                configFile: false,
                logLevel: 'silent',
                build: { ssr: main, outDir: join(out.path, 'vite-without'), write: false }
            })
        ).rejects.toThrow('PARSE_ERROR');
    });

    it("esbuild builds it with `loader: { '.tssql': 'ts' }`", async () => {
        const outfile = join(out.path, 'esbuild/main.js');
        await esbuild({
            entryPoints: [main],
            outfile,
            bundle: true,
            platform: 'node',
            format: 'esm',
            loader: { '.tssql': 'ts' },
            logLevel: 'silent'
        });
        const { stdout, stderr } = node([outfile]);
        expect(stderr).toBe('');
        expect(stdout).toBe(APP_OUTPUT);
    });

    it("rolldown builds it with `moduleTypes: { '.tssql': 'ts' }`", async () => {
        const dir = join(out.path, 'rolldown');
        await rolldown({
            input: main,
            platform: 'node',
            moduleTypes: { '.tssql': 'ts' },
            output: { dir, format: 'esm' },
            logLevel: 'silent'
        });
        const { stdout, stderr } = node([join(dir, 'main.js')]);
        expect(stderr).toBe('');
        expect(stdout).toBe(APP_OUTPUT);
    });
});
